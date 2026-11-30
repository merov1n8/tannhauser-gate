import { join } from "node:path";
import type { ProxySpec } from "./proxy.ts";

export interface MeshyConfig {
	enabled: boolean;
	command: string;
	args: string[];
}

/**
 * Official Meshy MCP server (@meshy-ai/meshy-mcp-server, verified 0.6.13).
 * Create tools return a Meshy task id within seconds; meshy_get_task_status
 * with wait=true is the long call that gets promoted to a job.
 * Hidden: meshy_creative_lab (blocks for the whole pipeline), slicer and
 * printability tools, balance/usage/workspace listing.
 */
export function meshySpec(config: MeshyConfig, stateDir: string): ProxySpec {
	return {
		id: "meshy",
		command: config.command,
		args: config.args,
		cwd: join(stateDir, "upstream", "meshy"),
		secretEnv: { meshy: "MESHY_API_KEY" },
		allow: [
			"meshy_text_to_3d",
			"meshy_text_to_3d_refine",
			"meshy_image_to_3d",
			"meshy_multi_image_to_3d",
			"meshy_text_to_image",
			"meshy_image_to_image",
			"meshy_remesh",
			"meshy_retexture",
			"meshy_rig",
			"meshy_animate",
			"meshy_text_to_motion",
			"meshy_list_animations",
			"meshy_convert",
			"meshy_resize",
			"meshy_uv_unwrap",
			"meshy_get_task_status",
			"meshy_list_tasks",
			"meshy_cancel_task",
			"meshy_download_model",
		],
		inputPathArgs: ["file_path", "file_paths", "reference_file_paths"],
		// Without save_to the upstream writes into its own cwd inside the state dir.
		outputPathArgs: { meshy_download_model: ["save_to"] },
		idempotent: [
			"meshy_get_task_status",
			"meshy_list_tasks",
			"meshy_download_model",
		],
		// Everything that starts a Meshy task spends credits.
		metered: [
			"meshy_text_to_3d",
			"meshy_text_to_3d_refine",
			"meshy_image_to_3d",
			"meshy_multi_image_to_3d",
			"meshy_text_to_image",
			"meshy_image_to_image",
			"meshy_remesh",
			"meshy_retexture",
			"meshy_rig",
			"meshy_animate",
			"meshy_text_to_motion",
			"meshy_convert",
			"meshy_resize",
			"meshy_uv_unwrap",
		],
		pollIntervalMs: 10_000,
		ttlMs: 7 * 24 * 3_600_000,
		callTimeoutMs: 2 * 3_600_000,
	};
}
