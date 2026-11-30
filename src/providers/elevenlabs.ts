import { createWriteStream, existsSync } from "node:fs";
import { link, mkdir, stat, unlink } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import type { CallToolResult } from "@modelcontextprotocol/server";
import { z } from "zod";
import { PathError, resolveAllowed } from "../paths.ts";
import type { Adapter, CallContext, ToolDef } from "./types.ts";

export interface ElevenLabsConfig {
	enabled: boolean;
	/** https://api.elevenlabs.io, or a regional host. */
	baseUrl: string;
}

const OUTPUT_FORMATS = [
	"mp3_22050_32",
	"mp3_24000_48",
	"mp3_44100_32",
	"mp3_44100_64",
	"mp3_44100_96",
	"mp3_44100_128",
	"mp3_44100_192",
	"opus_48000_64",
	"opus_48000_128",
	"pcm_16000",
	"pcm_24000",
	"pcm_44100",
	"wav_16000",
	"wav_24000",
	"wav_44100",
	"ulaw_8000",
] as const;

const output = {
	output_dir: z
		.string()
		.describe("Directory under an allowed root; created if missing."),
	file_name: z
		.string()
		.regex(/^[\w.-]+$/)
		.optional()
		.describe("Base name without extension; defaults to the job id."),
	output_format: z
		.enum(OUTPUT_FORMATS)
		.optional()
		.describe("Default mp3_44100_128."),
};

const extOf = (format: string) => format.split("_")[0];

const TOOLS: ToolDef[] = [
	{
		name: "elevenlabs_text_to_speech",
		description:
			"Convert text to speech with an ElevenLabs voice. Writes an audio file and returns its path. Use elevenlabs_search_voices to find a voice_id.",
		inputSchema: z.object({
			text: z.string().min(1),
			voice_id: z.string(),
			model_id: z
				.string()
				.optional()
				.describe(
					"e.g. eleven_v4, eleven_flash_v2_5; API default eleven_multilingual_v2.",
				),
			language_code: z.string().optional(),
			...output,
		}),
		pollIntervalMs: 3000,
		ttlMs: 7 * 24 * 3_600_000,
		metered: true,
	},
	{
		name: "elevenlabs_text_to_sound_effects",
		description:
			"Generate a sound effect from a text description. Writes an audio file and returns its path.",
		inputSchema: z.object({
			text: z.string().min(1),
			duration_seconds: z.number().min(0.5).max(30).optional(),
			prompt_influence: z.number().min(0).max(1).optional(),
			loop: z.boolean().optional(),
			model_id: z
				.string()
				.optional()
				.describe("eleven_text_to_sound_v3 recommended."),
			...output,
		}),
		pollIntervalMs: 3000,
		ttlMs: 7 * 24 * 3_600_000,
		metered: true,
	},
	{
		name: "elevenlabs_compose_music",
		description:
			"Compose music from a prompt. Can take minutes. Writes an audio file and returns its path.",
		inputSchema: z.object({
			prompt: z.string().min(1),
			music_length_ms: z.number().int().min(3000).max(600_000).optional(),
			force_instrumental: z.boolean().optional(),
			model_id: z.string().optional().describe("music_v2_5 recommended."),
			...output,
		}),
		pollIntervalMs: 10_000,
		ttlMs: 7 * 24 * 3_600_000,
		metered: true,
	},
	{
		name: "elevenlabs_search_voices",
		description: "Search the voices available to this account.",
		inputSchema: z.object({
			search: z.string().optional(),
			voice_type: z
				.enum([
					"personal",
					"community",
					"default",
					"workspace",
					"non-default",
					"non-community",
					"saved",
				])
				.optional(),
			category: z
				.enum(["premade", "cloned", "generated", "professional"])
				.optional(),
			page_size: z.number().int().min(1).max(100).optional(),
			next_page_token: z.string().optional(),
		}),
		pollIntervalMs: 1000,
		ttlMs: 24 * 3_600_000,
	},
	{
		name: "elevenlabs_list_models",
		description:
			"List ElevenLabs models with their capabilities and per-request text limits.",
		inputSchema: z.object({}),
		pollIntervalMs: 1000,
		ttlMs: 24 * 3_600_000,
	},
];

