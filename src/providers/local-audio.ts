import { type ChildProcess, execFile, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { link, mkdir, rename, unlink, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { basename, extname, join } from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import { InputError } from "../engine.ts";
import { log } from "../log.ts";
import { PathError, resolveAllowed } from "../paths.ts";
import { getVoice, listVoices } from "../voices.ts";
import type { Adapter, CallContext } from "./types.ts";

export interface LocalAudioConfig {
	enabled: boolean;
	/** uv executable used to run the Python engine service from <repo>/engines. */
	uv: string;
	models: { qwen3: string; higgs: string; whisper: string };
}

/** Languages each engine is documented to support (model cards, 2026-11). */
const QWEN3_LANGS = new Set([
	"en",
	"de",
	"fr",
	"it",
	"es",
	"pt",
	"ru",
	"ja",
	"ko",
	"zh",
]);
const HIGGS_CREDIT =
	"This audio was created with Boson AI's Higgs Audio — https://www.boson.ai/higgs-audio";

const run = promisify(execFile);

/** Changes tempo without changing pitch (ffmpeg atempo), in place. */
async function retime(file: string, speed: number): Promise<void> {
	const out = `${file}.atempo.wav`;
	await run("ffmpeg", [
		"-hide_banner",
		"-loglevel",
		"error",
		"-y",
		"-i",
		file,
		"-filter:a",
		`atempo=${speed}`,
		out,
	]);
	await rename(out, file);
}

const freePort = () =>
	new Promise<number>((resolve, reject) => {
		const s = createServer();
		s.listen(0, "127.0.0.1", () => {
			const { port } = s.address() as { port: number };
			s.close(() => resolve(port));
		});
		s.on("error", reject);
	});

/**
 * Local TTS with voice cloning (Qwen3-TTS for English, Higgs TTS 3 for
 * Hungarian and English) and Whisper transcription, served by the Python
 * engine service in <repo>/engines. The service is a child process on
 * 127.0.0.1 with a per-run token; models live in <stateDir>/models.
 */
export function localAudioAdapter(
	config: LocalAudioConfig,
	stateDir: string,
	repoDir: string,
	allowedRoots: () => string[],
): Adapter {
	let child: ChildProcess | undefined;
	let stopping = false;
	let base: Promise<{ url: string; token: string }> | undefined;

	const startEngine = async () => {
		const token = randomBytes(24).toString("hex");
		const port = await freePort();
		const env: Record<string, string> = {
			PATH: process.env.PATH ?? "/usr/bin:/bin",
			HOME: process.env.HOME ?? "",
			KEYGATE_ENGINE_TOKEN: token,
			HF_HOME: join(stateDir, "models"),
			HF_HUB_DISABLE_TELEMETRY: "1",
		};
		child = spawn(
			config.uv,
			[
				"run",
				"--frozen",
				"--project",
				join(repoDir, "engines"),
				"python",
				"-m",
				"keygate_engines.server",
				"--port",
				String(port),
			],
			{
				cwd: join(repoDir, "engines"),
				env,
				stdio: ["ignore", "ignore", "pipe"],
			},
		);
		let stderr = "";
		child.stderr?.on("data", (c: Buffer) => {
			stderr = (stderr + c.toString()).slice(-2000);
		});
		child.on("exit", (code) => {
			if (!stopping)
				log(
					"warn",
					`audio engine exited (${code}); it will be restarted on the next call`,
				);
			child = undefined;
			base = undefined;
		});
		const url = `http://127.0.0.1:${port}`;
		for (let i = 0; i < 120; i++) {
			if (!child)
				throw new Error(
					`audio engine failed to start: ${stderr.trim().split("\n").slice(-3).join(" | ")}`,
				);
			try {
				const r = await fetch(`${url}/health`, {
					headers: { authorization: `Bearer ${token}` },
				});
				if (r.ok) {
					log("info", "audio engine started");
					return { url, token };
				}
			} catch {}
			await new Promise((r) => setTimeout(r, 500));
		}
		child?.kill("SIGTERM");
		throw new Error("audio engine did not become ready within 60s");
	};

	const call = async (path: string, body: unknown, signal: AbortSignal) => {
		if (!base) {
			base = startEngine().catch((err) => {
				base = undefined;
				throw err;
			});
		}
		const { url, token } = await base;
		const r = await fetch(`${url}${path}`, {
			method: "POST",
			headers: {
				authorization: `Bearer ${token}`,
				"content-type": "application/json",
			},
			body: JSON.stringify(body),
			signal,
		});
		const out = (await r.json()) as Record<string, unknown>;
		if (!r.ok) throw new Error(`audio engine: ${out.error ?? r.status}`);
		return out;
	};

	const outDir = (dir: unknown) => {
		if (typeof dir !== "string")
			throw new InputError("output_dir is required.");
		return resolveAllowed(dir, allowedRoots());
	};

	async function speak(args: Record<string, unknown>, ctx: CallContext) {
		const lang = args.lang as string;
		const engine =
			(args.engine as string | undefined) ??
			(lang === "en" ? "qwen3" : "higgs");
		const voice = args.voice
			? getVoice(stateDir, args.voice as string)
			: undefined;
		// Call arguments win over the voice's saved defaults.
		const speed = (args.speed as number | undefined) ?? voice?.speed ?? 1;
		const temperature =
			(args.temperature as number | undefined) ?? voice?.temperature;
		// Re-check at write time: the volume may have been unmounted since the call was accepted.
		const dir = outDir(args.output_dir);
		await mkdir(dir, { recursive: true });
		const items = (args.items as { text: string; file_name?: string }[]).map(
			(it, i) => {
				const name =
					it.file_name ?? `${ctx.jobId}-${String(i + 1).padStart(3, "0")}`;
				const file = join(dir, `${name}.wav`);
				if (existsSync(file))
					throw new PathError(`Output file already exists: ${file}`);
				return {
					text: it.text,
					file,
					tmp: join(dir, `.${name}.${ctx.jobId}.tmp.wav`),
				};
			},
		);
		const out = (await call(
			"/tts",
			{
				engine,
				model: config.models[engine as "qwen3" | "higgs"],
				lang,
				...(voice ? { ref_audio: voice.file, ref_text: voice.text } : {}),
				...(args.seed !== undefined ? { seed: args.seed } : {}),
				...(temperature !== undefined ? { temperature } : {}),
				items: items.map((it) => ({ text: it.text, out_path: it.tmp })),
			},
			ctx.signal,
		)) as {
			items: { duration_s: number; elapsed_s: number; sample_rate: number }[];
		};
		const files = [];
		for (const [i, it] of items.entries()) {
			try {
				if (speed !== 1) await retime(it.tmp, speed);
				await link(it.tmp, it.file); // never replaces an existing file
			} finally {
				await unlink(it.tmp).catch(() => {});
			}
			files.push({
				path: it.file,
				duration_s: Math.round((out.items[i].duration_s / speed) * 1000) / 1000,
				elapsed_s: out.items[i].elapsed_s,
			});
		}
		const meta = {
			engine,
			model: config.models[engine as "qwen3" | "higgs"],
			voice: voice?.name ?? null,
			lang,
			speed,
			sample_rate: out.items[0]?.sample_rate,
			files,
			...(engine === "higgs"
				? {
						license:
							"Higgs TTS 3: research and non-commercial license with Creator Use Grant; monetized own-channel use requires the attribution below, shown in the audio or prominent accompanying text.",
						attribution: HIGGS_CREDIT,
					}
				: {}),
		};
		return {
			content: [{ type: "text" as const, text: JSON.stringify(meta, null, 2) }],
		};
	}

	async function transcribe(args: Record<string, unknown>, ctx: CallContext) {
		const input = resolveAllowed(args.path as string, allowedRoots());
		if (!existsSync(input)) throw new PathError(`Input not found: ${input}`);
		const dir = outDir(args.output_dir);
		await mkdir(dir, { recursive: true });
		const file = join(
			dir,
			`${basename(input, extname(input))}.transcript.json`,
		);
		if (existsSync(file))
			throw new PathError(`Output file already exists: ${file}`);
		const model =
			args.model === "tiny"
				? "mlx-community/whisper-tiny"
				: config.models.whisper;
		const started = Date.now();
		const out = (await call(
			"/transcribe",
			{
				path: input,
				model,
				language: args.language,
				word_timestamps: args.word_timestamps ?? true,
			},
			ctx.signal,
		)) as { text: string; language: string; segments: { end: number }[] };
		await writeFile(file, JSON.stringify(out, null, 2), { flag: "wx" });
		const summary = {
			transcript_json: file,
			language: out.language,
			duration_s: out.segments.at(-1)?.end ?? 0,
			segments: out.segments.length,
			elapsed_s: Math.round((Date.now() - started) / 100) / 10,
			model,
		};
		return {
			content: [
				{ type: "text" as const, text: out.text },
				{ type: "text" as const, text: JSON.stringify(summary, null, 2) },
			],
		};
	}

	return {
		id: "local-audio",
		kind: "native",
		usesGpu: true,
		tools: () => [
			{
				name: "tts_speak",
				description:
					"Local text to speech, optionally in a registered cloned voice (see voices_list). One WAV per item, written to output_dir. Engines: qwen3 (Qwen3-TTS 1.7B: en and 9 other languages, no Hungarian; Apache-2.0) and higgs (Higgs TTS 3 4B: 100+ languages incl. Hungarian; non-commercial license with a Creator Use Grant that requires crediting Boson AI on published content). Default engine: qwen3 for en, higgs otherwise.",
				inputSchema: z.object({
					items: z
						.array(
							z.object({
								text: z.string().min(1).max(2000),
								file_name: z
									.string()
									.regex(/^[\w.-]+$/)
									.optional(),
							}),
						)
						.min(1)
						.max(200),
					lang: z
						.string()
						.min(2)
						.max(5)
						.describe("Language of the text, e.g. en, hu."),
					voice: z
						.string()
						.optional()
						.describe("Registered voice name to clone."),
					engine: z.enum(["qwen3", "higgs"]).optional(),
					output_dir: z
						.string()
						.describe("Directory under an allowed root; created if missing."),
					seed: z.number().int().optional(),
					temperature: z
						.number()
						.min(0)
						.max(2)
						.optional()
						.describe("Defaults to the voice's saved temperature."),
					speed: z
						.number()
						.min(0.7)
						.max(1.5)
						.optional()
						.describe(
							"Tempo, pitch kept (1.05 = 5% faster). Defaults to the voice's saved speed.",
						),
				}),
				pollIntervalMs: 3000,
				ttlMs: 7 * 24 * 3_600_000,
			},
			{
				name: "transcribe",
				description:
					"Local Whisper transcription with word timestamps (for checking narration or cutting video by text). Writes <name>.transcript.json to output_dir and returns the text.",
				inputSchema: z.object({
					path: z
						.string()
						.describe("Audio or video file under an allowed root."),
					output_dir: z.string(),
					language: z
						.string()
						.optional()
						.describe("e.g. en, hu; auto-detected if omitted."),
					word_timestamps: z.boolean().optional(),
					model: z.enum(["default", "tiny"]).optional(),
				}),
				pollIntervalMs: 3000,
				ttlMs: 7 * 24 * 3_600_000,
			},
		],

		prepare(tool, args) {
			if (tool === "tts_speak") {
				const engine =
					(args.engine as string | undefined) ??
					(args.lang === "en" ? "qwen3" : "higgs");
				if (engine === "qwen3" && !QWEN3_LANGS.has(args.lang as string)) {
					throw new InputError(
						`qwen3 does not support "${args.lang}"; use engine "higgs".`,
					);
				}
				if (args.voice && !getVoice(stateDir, args.voice as string)) {
					throw new InputError(
						`Unknown voice "${args.voice}". See voices_list.`,
					);
				}
				return { ...args, output_dir: outDir(args.output_dir) };
			}
			return {
				...args,
				path: resolveAllowed(args.path as string, allowedRoots()),
				output_dir: outDir(args.output_dir),
			};
		},

		async call(tool, args, ctx) {
			return tool === "tts_speak" ? speak(args, ctx) : transcribe(args, ctx);
		},

		async stop() {
			stopping = true;
			if (!child) return;
			const c = child;
			await new Promise<void>((resolve) => {
				c.once("exit", () => resolve());
				c.kill("SIGTERM");
				setTimeout(() => c.kill("SIGKILL"), 5000).unref();
			});
		},
	};
}

/** Lists registered voices: names and languages only, never file paths. Not a GPU job. */
export function voicesAdapter(stateDir: string): Adapter {
	return {
		id: "voices",
		kind: "native",
		tools: () => [
			{
				name: "voices_list",
				description: "List the registered voices available to tts_speak.",
				inputSchema: z.object({}),
				pollIntervalMs: 1000,
				ttlMs: 3_600_000,
			},
		],
		async call() {
			const voices = listVoices(stateDir).map((v) => ({
				name: v.name,
				lang: v.lang,
				note: v.note,
			}));
			return {
				content: [{ type: "text", text: JSON.stringify(voices, null, 2) }],
			};
		},
	};
}
