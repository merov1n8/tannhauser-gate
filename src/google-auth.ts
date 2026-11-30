/**
 * Google credentials, resolved inside the daemon at call time:
 * - service account (JWT bearer flow, signed here with node:crypto) for GA4 and Search Console;
 * - OAuth installed-app refresh tokens for AdMob, Google Ads and YouTube.
 */
import { createHash, createSign, randomBytes } from "node:crypto";
import { createServer } from "node:http";

export const TOKEN_URL = "https://oauth2.googleapis.com/token";
export const AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";

interface ServiceAccount {
	client_email: string;
	private_key: string;
	token_uri?: string;
}

const b64url = (v: string | Buffer) => Buffer.from(v).toString("base64url");

/** Short-lived access tokens, cached per credential and scope set. */
const cache = new Map<string, { token: string; exp: number }>();

export async function serviceAccountToken(
	json: string,
	scopes: string[],
	signal?: AbortSignal,
	tokenUrl?: string,
): Promise<string> {
	let sa: ServiceAccount;
	try {
		sa = JSON.parse(json) as ServiceAccount;
	} catch {
		throw new Error(
			"google_service_account is not valid JSON (paste the whole key file).",
		);
	}
	if (!sa.client_email || !sa.private_key)
		throw new Error(
			"google_service_account lacks client_email or private_key.",
		);
	const key = `sa:${sa.client_email}:${scopes.join(" ")}`;
	const hit = cache.get(key);
	if (hit && hit.exp > Date.now() + 60_000) return hit.token;
	const aud = tokenUrl ?? sa.token_uri ?? TOKEN_URL;
	const now = Math.floor(Date.now() / 1000);
	const unsigned = `${b64url(JSON.stringify({ alg: "RS256", typ: "JWT" }))}.${b64url(
		JSON.stringify({
			iss: sa.client_email,
			scope: scopes.join(" "),
			aud,
			iat: now,
			exp: now + 3600,
		}),
	)}`;
	const signature = createSign("RSA-SHA256")
		.update(unsigned)
		.sign(sa.private_key)
		.toString("base64url");
	const res = await fetch(aud, {
		method: "POST",
		headers: { "content-type": "application/x-www-form-urlencoded" },
		body: new URLSearchParams({
			grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
			assertion: `${unsigned}.${signature}`,
		}),
		signal,
	});
	const body = (await res.json()) as {
		access_token?: string;
		expires_in?: number;
		error?: string;
		error_description?: string;
	};
	if (!body.access_token) {
		throw new Error(
			`Service account token failed: ${body.error ?? res.status} ${body.error_description ?? ""}`.trim(),
		);
	}
	cache.set(key, {
		token: body.access_token,
		exp: Date.now() + (body.expires_in ?? 3600) * 1000,
	});
	return body.access_token;
}

export async function refreshAccessToken(
	clientId: string,
	clientSecret: string,
	refreshToken: string,
	signal?: AbortSignal,
	tokenUrl = TOKEN_URL,
): Promise<string> {
	const key = `rt:${createHash("sha256").update(refreshToken).digest("hex")}`;
	const hit = cache.get(key);
	if (hit && hit.exp > Date.now() + 60_000) return hit.token;
	const res = await fetch(tokenUrl, {
		method: "POST",
		headers: { "content-type": "application/x-www-form-urlencoded" },
		body: new URLSearchParams({
			grant_type: "refresh_token",
			refresh_token: refreshToken,
			client_id: clientId,
			client_secret: clientSecret,
		}),
		signal,
	});
	const body = (await res.json()) as {
		access_token?: string;
		expires_in?: number;
		error?: string;
		error_description?: string;
	};
	if (!body.access_token) {
		throw new Error(
			`Google token refresh failed: ${body.error ?? res.status} ${body.error_description ?? ""}`.trim(),
		);
	}
	cache.set(key, {
		token: body.access_token,
		exp: Date.now() + (body.expires_in ?? 3600) * 1000,
	});
	return body.access_token;
}

/**
 * One-time OAuth (installed-app loopback flow with PKCE). Prints a URL to open
 * in a browser on this machine (or through an SSH port forward), receives the
 * code on 127.0.0.1, and returns the refresh token.
 */
export async function authorize(
	opts: {
		clientId: string;
		clientSecret: string;
		scopes: string[];
		authUrl?: string;
		tokenUrl?: string;
	},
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
				const r = await fetch(opts.tokenUrl ?? TOKEN_URL, {
					method: "POST",
					headers: { "content-type": "application/x-www-form-urlencoded" },
					body: new URLSearchParams({
						grant_type: "authorization_code",
						code,
						client_id: opts.clientId,
						client_secret: opts.clientSecret,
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
					.end("keygate is authorized. You can close this tab.");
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
			const url = new URL(opts.authUrl ?? AUTH_URL);
			url.search = new URLSearchParams({
				client_id: opts.clientId,
				redirect_uri: `http://127.0.0.1:${port}`,
				response_type: "code",
				scope: opts.scopes.join(" "),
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
