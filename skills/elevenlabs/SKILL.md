---

name: elevenlabs
description: "Paid cloud audio through keygate's ElevenLabs tools: premium text to speech, sound effects and music. Use when local TTS is not good enough, for sound effects, or for composed background music."
---

# ElevenLabs: speech, sound effects, music (paid)

Every call costs ElevenLabs credits; the result reports `character_cost` where the
API returns it. Prefer the local `tts_speak`/`tts_read` for drafts and long reads.

## Speech

1. `elevenlabs_search_voices {search?, voice_type?, category?}` returns `voice_id`s
   (premade voices work everywhere; `personal` lists your own cloned voices).
2. `elevenlabs_text_to_speech {text, voice_id, model_id?, language_code?, output_dir, file_name?, output_format?}`.
   - `model_id`: `eleven_v4` for quality, `eleven_flash_v2_5` for cheap and fast;
     `elevenlabs_list_models` shows limits per model.
   - `output_format` defaults to `mp3_44100_128`.

## Sound effects

`elevenlabs_text_to_sound_effects {text, duration_seconds? (0.5-30), prompt_influence? (0-1), loop?, output_dir}`.
Describe the sound concretely ("heavy wooden door creaks open, small echo").
`loop: true` for ambience beds.

## Music

`elevenlabs_compose_music {prompt, music_length_ms? (3000-600000), force_instrumental?, model_id?, output_dir}`.
Can take minutes: it comes back as a job; poll `job_status`. Use
`force_instrumental: true` for background beds under narration.

## Notes

- All outputs are files under `output_dir` (an allowed root); nothing is returned
  inline and existing files are never overwritten.
- An API error names its code (e.g. `quota_exceeded`, `invalid_voice_id`); do not
  retry a quota error automatically.
