"""Local audio engines for keygate: TTS with voice cloning and transcription (MLX).

Started by the keygate daemon as a child process. Listens on 127.0.0.1 only and
requires the per-run token from KEYGATE_ENGINE_TOKEN on every request, so other
local processes cannot make it write files. Paths are validated by the gateway
before they reach this service.

Endpoints (JSON in, JSON out):
  GET  /health
  POST /tts         {engine, model, items:[{text, out_path}], ref_audio?, ref_text?, lang?, seed?, temperature?}
  POST /transcribe  {path, model, language?, word_timestamps}
  POST /unload
"""

from __future__ import annotations

import argparse
import gc
import hmac
import json
import os
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import numpy as np

TOKEN = os.environ.get("KEYGATE_ENGINE_TOKEN", "")
WORK = threading.Lock()  # one model job at a time; /health stays responsive

# Qwen3-TTS takes full language names; anything else is passed through.
QWEN_LANG = {"en": "english", "de": "german", "fr": "french", "it": "italian", "es": "spanish",
             "pt": "portuguese", "ru": "russian", "ja": "japanese", "ko": "korean", "zh": "chinese"}

_tts: dict[str, object] = {}  # at most one TTS model resident


def load_tts(model_id: str):
    if model_id not in _tts:
        from mlx_audio.tts.utils import load_model

        _tts.clear()
        gc.collect()
        _tts[model_id] = load_model(model_id)
    return _tts[model_id]


def tts(req: dict) -> dict:
    from mlx_audio.audio_io import write as audio_write

    model = load_tts(req["model"])
    engine = req["engine"]
    kwargs: dict = {}
    if req.get("ref_audio"):
        kwargs["ref_audio"] = req["ref_audio"]
        if req.get("ref_text"):
            kwargs["ref_text"] = req["ref_text"]
    if engine == "qwen3" and req.get("lang"):
        kwargs["lang_code"] = QWEN_LANG.get(req["lang"], req["lang"])
    if req.get("seed") is not None and engine == "higgs":
        kwargs["seed"] = req["seed"]
    if req.get("temperature") is not None:
        kwargs["temperature"] = req["temperature"]

    # Audio tokens per second, measured on 2026-11-30 (Qwen3 12 Hz codec ~12.5/s,
    # Higgs TTS 3 ~29 frames/s); rounded up so the cap never cuts real speech.
    rate_per_s = 13 if engine == "qwen3" else 30
    cap_key = "max_tokens" if engine == "qwen3" else "max_new_frames"

    def one(text: str) -> tuple[np.ndarray, int]:
        chunks, rate = [], None
        for result in model.generate(text=text, **kwargs, **{cap_key: cap_tokens}):
            chunks.append(np.array(result.audio))
            rate = result.sample_rate
        if not chunks:
            raise RuntimeError("engine returned no audio")
        return np.concatenate(chunks), rate

    out = []
    for item in req["items"]:
        started = time.time()
        text = item["text"]
        # A runaway generation keeps talking after the text: cap it at roughly
        # twice normal speech (chars/6 s + 3 s), retry once if the cap was hit.
        cap_s = len(text) / 6 + 3
        cap_tokens = int(cap_s * rate_per_s) + 1
        audio, rate = one(text)
        warning = None
        if len(audio) / rate >= cap_s * 0.95:
            audio, rate = one(text)
            if len(audio) / rate >= cap_s * 0.95:
                warning = "hit the length cap twice: the speech may run on or be cut; check this item"
        if len(audio) / rate < len(text) / 40:
            warning = "suspiciously short for the text: words may be missing"
        audio_write(item["out_path"], audio, rate)
        out.append({
            "path": item["out_path"],
            "sample_rate": rate,
            "duration_s": round(len(audio) / rate, 3),
            "elapsed_s": round(time.time() - started, 2),
            **({"warning": warning} if warning else {}),
        })
    return {"items": out}


