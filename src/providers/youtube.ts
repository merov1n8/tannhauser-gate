import { createHash, randomBytes } from "node:crypto";
import { createReadStream, existsSync, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { extname } from "node:path";
import { Readable } from "node:stream";
import { z } from "zod";
import { InputError } from "../engine.ts";
import { PathError, resolveAllowed } from "../paths.ts";
import type { Adapter, CallContext } from "./types.ts";

export interface YouTubeConfig {
	enabled: boolean;
	/** false: only private/unlisted uploads; public and scheduled publishing are refused. */
	allowPublic: boolean;
	authUrl: string;
	tokenUrl: string;
	uploadUrl: string;
	thumbnailUrl: string;
}

const SCOPE = "https://www.googleapis.com/auth/youtube.upload";
const SECRET = {
	id: "youtube_client_id",
	secret: "youtube_client_secret",
	refresh: "youtube_refresh_token",
};

interface UploadRef {
	session: string;
	video_path: string;
	size: number;
	thumbnail_path?: string;
}

const VIDEO_MIME: Record<string, string> = {
	".mp4": "video/mp4",
	".mov": "video/quicktime",
	".webm": "video/webm",
};

/**
 * One-time OAuth (installed-app loopback flow with PKCE). Prints a URL to open
 * in a browser on this machine (or through an SSH port forward), receives the
 * code on 127.0.0.1, and returns the refresh token for the secrets file.
 */
export async function authorize(
	config: YouTubeConfig,
	clientId: string,
	clientSecret: string,
	print: (s: string) => void,
): Promise<string> {
	const verifier = randomBytes(32).toString("base64url");
	const challenge = createHash("sha256").update(verifier).digest("base64url");
	const state = randomBytes(16).toString("hex");
	return new Promise((resolve, reject) => {
		const server = createServer(async (req, res) => {
			const url = new URL(req.url ?? "/", "http://127.0.0.1");
			const code = url.searchParams.get("code");
			if (url.searchParams.get("state") !== state || !code) {
				res.writeHead(400).end("Authorization failed. You can close this tab.");
				return;
			}
			try {
				const redirect = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
				const r = await fetch(config.tokenUrl, {
					method: "POST",
					headers: { "content-type": "application/x-www-form-urlencoded" },
					body: new URLSearchParams({
						grant_type: "authorization_code",
						code,
						client_id: clientId,
						client_secret: clientSecret,
						redirect_uri: redirect,
						code_verifier: verifier,
					}),
				});
				const body = (await r.json()) as {
					refresh_token?: string;
					error?: string;
				};
				if (!body.refresh_token)
					throw new Error(`no refresh token (${body.error ?? r.status})`);
				res
					.writeHead(200)
					.end(
						"keygate is authorized for YouTube uploads. You can close this tab.",
					);
				resolve(body.refresh_token);
			} catch (err) {
				res.writeHead(500).end("Token exchange failed. See the terminal.");
				reject(err);
			} finally {
				server.close();
			}
		});
		server.listen(0, "127.0.0.1", () => {
			const port = (server.address() as { port: number }).port;
			const url = new URL(config.authUrl);
			url.search = new URLSearchParams({
				client_id: clientId,
				redirect_uri: `http://127.0.0.1:${port}`,
				response_type: "code",
				scope: SCOPE,
				access_type: "offline",
				prompt: "consent",
				code_challenge: challenge,
				code_challenge_method: "S256",
				state,
			}).toString();
			print(
				`Open this URL in a browser on this machine (or forward port ${port} over SSH):\n${url}`,
			);
		});
	});
}

/**
 * YouTube upload (videos.insert, resumable) and optional thumbnail. Private by
 * default; public or scheduled publishing only when config.allowPublic is set.
 * The upload session URI is stored before sending bytes, so a gateway restart
 * continues the upload where it stopped.
 */
export function youtubeAdapter(
	config: YouTubeConfig,
	allowedRoots: () => string[],
): Adapter {
	const accessToken = async (ctx: CallContext) => {
		const id = ctx.secret(SECRET.id);
		const secret = ctx.secret(SECRET.secret);
		const refresh = ctx.secret(SECRET.refresh);
		if (!id || !secret || !refresh) {
			throw new Error(
				"YouTube is not authorized. Set youtube_client_id and youtube_client_secret, then run: keygate youtube auth",
			);
		}
		const r = await fetch(config.tokenUrl, {
			method: "POST",
			headers: { "content-type": "application/x-www-form-urlencoded" },
			body: new URLSearchParams({
				grant_type: "refresh_token",
				refresh_token: refresh,
				client_id: id,
				client_secret: secret,
			}),
			signal: ctx.signal,
		});
		const body = (await r.json()) as {
			access_token?: string;
			error?: string;
			error_description?: string;
		};
		if (!body.access_token)
			throw new Error(
				`YouTube token refresh failed: ${body.error ?? r.status} ${body.error_description ?? ""}`.trim(),
			);
		return body.access_token;
	};

	/** Sends the bytes from wherever the session stands; returns the created video resource. */
	const send = async (ctx: CallContext, ref: UploadRef, token: string) => {
		const probe = await fetch(ref.session, {
			method: "PUT",
			headers: {
				authorization: `Bearer ${token}`,
				"content-range": `bytes */${ref.size}`,
			},
			signal: ctx.signal,
		});
		if (probe.status === 200 || probe.status === 201)
			return (await probe.json()) as {
				id: string;
				status?: Record<string, unknown>;
			};
		if (probe.status !== 308)
			throw new Error(
				`YouTube upload session ${probe.status}: ${(await probe.text()).slice(0, 300)}`,
			);
		const range = probe.headers.get("range");
		const offset = range ? Number(range.split("-")[1]) + 1 : 0;
		const r = await fetch(ref.session, {
			method: "PUT",
			headers: {
				authorization: `Bearer ${token}`,
				"content-length": String(ref.size - offset),
				...(offset > 0
					? { "content-range": `bytes ${offset}-${ref.size - 1}/${ref.size}` }
					: {}),
			},
			body: Readable.toWeb(
				createReadStream(ref.video_path, { start: offset }),
			) as ReadableStream,
			duplex: "half",
			signal: ctx.signal,
		} as RequestInit);
		if (r.status !== 200 && r.status !== 201)
			throw new Error(
				`YouTube upload ${r.status}: ${(await r.text()).slice(0, 300)}`,
			);
		return (await r.json()) as { id: string; status?: Record<string, unknown> };
	};

	const finish = async (ctx: CallContext, ref: UploadRef) => {
		const token = await accessToken(ctx);
		const video = await send(ctx, ref, token);
		let thumbnail: string | undefined;
		if (ref.thumbnail_path) {
			const ext = extname(ref.thumbnail_path).toLowerCase();
			const t = await fetch(
				`${config.thumbnailUrl}?videoId=${encodeURIComponent(video.id)}`,
				{
					method: "POST",
					headers: {
						authorization: `Bearer ${token}`,
						"content-type": ext === ".png" ? "image/png" : "image/jpeg",
					},
					body: await readFile(ref.thumbnail_path),
					signal: ctx.signal,
				},
			);
			thumbnail = t.ok
				? "set"
				: `failed (${t.status}): ${(await t.text()).slice(0, 200)}`;
		}
		const meta = {
			video_id: video.id,
			url: `https://youtu.be/${video.id}`,
			studio_url: `https://studio.youtube.com/video/${video.id}/edit`,
			status: video.status,
			...(thumbnail ? { thumbnail } : {}),
		};
		return {
			content: [{ type: "text" as const, text: JSON.stringify(meta, null, 2) }],
		};
	};

	return {
		id: "youtube",
		kind: "native",
		maxConcurrent: 1,
		tools: () => [
			{
				name: "youtube_upload",
				description: `Upload a video to the authorized YouTube channel. Default privacy is private.${config.allowPublic ? " public and publish_at (scheduled; requires privacy private) are allowed." : " Only private and unlisted are allowed; public and scheduled publishing are disabled in the gateway config."} contains_synthetic_media must be declared (true for AI-generated or altered realistic content).`,
				inputSchema: z.object({
					video_path: z.string(),
					title: z.string().min(1).max(100),
					description: z.string().max(5000).optional(),
					tags: z.array(z.string()).max(30).optional(),
					category_id: z
						.string()
						.optional()
						.describe(
							"YouTube category id, e.g. 27 Education, 28 Science & Technology.",
						),
					privacy: z.enum(["private", "unlisted", "public"]).optional(),
					publish_at: z
						.string()
						.datetime()
						.optional()
						.describe(
							"ISO 8601; the video goes public at this time (privacy must be private).",
						),
					made_for_kids: z.boolean(),
					contains_synthetic_media: z.boolean(),
					thumbnail_path: z.string().optional(),
				}),
				pollIntervalMs: 10_000,
				ttlMs: 30 * 24 * 3_600_000,
			},
		],

		prepare(_tool, args) {
			const privacy = (args.privacy as string | undefined) ?? "private";
			if (!config.allowPublic && (privacy === "public" || args.publish_at)) {
				throw new InputError(
					"Public or scheduled publishing is disabled (youtube.allowPublic is false). Upload as private or unlisted.",
				);
			}
			if (args.publish_at && privacy !== "private")
				throw new InputError("publish_at requires privacy private.");
			const roots = allowedRoots();
			const video = resolveAllowed(args.video_path as string, roots);
			if (!existsSync(video)) throw new PathError(`Video not found: ${video}`);
			if (!VIDEO_MIME[extname(video).toLowerCase()])
				throw new InputError("video_path must be .mp4, .mov or .webm.");
			const thumb = args.thumbnail_path
				? resolveAllowed(args.thumbnail_path as string, roots)
				: undefined;
			if (thumb && !/\.(png|jpe?g)$/i.test(thumb))
				throw new InputError("thumbnail_path must be .png or .jpg.");
			return {
				...args,
				privacy,
				video_path: video,
				...(thumb ? { thumbnail_path: thumb } : {}),
			};
		},

		async call(_tool, args, ctx) {
			const token = await accessToken(ctx);
			const size = statSync(args.video_path as string).size;
			const body = {
				snippet: {
					title: args.title,
					description: args.description ?? "",
					...(args.tags ? { tags: args.tags } : {}),
					...(args.category_id ? { categoryId: args.category_id } : {}),
				},
				status: {
					privacyStatus: args.privacy, // always explicit: YouTube defaults to public if omitted
					selfDeclaredMadeForKids: args.made_for_kids,
					containsSyntheticMedia: args.contains_synthetic_media,
					...(args.publish_at ? { publishAt: args.publish_at } : {}),
				},
			};
			const init = await fetch(
				`${config.uploadUrl}?uploadType=resumable&part=snippet,status`,
				{
					method: "POST",
					headers: {
						authorization: `Bearer ${token}`,
						"content-type": "application/json; charset=UTF-8",
						"x-upload-content-length": String(size),
						"x-upload-content-type":
							VIDEO_MIME[extname(args.video_path as string).toLowerCase()],
					},
					body: JSON.stringify(body),
					signal: ctx.signal,
				},
			);
			const session = init.headers.get("location");
			if (!init.ok || !session)
				throw new Error(
					`YouTube upload init ${init.status}: ${(await init.text()).slice(0, 300)}`,
				);
			const ref: UploadRef = {
				session,
				video_path: args.video_path as string,
				size,
				...(args.thumbnail_path
					? { thumbnail_path: args.thumbnail_path as string }
					: {}),
			};
			ctx.setProviderRef(ref); // a restart continues this upload instead of starting another
			return finish(ctx, ref);
		},

		async resume(_tool, ref, ctx) {
			return finish(ctx, ref as UploadRef);
		},
	};
}
