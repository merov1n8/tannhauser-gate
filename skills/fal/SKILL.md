---

name: fal
description: "Paid image and video generation through keygate's fal.ai tools (any fal model, e.g. nano-banana-2, flux, seedance, kling, veo). Use for text-to-image, image editing, text-to-video and image-to-video when a cloud model is needed."
---

# fal.ai: images and video (paid)

fal runs hundreds of models; each has its own input fields and price. The gateway
holds the key, uploads local inputs and downloads every output to local files.

## Workflow

1. **Choose the model** (examples, check current ones on fal.ai):
   - text to image: `fal-ai/nano-banana-2`, `fal-ai/flux-2-pro`, `fal-ai/flux/dev`
   - image editing: `fal-ai/nano-banana-2/edit`
   - text to video: `bytedance/seedance-2.0/text-to-video`, `fal-ai/veo3.1`
   - image to video: `bytedance/seedance-2.0/image-to-video`, `fal-ai/kling-video/v3/pro/image-to-video`
2. **Read its inputs**: `fal_model_info {model}` lists required and optional fields.
   Do not guess field names; they differ per model (`image_url`, `image_urls`,
   `start_image_url`, ...).
3. **Run**: `fal_run {model, input: {...}, input_files?: {field: path or [paths]}, output_dir, file_prefix?}`.
   - Put local images or videos in `input_files` (paths under an allowed root);
     they are uploaded and the field is set to the uploaded URL. Do not also set
     that field in `input`.
   - Outputs come back as local files `<file_prefix>-<n>.<ext>`; the result shows
     the model's JSON with each URL replaced by its local `path`.
4. Video models take minutes: the call becomes a job; poll `job_status`. A gateway
   restart resumes polling, so a paid job is never lost; `job_cancel` cancels it at
   fal too.

## Cost discipline

- Generate one draft at low resolution or short duration before a full run.
- Do not loop retries on `content_policy_violation` or validation errors: fix the
  input instead.
