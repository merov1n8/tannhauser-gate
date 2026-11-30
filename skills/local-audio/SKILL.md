---

name: local-audio
description: "Local speech with keygate (free, on this machine): narration in a cloned voice, reading long text aloud, checking audio with a transcript. Use for voice-overs, narration beats, read-aloud files, Hungarian or English TTS, and verifying generated speech."
---

# Local speech: narrate, read aloud, check

All of this runs on the gateway machine; nothing leaves it. The text you send is
never stored by the gateway (only its length and hash).

## Pick the tool

| Need                                                                    | Tool                                                                             |
| ----------------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| Short separate pieces (one per narration beat or sentence, timed later) | `tts_speak` with `items: [{text, file_name}]` (up to 200 per call, one WAV each) |
| One file from a long text (article, script, notes)                      | `tts_read` with `text` (mp3 by default)                                          |
| What was actually said, with word timings                               | `transcribe`                                                                     |

## Voice and engine

1. `voices_list` shows the registered voices (name, language). Use `voice: "<name>"`.
   Never invent a voice name; without `voice` the engine's own default voice speaks.
2. `lang` is required: the language of the text (`en`, `hu`, ...).
3. Engine: `qwen3` is the default for English; `higgs` for Hungarian and everything
   else. `qwen3` refuses Hungarian. Try `higgs` for English when emotion matters.
4. Tempo and temperature come from the voice's saved defaults; pass `speed`
   (0.7-1.5, pitch kept) or `temperature` only to override for one call.
5. Same `seed` = same delivery, useful when only one line must be redone.

## Writing text for TTS

- One or two sentences per item; no single-word items (choppy result).
- Spell numbers the way they are said when exact reading matters; round long numbers.
- No brackets, slashes, emoji or bullet characters: punctuation drives the pauses.
- English words inside Hungarian text: write them as pronounced if they come out wrong.

## Results and checks

- Each result lists file paths and durations. A `warning` on an item means it ran
  long (possible babble) or came out too short (words missing): regenerate that
  item, ideally with a reworded sentence or another `seed`.
- For anything published, run `transcribe` on the output (language set) and compare
  the text with the script before using it.
- Higgs output: the result carries an `attribution` line. Content published on a
  channel must show it in the audio or prominent accompanying text (Boson AI's
  Creator Use Grant). Higgs may not be used to produce audio for third parties.
- Long jobs return a job: poll `job_status` (wait_seconds up to 30). Local jobs wait
  for one shared GPU slot, so a render or another narration may run first.