interface Http {
	status: number;
	headers: Record<string, string | string[] | undefined>;
}

/** Turns the documented error body {detail:{code,message}} (or 422 detail[]) into one line. */
function errorText(status: number, body: string): string {
	try {
		const { detail } = JSON.parse(body) as { detail?: unknown };
		if (Array.isArray(detail))
			return `ElevenLabs ${status} validation_error: ${detail.map((d) => d.msg).join("; ")}`;
		if (detail && typeof detail === "object") {
			const d = detail as { code?: string; status?: string; message?: string };
			return `ElevenLabs ${status} ${d.code ?? d.status ?? "error"}: ${d.message ?? ""}`.trim();
		}
		if (typeof detail === "string") return `ElevenLabs ${status}: ${detail}`;
	} catch {}
	return `ElevenLabs ${status}: ${body.slice(0, 300)}`;
}

export function elevenlabsAdapter(
	config: ElevenLabsConfig,
	allowedRoots: () => string[],
): Adapter {
	/**
	 * node:https instead of fetch: no headers timeout (music can take minutes
	 * before the first byte) and the audio streams straight to disk.
	 */
	const send = (
		ctx: CallContext,
		method: "GET" | "POST",
		path: string,
		body: unknown,
		onOk: (res: NodeJS.ReadableStream, http: Http) => Promise<unknown>,
	) =>
		new Promise<unknown>((resolve, reject) => {
			const key = ctx.secret("elevenlabs");
			if (!key)
				return reject(
					new Error(
						'Secret "elevenlabs" is not set. Run: keygate secret set elevenlabs',
					),
				);
			const payload = body === undefined ? undefined : JSON.stringify(body);
			const url = new URL(path, config.baseUrl);
			// Plain http only for a local test double; the real API is https.
			const request = url.protocol === "http:" ? httpRequest : httpsRequest;
			const req = request(
				url,
				{
					method,
					signal: ctx.signal,
					headers: {
						"xi-api-key": key,
						accept: "*/*",
						...(payload
							? {
									"content-type": "application/json",
									"content-length": Buffer.byteLength(payload),
								}
							: {}),
					},
				},
				(res) => {
					const http = { status: res.statusCode ?? 0, headers: res.headers };
					if (http.status >= 200 && http.status < 300) {
						onOk(res, http).then(resolve, reject);
						return;
					}
					let text = "";
					res.setEncoding("utf8");
					res.on("data", (c: string) => {
						if (text.length < 4000) text += c;
					});
					res.on("end", () => reject(new Error(errorText(http.status, text))));
					res.on("error", reject);
				},
			);
			req.on("error", reject);
			req.end(payload);
		});

	const getJson = (ctx: CallContext, path: string) =>
		send(ctx, "GET", path, undefined, async (res) => {
			let text = "";
			for await (const c of res) text += c;
			return JSON.parse(text);
		});

	/** POSTs and streams the audio to <dir>/<name>.<ext>.part, then links it into place; never overwrites. */
	const toFile = async (
		ctx: CallContext,
		path: string,
		body: unknown,
		args: Record<string, unknown>,
	) => {
		const format =
			(args.output_format as string | undefined) ?? "mp3_44100_128";
		// Re-check at write time: the volume may have been unmounted since the call was accepted.
		const dir = resolveAllowed(args.output_dir as string, allowedRoots());
		await mkdir(dir, { recursive: true });
		const file = join(
			dir,
			`${(args.file_name as string | undefined) ?? ctx.jobId}.${extOf(format)}`,
		);
		// Checked before the request so an existing file never costs credits.
		if (existsSync(file))
			throw new PathError(`Output file already exists: ${file}`);
		const part = `${file}.part`;
		const started = Date.now();
		const meta = (await send(
			ctx,
			"POST",
			`${path}?output_format=${format}`,
			body,
			async (res, http) => {
				const out = createWriteStream(part, { flags: "wx" });
				try {
					await pipeline(res, out);
				} catch (err) {
					await unlink(part).catch(() => {});
					throw err;
				}
				// link() fails with EEXIST instead of replacing, unlike rename().
				try {
					await link(part, file);
				} finally {
					await unlink(part).catch(() => {});
				}
				return {
					request_id: http.headers["request-id"],
					character_cost: http.headers["character-cost"],
					song_id: http.headers["song-id"],
				};
			},
		)) as Record<string, unknown>;
		const { size } = await stat(file);
		return {
			path: file,
			bytes: size,
			output_format: format,
			elapsed_s: Math.round((Date.now() - started) / 100) / 10,
			...Object.fromEntries(
				Object.entries(meta).filter(([, v]) => v !== undefined),
			),
		};
	};

	const pick = (args: Record<string, unknown>, keys: string[]) =>
		Object.fromEntries(
			keys.filter((k) => args[k] !== undefined).map((k) => [k, args[k]]),
		);

	const ok = (value: unknown): CallToolResult => ({
		content: [{ type: "text", text: JSON.stringify(value, null, 2) }],
	});

	return {
		id: "elevenlabs",
		kind: "native",
		tools: () => TOOLS,

		prepare(_tool, args) {
			if (args.output_dir === undefined) return args;
			if (typeof args.output_dir !== "string")
				throw new PathError("output_dir must be a path.");
			return {
				...args,
				output_dir: resolveAllowed(args.output_dir, allowedRoots()),
			};
		},

		async call(tool, args, ctx) {
			switch (tool) {
				case "elevenlabs_text_to_speech":
					return ok(
						await toFile(
							ctx,
							`/v1/text-to-speech/${encodeURIComponent(args.voice_id as string)}`,
							pick(args, ["text", "model_id", "language_code"]),
							args,
						),
					);
				case "elevenlabs_text_to_sound_effects":
					return ok(
						await toFile(
							ctx,
							"/v1/sound-generation",
							pick(args, [
								"text",
								"duration_seconds",
								"prompt_influence",
								"loop",
								"model_id",
							]),
							args,
						),
					);
				case "elevenlabs_compose_music":
					return ok(
						await toFile(
							ctx,
							"/v1/music",
							pick(args, [
								"prompt",
								"music_length_ms",
								"force_instrumental",
								"model_id",
							]),
							args,
						),
					);
				case "elevenlabs_search_voices": {
					const q = new URLSearchParams(
						Object.entries(
							pick(args, [
								"search",
								"voice_type",
								"category",
								"page_size",
								"next_page_token",
							]),
						).map(([k, v]) => [k, String(v)]),
					);
					const r = (await getJson(ctx, `/v2/voices?${q}`)) as {
						voices: {
							voice_id: string;
							name: string;
							category?: string;
							labels?: unknown;
							description?: string;
							preview_url?: string | null;
						}[];
						has_more: boolean;
						next_page_token?: string | null;
					};
					return ok({
						voices: r.voices.map((v) => ({
							voice_id: v.voice_id,
							name: v.name,
							category: v.category,
							labels: v.labels,
							description: v.description,
							preview_url: v.preview_url,
						})),
						has_more: r.has_more,
						next_page_token: r.next_page_token ?? null,
					});
				}
				case "elevenlabs_list_models": {
					const r = (await getJson(ctx, "/v1/models")) as {
						model_id: string;
						name: string;
						can_do_text_to_speech?: boolean;
						maximum_text_length_per_request?: number;
						languages?: unknown[];
					}[];
					return ok(
						r.map((m) => ({
							model_id: m.model_id,
							name: m.name,
							can_do_text_to_speech: m.can_do_text_to_speech,
							maximum_text_length_per_request:
								m.maximum_text_length_per_request,
							languages: m.languages?.length,
						})),
					);
				}
				default:
					throw new Error(`Unknown tool: ${tool}`);
			}
		},
	};
}
