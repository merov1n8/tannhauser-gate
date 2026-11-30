import { spawn } from "node:child_process";
import { existsSync, readdirSync, statSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, rm, stat } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { extname, join } from "node:path";
import { createInterface } from "node:readline";
import { z } from "zod";
import { PathError, resolveAllowed } from "../paths.ts";
import {
	DISABLED_FEATURES,
	defaultReadPaths,
	resolveCodex,
	reviewPermissions,
} from "./openai-review.ts";
import type { Adapter, CallContext } from "./types.ts";

export interface OpenAIImageConfig {
	enabled: boolean;
	/** The codex executable; it uses the ChatGPT plan login in CODEX_HOME. */
	command: string;
	/** Session model; it must accept image input for codex to offer image generation. */
	model: string;
}

/** Everything except image generation itself stays off, as for reviews. */
const DISABLED = DISABLED_FEATURES.filter((f) => f !== "image_generation");

/**
 * OpenAI image generation (gpt-image via codex's image tool) billed to the
 * user's ChatGPT plan, not an API key. codex saves images to
 * $CODEX_HOME/generated_images/<thread_id>/ and does not report the path in its
 * JSONL, so the gateway reads the thread id from the first event, then copies
 * the newest image from that folder into output_dir.
 */
export function openaiImageAdapter(
	config: OpenAIImageConfig,
	allowedRoots: () => string[],
): Adapter {
	const codex = resolveCodex(config.command);
	const codexHome = process.env.CODEX_HOME ?? join(homedir(), ".codex");

	async function generate(args: Record<string, unknown>, ctx: CallContext) {
		const outDir = resolveAllowed(args.output_dir as string, allowedRoots());
		await mkdir(outDir, { recursive: true });
		const file = join(
			outDir,
			`${(args.file_name as string | undefined) ?? ctx.jobId}.png`,
		);
		if (existsSync(file))
			throw new PathError(`Output file already exists: ${file}`);
		const inputs = (args.input_images as string[] | undefined) ?? [];
		// An empty working root: the session can read nothing of the user's.
		const work = await mkdtemp(join(tmpdir(), "keygate-img-"));
		const prompt = [
			"Use the image generation tool exactly once.",
			inputs.length
				? `Edit or combine these images (referenced_image_paths): ${inputs.join(", ")}.`
				: "",
			args.transparent_background ? "Use a transparent background." : "",
			`Image prompt: ${args.prompt}`,
			"Do not run shell commands. When done, reply with only the word DONE.",
		]
			.filter(Boolean)
			.join("\n");
		const argv = [
			"exec",
			"--ignore-user-config",
			"--ignore-rules",
			"--skip-git-repo-check",
			"-C",
			work,
			...reviewPermissions(defaultReadPaths(codex)),
			...DISABLED.flatMap((f) => ["--disable", f]),
			"--json",
			"--model",
			config.model,
			...inputs.flatMap((p) => ["--image", p]),
			prompt,
		];
		const started = Date.now();
		try {
			const { threadId, failure, code } = await new Promise<{
				threadId?: string;
				failure?: string;
				code: number | null;
			}>((resolve, reject) => {
				const child = spawn(codex, argv, {
					env: {
						HOME: homedir(),
						PATH: process.env.PATH ?? "/usr/bin:/bin",
						CODEX_HOME: codexHome,
					},
					stdio: ["ignore", "pipe", "pipe"],
				});
				const onAbort = () => {
					child.kill("SIGTERM");
					setTimeout(() => child.kill("SIGKILL"), 5000).unref();
				};
				ctx.signal.addEventListener("abort", onAbort, { once: true });
				let threadId: string | undefined;
				let failure: string | undefined;
				createInterface({ input: child.stdout }).on("line", (line) => {
					try {
						const ev = JSON.parse(line) as {
							type?: string;
							thread_id?: string;
							message?: string;
							error?: { message?: string };
						};
						if (ev.type === "thread.started") threadId = ev.thread_id;
						if (ev.type === "turn.failed") failure = ev.error?.message;
						if (
							ev.type === "error" &&
							ev.message &&
							!/^Reconnecting/.test(ev.message)
						)
							failure = ev.message;
					} catch {}
				});
				child.on("error", reject);
				child.on("close", (code) => {
					ctx.signal.removeEventListener("abort", onAbort);
					resolve({ threadId, failure, code });
				});
			});
			if (ctx.signal.aborted) throw new Error("cancelled");
			const dir = threadId
				? join(codexHome, "generated_images", threadId.replace(/[^\w-]/g, "_"))
				: "";
			const images =
				dir && existsSync(dir)
					? readdirSync(dir)
							.filter((f) => /\.(png|jpe?g|webp)$/i.test(f))
							.map((f) => join(dir, f))
							.sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)
					: [];
			if (!images.length) {
				throw new Error(
					`codex produced no image (exit ${code})${failure ? `: ${failure}` : ""}`,
				);
			}
			const target =
				extname(images[0]).toLowerCase() === ".png"
					? file
					: file.replace(/\.png$/, extname(images[0]));
			await copyFile(images[0], target, 1 /* COPYFILE_EXCL: never overwrite */);
			const meta = {
				path: target,
				bytes: (await stat(target)).size,
				model: "gpt-image (via codex, ChatGPT plan)",
				elapsed_s: Math.round((Date.now() - started) / 1000),
			};
			return {
				content: [
					{ type: "text" as const, text: JSON.stringify(meta, null, 2) },
				],
			};
		} finally {
			await rm(work, { recursive: true, force: true });
		}
	}

	return {
		id: "openai-image",
		kind: "native",
		maxConcurrent: 1,
		tools: () => [
			{
				name: "openai_image",
				description:
					"Generate or edit an image with OpenAI's image model through the ChatGPT plan (codex). Counts toward the plan's usage limits. Writes a PNG into output_dir. Optional input_images (up to 5, under allowed roots) are edited or combined.",
				inputSchema: z.object({
					prompt: z.string().min(1).max(4000),
					input_images: z.array(z.string()).max(5).optional(),
					transparent_background: z.boolean().optional(),
					output_dir: z.string(),
					file_name: z
						.string()
						.regex(/^[\w.-]+$/)
						.optional(),
				}),
				metered: true,
				pollIntervalMs: 5000,
				ttlMs: 7 * 24 * 3_600_000,
				promoteAfterMs: 0,
			},
		],
		prepare(_tool, args) {
			const roots = allowedRoots();
			const inputs = ((args.input_images as string[] | undefined) ?? []).map(
				(p) => {
					const real = resolveAllowed(p, roots);
					if (!existsSync(real))
						throw new PathError(`Input not found: ${real}`);
					return real;
				},
			);
			return {
				...args,
				input_images: inputs,
				output_dir: resolveAllowed(args.output_dir as string, roots),
			};
		},
		call: (_tool, args, ctx) => generate(args, ctx),
	};
}
