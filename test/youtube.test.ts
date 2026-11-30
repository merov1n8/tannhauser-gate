import { mkdirSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	type YouTubeConfig,
	youtubeAdapter,
} from "../src/providers/youtube.ts";
import { setSecret } from "../src/secrets.ts";
import { type Harness, harness, testConfig, textOf, tmp } from "./helpers.ts";

let h: Harness | undefined;
let server: Server | undefined;
afterEach(async () => {
	await h?.close();
	h = undefined;
	await new Promise<void>((r) => (server ? server.close(() => r()) : r()));
	server = undefined;
});

const REFRESH = "1//refresh-token-value-0123456789";

/** A local stand-in for the Google token, upload and thumbnail endpoints. */
async function fakeGoogle(opts: { alreadyReceived?: number } = {}) {
	const seen: {
		method: string;
		url: string;
		headers: Record<string, unknown>;
		body: Buffer;
	}[] = [];
	const s = createServer(async (req, res) => {
		const chunks: Buffer[] = [];
		for await (const c of req) chunks.push(c as Buffer);
		const body = Buffer.concat(chunks);
		seen.push({
			method: req.method ?? "",
			url: req.url ?? "",
			headers: req.headers,
			body,
		});
		const base = `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
		if (req.url === "/token")
			return res
				.writeHead(200, { "content-type": "application/json" })
				.end(JSON.stringify({ access_token: "ya29.access" }));
		if (req.url?.startsWith("/upload?uploadType=resumable"))
			return res.writeHead(200, { location: `${base}/session/1` }).end();
		if (req.url === "/session/1") {
			if (req.headers["content-range"]?.toString().startsWith("bytes */")) {
				return opts.alreadyReceived
					? res
							.writeHead(308, { range: `bytes=0-${opts.alreadyReceived - 1}` })
							.end()
					: res.writeHead(308).end();
			}
			return res.writeHead(200, { "content-type": "application/json" }).end(
				JSON.stringify({
					id: "vid123",
					status: { privacyStatus: "private" },
				}),
			);
		}
		if (req.url?.startsWith("/thumb")) return res.writeHead(200).end("{}");
		res.writeHead(404).end();
	});
	server = s;
	await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
	const base = `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
	return { base, seen };
}

async function setup(
	over: Partial<YouTubeConfig> = {},
	opts: { alreadyReceived?: number } = {},
) {
	const g = await fakeGoogle(opts);
	const cfg = testConfig(undefined, { promoteAfterMs: 5000 });
	mkdirSync(cfg.stateDir, { recursive: true });
	setSecret(
		cfg.stateDir,
		"youtube_client_id",
		"client.apps.googleusercontent.com",
	);
	setSecret(
		cfg.stateDir,
		"youtube_client_secret",
		"GOCSPX-client-secret-value",
	);
	setSecret(cfg.stateDir, "youtube_refresh_token", REFRESH);
	const root = tmp("yt-root");
	writeFileSync(join(root, "v.mp4"), "0123456789");
	writeFileSync(join(root, "t.png"), "PNG");
	const yt: YouTubeConfig = {
		enabled: true,
		allowPublic: false,
		authUrl: `${g.base}/auth`,
		tokenUrl: `${g.base}/token`,
		uploadUrl: `${g.base}/upload`,
		thumbnailUrl: `${g.base}/thumb`,
		...over,
	};
	h = await harness(cfg, [youtubeAdapter(yt, () => [root])]);
	return { ...g, root, client: h.client };
}

const base = (root: string) => ({
	video_path: join(root, "v.mp4"),
	title: "Test",
	made_for_kids: false,
	contains_synthetic_media: true,
});

describe("youtube adapter", () => {
	it("uploads privately by default, with explicit status fields and a thumbnail", async () => {
		const g = await setup();
		const r = await g.client.callTool({
			name: "youtube_upload",
			arguments: { ...base(g.root), thumbnail_path: join(g.root, "t.png") },
		});
		const out = JSON.parse(textOf(r));
		expect(out.video_id).toBe("vid123");
		expect(out.thumbnail).toBe("set");
		const init = g.seen.find((s) => s.url.startsWith("/upload?"));
		const meta = JSON.parse(init?.body.toString() ?? "{}");
		expect(meta.status).toEqual({
			privacyStatus: "private",
			selfDeclaredMadeForKids: false,
			containsSyntheticMedia: true,
		});
		expect(init?.headers.authorization).toBe("Bearer ya29.access");
		const put = g.seen.find((s) => s.url === "/session/1" && s.body.length > 0);
		expect(put?.body.toString()).toBe("0123456789");
		expect(JSON.stringify(out)).not.toContain(REFRESH);
	});

	it("refuses public and scheduled uploads unless allowPublic is set", async () => {
		const g = await setup();
		const pub = await g.client.callTool({
			name: "youtube_upload",
			arguments: { ...base(g.root), privacy: "public" },
		});
		expect(textOf(pub)).toMatch(/disabled/);
		const sched = await g.client.callTool({
			name: "youtube_upload",
			arguments: { ...base(g.root), publish_at: "2026-12-24T10:00:00Z" },
		});
		expect(textOf(sched)).toMatch(/disabled/);
		expect(g.seen.filter((s) => s.url.startsWith("/upload"))).toHaveLength(0);
	});

	it("allows public when configured", async () => {
		const g = await setup({ allowPublic: true });
		const r = await g.client.callTool({
			name: "youtube_upload",
			arguments: { ...base(g.root), privacy: "public" },
		});
		expect(JSON.parse(textOf(r)).video_id).toBe("vid123");
		const meta = JSON.parse(
			g.seen.find((s) => s.url.startsWith("/upload?"))?.body.toString() ?? "{}",
		);
		expect(meta.status.privacyStatus).toBe("public");
	});

	it("continues a partly sent upload from the confirmed offset", async () => {
		const g = await setup({}, { alreadyReceived: 4 });
		await g.client.callTool({
			name: "youtube_upload",
			arguments: base(g.root),
		});
		const put = g.seen.find((s) => s.url === "/session/1" && s.body.length > 0);
		expect(put?.headers["content-range"]).toBe("bytes 4-9/10");
		expect(put?.body.toString()).toBe("456789");
	});
});
