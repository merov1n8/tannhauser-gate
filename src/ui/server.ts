/**
 * Local web UI: status, quick read-aloud, voice lab, report projects.
 * Listens on 127.0.0.1 only. Reach it from another machine over an SSH tunnel,
 * or over HTTPS through `tailscale serve` (ui.allowedHosts). Login is a
 * one-time link from `keygate ui`, exchanged for an HttpOnly SameSite=Strict
 * session cookie that survives restarts; through tailscale serve, listed
 * Tailscale logins (ui.tailscaleLogins) are let in by the identity header.
 * Every request checks Host; every state-changing request also requires an
 * Origin equal to the UI's own origin.
 * Work is started through the job engine, so limits, audit and the GPU lock apply.
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import {
	createReadStream,
	existsSync,
	readFileSync,
	statSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import {
	createServer,
	type IncomingMessage,
	type Server,
	type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import { extname, join } from "node:path";
import type { Engine } from "../engine.ts";
import { InputError, isTerminal, LimitError } from "../engine.ts";
import { log } from "../log.ts";
import { PathError, resolveAllowed } from "../paths.ts";
import {
	type Project,
	readProjects,
	removeProject,
	setProject,
} from "../projects.ts";
import { addVoice, listVoices, removeVoice, updateVoice } from "../voices.ts";

const LOGIN_FILE = "ui-login.json";
const SESSIONS_FILE = "ui-sessions.json";
const DAY = 24 * 3_600_000;
const UI_TOOLS = new Set(["tts_speak", "tts_read"]);
const AUDIO: Record<string, string> = {
	".wav": "audio/wav",
	".mp3": "audio/mpeg",
};
const STATIC: Record<string, string> = {
	"/": "index.html",
	"/app.js": "app.js",
	"/app.css": "app.css",
};
const TYPES: Record<string, string> = {
	".html": "text/html; charset=utf-8",
	".js": "text/javascript",
	".css": "text/css",
};

const sha = (s: string) => createHash("sha256").update(s).digest("hex");

/** CLI: writes a one-time login token (10 minutes) and returns it. */
export function issueLogin(stateDir: string): string {
	const token = randomBytes(24).toString("base64url");
	writeFileSync(
		join(stateDir, LOGIN_FILE),
		JSON.stringify({ hash: sha(token), exp: Date.now() + 600_000 }),
		{ mode: 0o600 },
	);
	return token;
}

/** Consumes the one-time token: valid once, until it expires. */
function redeemLogin(stateDir: string, token: string): boolean {
	const f = join(stateDir, LOGIN_FILE);
	if (!existsSync(f)) return false;
	const { hash, exp } = JSON.parse(readFileSync(f, "utf8")) as {
		hash: string;
		exp: number;
	};
	unlinkSync(f);
	const a = Buffer.from(sha(token));
	const b = Buffer.from(hash);
	return Date.now() < exp && a.length === b.length && timingSafeEqual(a, b);
}

/**
 * Login sessions that survive a daemon restart: only sha256(session id) and the
 * expiry are stored (0600). Sliding expiry: each use extends a session, written
 * back at most once an hour.
 */
class SessionStore {
	private readonly file: string;
	private readonly ttl: number;
	private sessions: Record<string, number>;

	constructor(stateDir: string, days: number) {
		this.file = join(stateDir, SESSIONS_FILE);
		this.ttl = Math.max(1, days) * DAY;
		this.sessions = existsSync(this.file)
			? (JSON.parse(readFileSync(this.file, "utf8")) as Record<string, number>)
			: {};
	}

	get maxAgeS(): number {
		return Math.round(this.ttl / 1000);
	}

	create(): string {
		const id = randomBytes(32).toString("base64url");
		this.sessions[sha(id)] = Date.now() + this.ttl;
		this.save();
		return id;
	}

	valid(id: string): boolean {
		const key = sha(id);
		const exp = this.sessions[key];
		if (!exp || exp < Date.now()) return false;
		const next = Date.now() + this.ttl;
		if (next - exp > 3_600_000) {
			this.sessions[key] = next;
			this.save();
		}
		return true;
	}

	private save(): void {
		const now = Date.now();
		for (const [k, exp] of Object.entries(this.sessions))
			if (exp < now) delete this.sessions[k];
		writeFileSync(this.file, JSON.stringify(this.sessions), { mode: 0o600 });
	}
}

/** Decodes an RFC 2047 Q-encoded word (=?UTF-8?q?...?=), as Tailscale uses for non-ASCII values. */
function decodeQ(v: string): string {
	const m = /^=\?utf-8\?q\?(.*)\?=$/i.exec(v.trim());
	if (!m) return v.trim();
	const bytes = m[1]
		.replace(/_/g, " ")
		.replace(/=([0-9A-F]{2})/gi, (_, h: string) =>
			String.fromCharCode(Number.parseInt(h, 16)),
		);
	return Buffer.from(bytes, "latin1").toString("utf8");
}

