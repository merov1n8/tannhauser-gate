import { createWriteStream, existsSync } from "node:fs";
import { link, mkdir, readFile, stat, unlink } from "node:fs/promises";
import { basename, extname, join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream as WebReadableStream } from "node:stream/web";
import { z } from "zod";
import { InputError } from "../engine.ts";
import { PathError, resolveAllowed } from "../paths.ts";
import type { Adapter, CallContext } from "./types.ts";

export interface FalConfig {
	enabled: boolean;
	queueUrl: string;
	restUrl: string;
	/** Public schema endpoint used by fal_model_info. */
	schemaUrl: string;
}

interface FalRef {
	request_id: string;
	status_url: string;
	response_url: string;
	cancel_url: string;
	output_dir: string;
	file_prefix: string;
}

const MODEL_ID = /^[a-z0-9][\w.-]*(\/[\w.-]+){1,4}$/i;

const MIME: Record<string, string> = {
	".png": "image/png",
	".jpg": "image/jpeg",
	".jpeg": "image/jpeg",
	".webp": "image/webp",
	".gif": "image/gif",
	".mp4": "video/mp4",
	".mov": "video/quicktime",
	".webm": "video/webm",
	".wav": "audio/wav",
	".mp3": "audio/mpeg",
};
const EXT: Record<string, string> = Object.fromEntries(
	Object.entries(MIME).map(([e, m]) => [m, e]),
);

const sleep = (ms: number, signal: AbortSignal) =>
	new Promise<void>((resolve, reject) => {
		const t = setTimeout(resolve, ms);
		signal.addEventListener(
			"abort",
			() => {
				clearTimeout(t);
				reject(new Error("cancelled"));
			},
			{ once: true },
		);
	});

/**
 * fal.ai: cloud image and video generation through the queue API. The request
 * id is stored before polling, so a gateway restart resumes a paid job instead
 * of losing it. Local input files are uploaded to fal storage; every output URL
 * is downloaded into output_dir and replaced by its local path in the result.
 */
