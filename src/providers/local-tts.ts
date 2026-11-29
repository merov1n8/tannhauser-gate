import { createWriteStream, existsSync } from "node:fs";
import { link, mkdir, stat, unlink } from "node:fs/promises";
import { join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { z } from "zod";
import { InputError } from "../engine.ts";
import { PathError, resolveAllowed } from "../paths.ts";
import type { Adapter } from "./types.ts";

export interface LocalTtsConfig {
	enabled: boolean;
	/** A loopback HTTP endpoint that takes POST JSON {text, voice?} and answers with audio bytes. */
	url: string;
	/** Extension for the written file, matching what the endpoint returns. */
	ext: string;
	/** Extra JSON fields sent with every request (model, speed, ...). */
	extraBody: Record<string, unknown>;
}

const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);

/**
 * Generic adapter for a local TTS server (e.g. a model served on localhost).
 * Keyless. Only loopback URLs are accepted, so "local" text never leaves the
 * machine. One request at a time, like other local-model adapters.
 */
export function localTtsAdapter(
	config: LocalTtsConfig,
	allowedRoots: () => string[],
): Adapter {
	return {
		id: "local-tts",
		kind: "native",
		maxConcurrent: 1,
		tools: () => [
			{
				name: "local_tts_speak",
				description:
					"Text to speech with the local TTS server. Writes an audio file and returns its path.",
				inputSchema: z.object({
					text: z.string().min(1),
					voice: z.string().optional(),
					output_dir: z
						.string()
						.describe("Directory under an allowed root; created if missing."),
					file_name: z
						.string()
						.regex(/^[\w.-]+$/)
						.optional()
						.describe("Base name without extension; defaults to the job id."),
				}),
				pollIntervalMs: 2000,
				ttlMs: 7 * 24 * 3_600_000,
			},
		],

		async start() {
			const host = new URL(config.url).hostname;
			if (!LOOPBACK.has(host))
				throw new Error(
					`local-tts url must be a loopback address, got ${host}`,
				);
		},

		prepare(_tool, args) {
			if (typeof args.output_dir !== "string")
				throw new InputError("output_dir is required.");
			return {
				...args,
				output_dir: resolveAllowed(args.output_dir, allowedRoots()),
			};
		},

		async call(_tool, args, ctx) {
			// Re-check at write time: the volume may have been unmounted since the call was accepted.
			const dir = resolveAllowed(args.output_dir as string, allowedRoots());
			await mkdir(dir, { recursive: true });
			const file = join(
				dir,
				`${(args.file_name as string | undefined) ?? ctx.jobId}.${config.ext}`,
			);
			if (existsSync(file))
				throw new PathError(`Output file already exists: ${file}`);
			const started = Date.now();
			const res = await fetch(config.url, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					...config.extraBody,
					text: args.text,
					...(args.voice ? { voice: args.voice } : {}),
				}),
				signal: ctx.signal,
			});
			if (!res.ok || !res.body)
				throw new Error(
					`local-tts returned HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`,
				);
			const part = `${file}.part`;
			try {
				await pipeline(
					Readable.fromWeb(
						res.body as import("node:stream/web").ReadableStream,
					),
					createWriteStream(part, { flags: "wx" }),
				);
				await link(part, file); // never replaces an existing file
			} finally {
				await unlink(part).catch(() => {});
			}
			const { size } = await stat(file);
			return {
				content: [
					{
						type: "text",
						text: JSON.stringify(
							{
								path: file,
								bytes: size,
								elapsed_s: Math.round((Date.now() - started) / 100) / 10,
							},
							null,
							2,
						),
					},
				],
			};
		},
	};
}
