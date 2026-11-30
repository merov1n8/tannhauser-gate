---

name: video-render
description: "Render HyperFrames scenes (HTML + CSS/GSAP animation) to video locally with keygate, timed to narration. Use when building explainer or narrated videos scene by scene, linting scenes, or rendering MP4/WebM/MOV."
---

# Scenes to video with HyperFrames

A scene is a folder with an `index.html` (1920x1080 by default) whose animation
timeline is driven by HyperFrames. keygate renders it headless; nothing is shown
on screen.

## Workflow

1. **Narration first.** Generate the voice-over (`tts_speak`, one item per beat) and
   measure it: the durations in the result are the timing plan. The picture follows
   the sound, never the other way round.
2. **Write each scene** in its own folder under an allowed root, e.g.
   `<project>/scenes/s01/index.html`. Keep a shared stylesheet next to the scenes
   and link it; give the scene the exact duration of its narration plus a short
   lead-in and tail.
3. **Lint** with `video_lint {scene_dir}`: it needs no browser and catches errors
   in a second. Fix every error before rendering.
4. **Render a draft**: `video_render {scene_dir, output_dir, file_name, quality: "draft"}`.
   Check it, then render the final with `quality: "looks"` (default) or `"high"`.
5. Mix narration and music onto the silent scene videos and join them (ffmpeg),
   only after the scenes are approved.

## Notes

- Formats: `mp4` (default), `webm` or `mov` (transparency). `fps` defaults to the
  composition's own setting, else 30.
- Renders wait for the shared GPU slot, like local TTS; long renders come back as a
  job: poll `job_status`, `job_cancel` stops the render cleanly.
- Existing output files are never overwritten: use a new `file_name` per version.
- Scenes may load fonts or libraries from the web; for fully offline renders keep
  assets inside the scene folder.