export function falAdapter(
	config: FalConfig,
	allowedRoots: () => string[],
): Adapter {
	const headers = (ctx: CallContext) => {
		const key = ctx.secret("fal");
		if (!key)
			throw new Error('Secret "fal" is not set. Run: keygate secret set fal');
		return { authorization: `Key ${key}`, "content-type": "application/json" };
	};

	const api = async (ctx: CallContext, url: string, init: RequestInit = {}) => {
		const res = await fetch(url, {
			...init,
			headers: { ...headers(ctx), ...init.headers },
			signal: ctx.signal,
		});
		const text = await res.text();
		let body: unknown = text;
		try {
			body = JSON.parse(text);
		} catch {}
		if (!res.ok) {
			const detail =
				(body as { detail?: unknown })?.detail ?? text.slice(0, 300);
			throw new Error(
				`fal ${res.status}: ${typeof detail === "string" ? detail : JSON.stringify(detail)}`,
			);
		}
		return body as Record<string, unknown>;
	};

	/** Uploads one local file to fal storage and returns its URL. */
	const upload = async (ctx: CallContext, path: string) => {
		const contentType =
			MIME[extname(path).toLowerCase()] ?? "application/octet-stream";
		const init = await api(
			ctx,
			`${config.restUrl}/storage/upload/initiate?storage_type=fal-cdn-v3`,
			{
				method: "POST",
				body: JSON.stringify({
					file_name: basename(path),
					content_type: contentType,
				}),
			},
		);
		const put = await fetch(init.upload_url as string, {
			method: "PUT",
			headers: { "content-type": contentType },
			body: await readFile(path),
			signal: ctx.signal,
		});
		if (!put.ok) throw new Error(`fal upload failed: HTTP ${put.status}`);
		return init.file_url as string;
	};

	/** Downloads every https URL in the result into output_dir and swaps in local paths. */
	const collect = async (ctx: CallContext, result: unknown, ref: FalRef) => {
		await mkdir(resolveAllowed(ref.output_dir, allowedRoots()), {
			recursive: true,
		});
		const files: { path: string; bytes: number; url: string }[] = [];
		const walk = async (v: unknown, hint?: string): Promise<unknown> => {
			if (Array.isArray(v)) return Promise.all(v.map((x) => walk(x, hint)));
			if (v && typeof v === "object") {
				const o = v as Record<string, unknown>;
				const out: Record<string, unknown> = {};
				for (const [k, x] of Object.entries(o)) {
					if (
						k === "url" &&
						typeof x === "string" &&
						x.startsWith("https://")
					) {
						out.path = await download(
							ctx,
							x,
							(o.content_type as string | undefined) ?? hint,
							ref,
							files,
						);
					} else
						out[k] = await walk(x, k === "content_type" ? undefined : hint);
				}
				return out;
			}
			return v;
		};
		const local = await walk(result);
		return { local, files };
	};

	const download = async (
		ctx: CallContext,
		url: string,
		contentType: string | undefined,
		ref: FalRef,
		files: { path: string; bytes: number; url: string }[],
	) => {
		const dir = resolveAllowed(ref.output_dir, allowedRoots()); // volume may have been unmounted
		const ext =
			(contentType && EXT[contentType.split(";")[0]]) ||
			extname(new URL(url).pathname) ||
			".bin";
		const file = join(dir, `${ref.file_prefix}-${files.length + 1}${ext}`);
		if (existsSync(file))
			throw new PathError(`Output file already exists: ${file}`);
		const res = await fetch(url, { signal: ctx.signal });
		if (!res.ok || !res.body)
			throw new Error(`fal download failed: HTTP ${res.status}`);
		const tmp = `${file}.${ref.request_id}.part`;
		try {
			await pipeline(
				Readable.fromWeb(res.body as WebReadableStream),
				createWriteStream(tmp, { flags: "wx" }),
			);
			await link(tmp, file);
		} finally {
			await unlink(tmp).catch(() => {});
		}
		files.push({ path: file, bytes: (await stat(file)).size, url });
		return file;
	};

	/** Polls until COMPLETED. A user cancel also cancels at fal; a gateway shutdown does not. */
	const finish = async (ctx: CallContext, ref: FalRef) => {
		const onAbort = () => {
			if (ctx.signal.reason !== "cancel") return; // shutdown: resume after the restart
			void fetch(ref.cancel_url, {
				method: "PUT",
				headers: headers(ctx),
			}).catch(() => {});
		};
		ctx.signal.addEventListener("abort", onAbort, { once: true });
		try {
			let wait = 2000;
			for (;;) {
				const s = await api(ctx, `${ref.status_url}?logs=0`);
				if (s.status === "COMPLETED") {
					if (s.error)
						throw new Error(`fal ${s.error_type ?? "error"}: ${s.error}`);
					break;
				}
				await sleep(wait, ctx.signal);
				wait = Math.min(wait * 1.5, 10_000);
			}
			const result = await api(ctx, ref.response_url);
			const { local, files } = await collect(ctx, result, ref);
			const meta = { request_id: ref.request_id, files, result: local };
			return {
				content: [
					{ type: "text" as const, text: JSON.stringify(meta, null, 2) },
				],
			};
		} finally {
			ctx.signal.removeEventListener("abort", onAbort);
		}
	};

	return {
		id: "fal",
		kind: "native",
		tools: () => [
			{
				name: "fal_run",
				description:
					"Run a fal.ai model (paid; image and video generation), e.g. fal-ai/nano-banana-2, fal-ai/flux/dev, bytedance/seedance-2.0/image-to-video. `input` is the model's own JSON input (see fal_model_info). Local files go in input_files as {field: path or [paths]}; they are uploaded and their URLs set on those fields. Every output file is downloaded into output_dir and returned as a local path.",
				inputSchema: z.object({
					model: z
						.string()
						.regex(MODEL_ID, "a fal model id such as fal-ai/flux/dev"),
					input: z.record(z.string(), z.unknown()),
					input_files: z
						.record(
							z.string(),
							z.union([z.string(), z.array(z.string()).max(10)]),
						)
						.optional(),
					output_dir: z.string(),
					file_prefix: z
						.string()
						.regex(/^[\w.-]+$/)
						.optional()
						.describe(
							"Output names are <prefix>-<n>.<ext>; defaults to the job id.",
						),
				}),
				metered: true,
				pollIntervalMs: 5000,
				ttlMs: 7 * 24 * 3_600_000,
			},
			{
				name: "fal_model_info",
				description:
					"Show a fal.ai model's input fields (from its public OpenAPI schema), to fill fal_run's `input`.",
				inputSchema: z.object({ model: z.string().regex(MODEL_ID) }),
				pollIntervalMs: 1000,
				ttlMs: 24 * 3_600_000,
			},
		],

		prepare(tool, args) {
			if (tool === "fal_model_info") return args;
			const roots = allowedRoots();
			const files = (args.input_files ?? {}) as Record<
				string,
				string | string[]
			>;
			const checked: Record<string, string | string[]> = {};
			for (const [field, v] of Object.entries(files)) {
				if (field in (args.input as object))
					throw new InputError(
						`"${field}" is set in both input and input_files.`,
					);
				const one = (p: string) => {
					const real = resolveAllowed(p, roots);
					if (!existsSync(real))
						throw new PathError(`Input not found: ${real}`);
					return real;
				};
				checked[field] = Array.isArray(v) ? v.map(one) : one(v);
			}
			return {
				...args,
				input_files: checked,
				output_dir: resolveAllowed(args.output_dir as string, roots),
			};
		},

		async call(tool, args, ctx) {
			if (tool === "fal_model_info") {
				const res = await fetch(
					`${config.schemaUrl}?endpoint_id=${encodeURIComponent(args.model as string)}`,
					{ signal: ctx.signal },
				);
				if (!res.ok)
					throw new Error(`fal schema ${res.status} for ${args.model}`);
				const spec = (await res.json()) as {
					components?: {
						schemas?: Record<
							string,
							{ properties?: Record<string, unknown>; required?: string[] }
						>;
					};
				};
				const schemas = spec.components?.schemas ?? {};
				const input = Object.entries(schemas).find(([n]) =>
					/input$/i.test(n),
				)?.[1];
				const out = input
					? {
							model: args.model,
							required: input.required ?? [],
							properties: input.properties ?? {},
						}
					: { model: args.model, schemas: Object.keys(schemas) };
				return {
					content: [{ type: "text", text: JSON.stringify(out, null, 2) }],
				};
			}
			const input = { ...(args.input as Record<string, unknown>) };
			for (const [field, v] of Object.entries(
				args.input_files as Record<string, string | string[]>,
			)) {
				input[field] = Array.isArray(v)
					? await Promise.all(v.map((p) => upload(ctx, p)))
					: await upload(ctx, v);
			}
			const sub = await api(ctx, `${config.queueUrl}/${args.model}`, {
				method: "POST",
				body: JSON.stringify(input),
			});
			const ref: FalRef = {
				request_id: sub.request_id as string,
				status_url: sub.status_url as string,
				response_url: sub.response_url as string,
				cancel_url: sub.cancel_url as string,
				output_dir: args.output_dir as string,
				file_prefix: (args.file_prefix as string | undefined) ?? ctx.jobId,
			};
			ctx.setProviderRef(ref); // before polling: a restart resumes, the paid job is not lost
			return finish(ctx, ref);
		},

		async resume(_tool, ref, ctx) {
			return finish(ctx, ref as FalRef);
		},
	};
}