def speech_start(audio: np.ndarray, rate: int = 16000) -> float:
    """Seconds of leading silence (or a lone click) before sustained speech, minus a 0.3 s margin."""
    win = rate // 10  # 100 ms windows
    if len(audio) < win:
        return 0.0
    frames = audio[: len(audio) // win * win].reshape(-1, win)
    loud = np.sqrt((frames**2).mean(axis=1)) > 0.02  # about -34 dBFS
    for i in range(len(loud) - 5):
        if loud[i : i + 5].sum() >= 4:  # speech, not a click: 4 of 5 windows loud
            return max(0.0, i / 10 - 0.3)
    return 0.0


def transcribe(req: dict) -> dict:
    import mlx_whisper
    from mlx_whisper.audio import load_audio

    # Leading silence plus a stray click made Whisper hallucinate one line for a
    # whole Hungarian recording; skip it and shift timestamps back afterwards.
    audio = load_audio(req["path"])
    offset = speech_start(audio)
    opts = {
        "path_or_hf_repo": req["model"],
        "word_timestamps": bool(req.get("word_timestamps", True)),
        "condition_on_previous_text": False,
    }
    if req.get("language"):
        opts["language"] = req["language"]
    r = mlx_whisper.transcribe(audio[int(offset * 16000) :], **opts)
    t = lambda x: round(x + offset, 2)
    segments = [
        {
            "start": t(s["start"]),
            "end": t(s["end"]),
            "text": s["text"].strip(),
            **({"words": [{"word": w["word"], "start": t(w["start"]), "end": t(w["end"])} for w in s.get("words", [])]}
               if opts["word_timestamps"] else {}),
        }
        for s in r["segments"]
    ]
    return {"text": r["text"].strip(), "language": r.get("language"), "segments": segments}


class Handler(BaseHTTPRequestHandler):
    def log_message(self, fmt, *args):  # quiet; the gateway logs outcomes
        pass

    def _reply(self, status: int, body: dict) -> None:
        data = json.dumps(body).encode()
        self.send_response(status)
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def _authorized(self) -> bool:
        if self.headers.get("origin") is not None:
            return False
        given = self.headers.get("authorization", "")
        return bool(TOKEN) and hmac.compare_digest(given, f"Bearer {TOKEN}")

    def do_GET(self):
        if not self._authorized():
            return self._reply(401, {"error": "unauthorized"})
        if self.path == "/health":
            return self._reply(200, {"ok": True, "loaded": list(_tts)})
        self._reply(404, {"error": "not found"})

    def do_POST(self):
        if not self._authorized():
            return self._reply(401, {"error": "unauthorized"})
        routes = {"/tts": tts, "/transcribe": transcribe, "/unload": lambda _r: (_tts.clear(), gc.collect(), {"ok": True})[-1]}
        fn = routes.get(self.path)
        if fn is None:
            return self._reply(404, {"error": "not found"})
        try:
            req = json.loads(self.rfile.read(int(self.headers.get("content-length", "0"))) or b"{}")
            with WORK:
                self._reply(200, fn(req))
        except Exception as e:  # reported to the gateway, which redacts and stores it
            self._reply(500, {"error": f"{type(e).__name__}: {e}"})


def watch_parent(pid: int) -> None:
    """Exit when the gateway is gone, even if it died without stopping us."""
    while True:
        time.sleep(2)
        try:
            os.kill(pid, 0)
        except ProcessLookupError:
            os._exit(0)
        except PermissionError:
            pass  # exists, owned by someone else: still alive


def main() -> None:
    p = argparse.ArgumentParser()
    p.add_argument("--port", type=int, required=True)
    args = p.parse_args()
    if not TOKEN:
        sys.exit("KEYGATE_ENGINE_TOKEN is required")
    parent = int(os.environ.get("KEYGATE_PARENT_PID", "0"))
    if parent > 0:
        threading.Thread(target=watch_parent, args=(parent,), daemon=True).start()
    server = ThreadingHTTPServer(("127.0.0.1", args.port), Handler)
    print(f"keygate engines listening on 127.0.0.1:{args.port}", flush=True)
    server.serve_forever()


if __name__ == "__main__":
    main()