export interface UiOptions {
	engine: Engine;
	stateDir: string;
	port: number;
	/** Extra Host names served over HTTPS by a local reverse proxy (e.g. `tailscale serve`). */
	allowedHosts?: string[];
	/** Session lifetime in days (sliding). */
	sessionDays?: number;
	/** Tailscale logins (e.g. "you@github") allowed in without a login link, via a proxied host only. */
	tailscaleLogins?: string[];
	allowedRoots: () => string[];
	/** Where UI-started audio goes; must sit under an allowed root. */
	outputDir: () => string;
}

export async function startUi(
	o: UiOptions,
): Promise<{ server: Server; port: number }> {
	const sessions = new SessionStore(o.stateDir, o.sessionDays ?? 1);
	const proxied = new Set(o.allowedHosts ?? []);
	const dir = import.meta.dirname;
	let port = o.port;

	const json = (res: ServerResponse, status: number, body: unknown) => {
		res
			.writeHead(status, {
				"content-type": "application/json",
				"cache-control": "no-store",
			})
			.end(JSON.stringify(body));
	};

	const readBody = async (req: IncomingMessage) => {
		let s = "";
		for await (const c of req) {
			s += c;
			if (s.length > 200_000) throw new InputError("Request too large.");
		}
		return s ? (JSON.parse(s) as Record<string, unknown>) : {};
	};

	/** Validation errors from the projects/voices modules are the user's input, not server faults. */
	const input = <T>(fn: () => T): T => {
		try {
			return fn();
		} catch (err) {
			throw new InputError(err instanceof Error ? err.message : String(err));
		}
	};

	const trustedLogins = new Set(
		(o.tailscaleLogins ?? []).map((l) => l.toLowerCase()),
	);

	/**
	 * Tailscale identity login. `tailscale serve` strips any client-sent
	 * Tailscale-User-* headers and sets its own for tailnet users (not tagged
	 * devices); this is only consulted for a proxied host, never for a direct
	 * 127.0.0.1 request, and only for logins listed in ui.tailscaleLogins.
	 */
	const tailscaleUser = (req: IncomingMessage): string | undefined => {
		if (!trustedLogins.size) return undefined;
		const raw = req.headers["tailscale-user-login"];
		if (typeof raw !== "string" || !raw) return undefined;
		const login = decodeQ(raw).toLowerCase();
		return trustedLogins.has(login) ? login : undefined;
	};

	const cookie = (id: string, secure: boolean) =>
		`kg_session=${id}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${sessions.maxAgeS}${secure ? "; Secure" : ""}`;

	const session = (req: IncomingMessage) => {
		const id = /(?:^|;\s*)kg_session=([\w-]+)/.exec(
			req.headers.cookie ?? "",
		)?.[1];
		return id ? sessions.valid(id) : false;
	};

	const api = async (req: IncomingMessage, res: ServerResponse, url: URL) => {
		const m = req.method ?? "GET";
		const parts = url.pathname.split("/").slice(2); // ["status"] | ["projects", name] ...
		const [resource, name] = parts;

		if (resource === "status" && m === "GET") {
			const tools = o.engine.tools().map((t) => t.name);
			const jobs = o.engine.list(25).map((j) => ({
				id: j.id,
				tool: j.tool,
				status: j.status,
				message: j.status_message,
				created: j.created_at,
				updated: j.updated_at,
			}));
			return json(res, 200, {
				tools,
				jobs,
				roots: o.allowedRoots(),
				output_dir: o.outputDir(),
			});
		}

		if (resource === "projects") {
			if (m === "GET") return json(res, 200, readProjects(o.stateDir));
			if (m === "PUT" && name) {
				const body = (await readBody(req)) as Project;
				input(() => setProject(o.stateDir, name, body));
				return json(res, 200, { ok: true });
			}
			if (m === "DELETE" && name)
				return json(res, 200, { ok: removeProject(o.stateDir, name) });
		}

		if (resource === "voices") {
			if (m === "GET") {
				return json(
					res,
					200,
					listVoices(o.stateDir).map(
						({ name: n, lang, note, speed, temperature, addedAt }) => ({
							name: n,
							lang,
							note,
							speed,
							temperature,
							addedAt,
						}),
					),
				);
			}
			if (m === "POST") {
				const b = await readBody(req);
				const source = resolveAllowed(String(b.path ?? ""), o.allowedRoots());
				const v = input(() =>
					addVoice(o.stateDir, {
						name: String(b.name),
						lang: String(b.lang),
						text: String(b.text ?? ""),
						source,
						note: b.note ? String(b.note) : undefined,
					}),
				);
				return json(res, 200, { name: v.name });
			}
			if (m === "PUT" && name) {
				const b = await readBody(req);
				const v = input(() =>
					updateVoice(o.stateDir, name, {
						...(b.speed !== undefined ? { speed: Number(b.speed) } : {}),
						...(b.temperature !== undefined && b.temperature !== null
							? { temperature: Number(b.temperature) }
							: {}),
						...(b.note !== undefined ? { note: String(b.note) } : {}),
					}),
				);
				return json(res, 200, {
					name: v.name,
					speed: v.speed,
					temperature: v.temperature,
				});
			}
			if (m === "DELETE" && name)
				return json(res, 200, { ok: removeVoice(o.stateDir, name) });
		}

		if (resource === "run" && m === "POST") {
			const b = await readBody(req);
			const tool = String(b.tool);
			if (!UI_TOOLS.has(tool))
				throw new InputError("The UI can only run tts_speak and tts_read.");
			const args = {
				...(b.args as Record<string, unknown>),
				output_dir: o.outputDir(),
			};
			const job = o.engine.start(tool, args);
			o.engine.audit(`ui:${tool}`, args, job.id, "started");
			return json(res, 200, { job_id: job.id });
		}

		if (resource === "jobs" && m === "GET" && name) {
			const job = await o.engine.wait(
				name,
				Number(url.searchParams.get("wait") ?? 0) * 1000,
			);
			if (!job) return json(res, 404, { error: "Job not found." });
			const result = isTerminal(job.status) ? o.engine.result(job) : undefined;
			// Progress (with the text being spoken) is memory-only and shown only here, locally.
			const progress = o.engine.progress(job.id);
			return json(res, 200, {
				id: job.id,
				status: job.status,
				message: job.status_message,
				result,
				progress,
			});
		}

		if (resource === "jobs" && m === "DELETE" && name) {
			return json(res, 200, {
				status: o.engine.cancel(name)?.status ?? "not_found",
			});
		}

		if (resource === "audio" && m === "GET") {
			const path = resolveAllowed(
				String(url.searchParams.get("path")),
				o.allowedRoots(),
			);
			const type = AUDIO[extname(path).toLowerCase()];
			if (!type || !existsSync(path))
				return json(res, 404, { error: "Not an audio file." });
			const size = statSync(path).size;
			const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range ?? "");
			if (range) {
				const start = Number(range[1]);
				const end = range[2] ? Math.min(Number(range[2]), size - 1) : size - 1;
				res.writeHead(206, {
					"content-type": type,
					"content-range": `bytes ${start}-${end}/${size}`,
					"content-length": end - start + 1,
					"accept-ranges": "bytes",
				});
				return createReadStream(path, { start, end }).pipe(res);
			}
			res.writeHead(200, {
				"content-type": type,
				"content-length": size,
				"accept-ranges": "bytes",
			});
			return createReadStream(path).pipe(res);
		}

		json(res, 404, { error: "Not found." });
	};

	const server = createServer(async (req, res) => {
		res.setHeader(
			"content-security-policy",
			"default-src 'self'; media-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
		);
		res.setHeader("x-content-type-options", "nosniff");
		res.setHeader("referrer-policy", "no-referrer");
		const host = req.headers.host ?? "";
		const local = host === `127.0.0.1:${port}` || host === `localhost:${port}`;
		// A proxied host (tailscale serve) is reached over HTTPS; locally it is plain HTTP.
		if (!local && !proxied.has(host))
			return res.writeHead(403).end("Forbidden");
		const origin = local ? `http://${host}` : `https://${host}`;
		const url = new URL(req.url ?? "/", origin);
		const writes = req.method !== "GET" && req.method !== "HEAD";
		if (writes && req.headers.origin !== origin)
			return res.writeHead(403).end("Forbidden");

		try {
			if (url.pathname === "/login") {
				if (!redeemLogin(o.stateDir, url.searchParams.get("t") ?? "")) {
					return res
						.writeHead(401, { "content-type": "text/plain" })
						.end(
							"This login link is invalid or used. Run `keygate ui` for a new one.",
						);
				}
				return res
					.writeHead(303, {
						location: "/",
						"set-cookie": cookie(sessions.create(), !local),
					})
					.end();
			}
			if (!session(req) && !(!local && tailscaleUser(req))) {
				return res
					.writeHead(401, { "content-type": "text/plain" })
					.end("Not logged in. Run `keygate ui` and open the printed link.");
			}
			if (url.pathname.startsWith("/api/")) return await api(req, res, url);
			const file = STATIC[url.pathname];
			if (!file || req.method !== "GET") return res.writeHead(404).end();
			res.writeHead(200, {
				"content-type": TYPES[extname(file)],
				"cache-control": "no-store",
			});
			return res.end(readFileSync(join(dir, file)));
		} catch (err) {
			const known =
				err instanceof InputError ||
				err instanceof PathError ||
				err instanceof LimitError;
			const message = err instanceof Error ? err.message : String(err);
			if (!known) log("error", `ui: ${message}`);
			return json(res, known ? 400 : 500, { error: message });
		}
	});
	await new Promise<void>((r) => server.listen(o.port, "127.0.0.1", r));
	port = (server.address() as AddressInfo).port;
	log(
		"info",
		`keygate ui on http://127.0.0.1:${port}/ (login link: keygate ui)`,
	);
	return { server, port };
}
