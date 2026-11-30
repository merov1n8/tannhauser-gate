import { type ChildProcess, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { link, mkdir, stat, unlink } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { InputError } from "../engine.ts";
import { PathError, resolveAllowed } from "../paths.ts";
import type { Adapter, CallContext } from "./types.ts";

export interface RenderConfig {
	enabled: boolean;
}

/**
 * Telemetry, update checks and self-install off (the version is pinned in
 * package.json and updated only through signed commits); no parent-death
 * watch, since the gateway owns cancellation.
 */
const ENV = {
	HYPERFRAMES_NO_TELEMETRY: "1",
	HYPERFRAMES_NO_UPDATE_CHECK: "1",
	HYPERFRAMES_NO_AUTO_INSTALL: "1",
	HF_CLI_TELEMETRY_DISABLED: "1",
	DO_NOT_TRACK: "1",
	HYPERFRAMES_RENDER_DETACHED: "1",
};

/** Runs the pinned HyperFrames CLI from node_modules; settles once the process has exited. */
function hyperframes(
	repoDir: string,
	args: string[],
	ctx: CallContext,
	running: Set<ChildProcess>,
) {
	return new Promise<{ code: number | null; out: string }>(
		(resolve, reject) => {
			const bin = join(repoDir, "node_modules", ".bin", "hyperframes");
			if (!existsSync(bin))
				return reject(
					new Error("hyperframes is not installed (pnpm install)."),
				);
			const child = spawn(bin, args, {
				cwd: repoDir,
				env: {
					PATH: process.env.PATH ?? "/usr/bin:/bin",
					HOME: process.env.HOME ?? "",
					...ENV,
				},
				stdio: ["ignore", "pipe", "pipe"],
			});
			running.add(child);
			let out = "";
			const keep = (c: Buffer) => {
				out = (out + c.toString()).slice(-4000);
			};
			child.stdout.on("data", keep);
			child.stderr.on("data", keep);
			const onAbort = () => {
				child.kill("SIGTERM"); // the CLI turns SIGTERM into a clean render abort
				setTimeout(() => child.kill("SIGKILL"), 10_000).unref();
			};
			ctx.signal.addEventListener("abort", onAbort, { once: true });
			child.on("error", reject);
			child.on("close", (code) => {
				running.delete(child);
				ctx.signal.removeEventListener("abort", onAbort);
				resolve({ code, out });
			});
		},
	);
}

/**
 * HyperFrames scenes (HTML + CSS animation) to video, rendered by headless
 * Chrome. Rendering waits for the shared GPU lock; linting does not.
 */
export function renderAdapter(
	repoDir: string,
	allowedRoots: () => string[],
): Adapter {
	const running = new Set<ChildProcess>();
	const sceneDir = (p: unknown) => {
		if (typeof p !== "string") throw new InputError("scene_dir is required.");
		const dir = resolveAllowed(p, allowedRoots());
		if (!existsSync(join(dir, "index.html")))
			throw new InputError(`No index.html in ${dir}`);
		return dir;
	};

	return {
		id: "render",
		kind: "native",
		tools: () => [
			{
				name: "video_render",
				description:
					"Render a HyperFrames scene directory (index.html) to a video file in output_dir. Long renders run as a background job and wait for the shared GPU.",
				inputSchema: z.object({
					scene_dir: z
						.string()
						.describe("Directory under an allowed root containing index.html."),
					output_dir: z.string(),
					file_name: z
						.string()
						.regex(/^[\w.-]+$/)
						.optional()
						.describe("Base name without extension; defaults to the job id."),
					format: z.enum(["mp4", "webm", "mov"]).optional(),
					quality: z
						.enum(["draft", "looks", "standard", "high", "delivery"])
						.optional(),
					fps: z.number().int().min(1).max(120).optional(),
				}),
				pollIntervalMs: 5000,
				ttlMs: 7 * 24 * 3_600_000,
				usesGpu: true,
			},
			{
				name: "video_lint",
				description:
					"Check a HyperFrames scene directory for errors without rendering (no browser).",
				inputSchema: z.object({ scene_dir: z.string() }),
				pollIntervalMs: 1000,
				ttlMs: 24 * 3_600_000,
			},
		],

		prepare(tool, args) {
			const out: Record<string, unknown> = {
				...args,
				scene_dir: sceneDir(args.scene_dir),
			};
			if (tool === "video_render") {
				if (typeof args.output_dir !== "string")
					throw new InputError("output_dir is required.");
				out.output_dir = resolveAllowed(args.output_dir, allowedRoots());
			}
			return out;
		},

		async call(tool, args, ctx) {
			if (tool === "video_lint") {
				const r = await hyperframes(
					repoDir,
					["lint", args.scene_dir as string, "--json"],
					ctx,
					running,
				);
				return {
					content: [{ type: "text", text: r.out.trim() }],
					...(r.code === 0 ? {} : { isError: true }),
				};
			}
			const format = (args.format as string | undefined) ?? "mp4";
			// Re-check at write time: the volume may have been unmounted since the call was accepted.
			const dir = resolveAllowed(args.output_dir as string, allowedRoots());
			await mkdir(dir, { recursive: true });
			const file = join(
				dir,
				`${(args.file_name as string | undefined) ?? ctx.jobId}.${format}`,
			);
			if (existsSync(file))
				throw new PathError(`Output file already exists: ${file}`);
			const tmp = join(dir, `.${ctx.jobId}.tmp.${format}`);
			const started = Date.now();
			const argv = [
				"render",
				args.scene_dir as string,
				"-o",
				tmp,
				"--format",
				format,
				"--quiet",
			];
			if (args.quality) argv.push("--quality", args.quality as string);
			if (args.fps) argv.push("--fps", String(args.fps));
			const r = await hyperframes(repoDir, argv, ctx, running);
			try {
				if (r.code !== 0 || !existsSync(tmp)) {
					throw new Error(
						`hyperframes render failed (${r.code}): ${r.out.trim().split("\n").slice(-5).join(" | ")}`,
					);
				}
				await link(tmp, file); // never replaces an existing file
			} finally {
				await unlink(tmp).catch(() => {});
			}
			const { size } = await stat(file);
			const meta = {
				path: file,
				bytes: size,
				format,
				elapsed_s: Math.round((Date.now() - started) / 100) / 10,
			};
			return {
				content: [{ type: "text", text: JSON.stringify(meta, null, 2) }],
			};
		},

		/** Daemon shutdown: stop active renders and wait for them to exit. */
		async stop() {
			await Promise.all(
				[...running].map(
					(c) =>
						new Promise<void>((resolve) => {
							c.once("close", () => resolve());
							c.kill("SIGTERM");
							setTimeout(() => c.kill("SIGKILL"), 10_000).unref();
						}),
				),
			);
		},
	};
}
