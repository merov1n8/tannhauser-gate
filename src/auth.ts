import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import { join } from "node:path";

const sha256 = (s: string) => createHash("sha256").update(s).digest();
const fileOf = (stateDir: string) => join(stateDir, "token.sha256");

/** CLI only: mints a new static token, stores its hash, returns it once. */
export function rotateToken(stateDir: string): string {
	const token = `kg_${randomBytes(32).toString("base64url")}`;
	writeFileSync(fileOf(stateDir), sha256(token).toString("hex"), {
		mode: 0o600,
	});
	return token;
}

export function loadTokenHash(stateDir: string): Buffer | undefined {
	const file = fileOf(stateDir);
	return existsSync(file)
		? Buffer.from(readFileSync(file, "utf8").trim(), "hex")
		: undefined;
}

/**
 * Returns an HTTP status to reject with, or undefined when the request may
 * proceed. Order: Host (DNS rebinding), Origin (browsers), bearer token.
 */
export function checkRequest(
	req: IncomingMessage,
	port: number,
	tokenHash: Buffer | undefined,
): 401 | 403 | undefined {
	const host = req.headers.host;
	if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) return 403;
	if (req.headers.origin !== undefined) return 403;
	const m = /^Bearer (\S+)$/.exec(req.headers.authorization ?? "");
	if (!m || !tokenHash) return 401;
	const given = sha256(m[1]);
	return timingSafeEqual(given, tokenHash) ? undefined : 401;
}
