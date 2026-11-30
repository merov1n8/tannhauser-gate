---

name: meshy
description: "Paid 3D asset generation through keygate's Meshy tools (text or image to 3D, retexture, remesh, rig, animate, convert) and downloading the models. Use for game or product 3D assets."
---

# Meshy: 3D assets (paid)

Meshy jobs are asynchronous: a create call returns a Meshy task id within seconds,
the model is ready minutes later. Credits are spent per create call.

## Workflow

1. **Create**:
   - `meshy_text_to_3d {prompt, ai_model, ...}`: a preview mesh. `ai_model`
     `meshy-6-lite` is the cheap draft (5 credits); `meshy-7.1` / `latest` for quality.
   - `meshy_image_to_3d {image_url or file_path, ...}`: from a reference image
     (`file_path` must be under an allowed root).
   - Prefer a reference image for control: generate it first (e.g. `openai_image`).
2. **Wait**: `meshy_get_task_status {task_id}` (it can wait until done; long waits come
   back as a gateway job: poll `job_status`).
3. **Refine or post-process** as needed: `meshy_text_to_3d_refine` (texture a
   preview), `meshy_retexture`, `meshy_remesh` (polycount), `meshy_rig` and
   `meshy_animate` (characters; `meshy_list_animations` for action ids),
   `meshy_convert` / `meshy_resize`.
4. **Download**: `meshy_download_model {task_id, save_to}`. `save_to` is required and
   must be a file path under an allowed root (e.g. `<project>/models/chest.glb`).
   Meshy's own URLs expire after a few days; local files are permanent.

## Notes

- `meshy_list_tasks` finds earlier task ids; `meshy_cancel_task` cancels one.
- Ask before expensive steps (8K textures, Ultra geometry); state the credit cost.
- Printing and slicer tools are not exposed by the gateway.
