import { chmodSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { localAudioAdapter } from "../src/providers/local-audio.ts";
import { issueLogin } from "../src/ui/server.ts";
import { addVoice } from "../src/voices.ts";
import { type Harness, harness, testConfig, tmp } from "./helpers.ts";

let h: Harness | undefined;
afterEach(async () => {
	await h?.close();
	h = undefined;
});

/** Raw HTTP so Host and Origin can be set freely. */
function http(
	port: number,
	path: string,
	opts: {
		method?: string;
		headers?: Record<string, string>;
		body?: unknown;
	} = {},
) {
	return new Promise<{
		status: number;
		headers: Record<string, string | string[] | undefined>;
		body: string;
	}>((resolve, reject) => {
		const data =
			opts.body === undefined ? undefined : JSON.stringify(opts.body);
		const req = request(
			{
				host: "127.0.0.1",
				port,
				path,
				method: opts.method ?? "GET",
				headers: {
					host: `127.0.0.1:${port}`,
					...(data
						? {
								"content-type": "application/json",
								"content-length": Buffer.byteLength(data),
							}
						: {}),
					...opts.headers,
				},
			},
			(res) => {
				let body = "";
				res.on("data", (c) => (body += c));
				res.on("end", () =>
					resolve({ status: res.statusCode ?? 0, headers: res.headers, body }),
				);
			},
		);
		req.on("error", reject);
		req.end(data);
	});
}

async function setup() {
	const root = tmp("ui-root");
	const cfg = testConfig(undefined, {
		allowedRoots: [root],
		ui: { enabled: true, port: 0 },
	});
	const bin = tmp("ui-bin");
	const uv = join(bin, "uv");
	writeFileSync(
		uv,
		`#!/bin/sh\nexec "${process.execPath}" --disable-warning=ExperimentalWarning "${join(import.meta.dirname, "fixtures", "fake-engine.ts")}" "$@"\n`,
	);
	chmodSync(uv, 0o755);
	writeFileSync(join(root, "ref.wav"), "RIFF");
	addVoice(cfg.stateDir, {
		name: "me-en",
		lang: "en",
		text: "Hello.",
		source: join(root, "ref.wav"),
	});
	const audio = localAudioAdapter(
		{ enabled: true, uv, models: { qwen3: "q", higgs: "h", whisper: "w" } },
		cfg.stateDir,
		process.cwd(),
		() => [root],
	);
	h = await harness(cfg, [audio]);
	const port = h.daemon.uiPort as number;
	const origin = `http://127.0.0.1:${port}`;
	const login = await http(port, `/login?t=${issueLogin(cfg.stateDir)}`);
	const cookie = String(login.headers["set-cookie"]).split(";")[0];
	const authed = (
		path: string,
		opts: {
			method?: string;
			body?: unknown;
			headers?: Record<string, string>;
		} = {},
	) =>
		http(port, path, {
			...opts,
			headers: {
				cookie,
				...(opts.method && opts.method !== "GET" ? { origin } : {}),
				...opts.headers,
			},
		});
	return { root, port, origin, cookie, login, authed, stateDir: cfg.stateDir };
}

describe("web UI", () => {
	it("logs in once with the CLI link and sets a strict HttpOnly cookie", async () => {
		const t = await setup();
		expect(t.login.status).toBe(303);
		expect(String(t.login.headers["set-cookie"])).toMatch(
			/HttpOnly; SameSite=Strict/,
		);
		const reuse = await http(t.port, "/login?t=whatever");
		expect(reuse.status).toBe(401);
		expect((await http(t.port, "/api/status")).status).toBe(401); // no cookie
		expect((await t.authed("/")).body).toContain("<title>keygate</title>");
		expect((await t.authed("/")).headers["content-security-policy"]).toMatch(
			/default-src 'self'/,
		);
	});

	it("refuses foreign Host headers and cross-origin writes", async () => {
		const t = await setup();
		expect(
			(
				await http(t.port, "/api/status", {
					headers: { host: "evil.example", cookie: t.cookie },
				})
			).status,
		).toBe(403);
		const noOrigin = await http(t.port, "/api/projects/x", {
			method: "PUT",
			body: { ga4: "123456789" },
			headers: { cookie: t.cookie },
		});
		expect(noOrigin.status).toBe(403);
		const evil = await http(t.port, "/api/projects/x", {
			method: "PUT",
			body: { ga4: "123456789" },
			headers: { cookie: t.cookie, origin: "http://evil.example" },
		});
		expect(evil.status).toBe(403);
	});

	it("manages projects and voice defaults", async () => {
		const t = await setup();
		expect(
			(
				await t.authed("/api/projects/site", {
					method: "PUT",
					body: { ga4: "123456789" },
				})
			).status,
		).toBe(200);
		expect(JSON.parse((await t.authed("/api/projects")).body)).toEqual({
			site: { ga4: "123456789" },
		});
		expect(
			(
				await t.authed("/api/projects/bad", {
					method: "PUT",
					body: { ga4: "abc" },
				})
			).status,
		).toBe(400);
		await t.authed("/api/voices/me-en", {
			method: "PUT",
			body: { speed: 1.08 },
		});
		const voices = JSON.parse((await t.authed("/api/voices")).body);
		expect(voices[0]).toMatchObject({ name: "me-en", speed: 1.08 });
		expect(JSON.stringify(voices)).not.toContain(t.stateDir); // no reference paths
	});

	it("reads a text aloud through the engine and serves only audio under the allowed roots", async () => {
		const t = await setup();
		const { job_id } = JSON.parse(
			(
				await t.authed("/api/run", {
					method: "POST",
					body: {
						tool: "tts_read",
						args: { text: "One. Two. Three.", lang: "en", voice: "me-en" },
					},
				})
			).body,
		);
		const job = JSON.parse(
			(await t.authed(`/api/jobs/${job_id}?wait=10`)).body,
		);
		expect(job.status).toBe("completed");
		const path = JSON.parse(job.result.content[0].text).path as string;
		expect(path.startsWith(join(t.root, "keygate-ui"))).toBe(true);
		const audio = await t.authed(`/api/audio?path=${encodeURIComponent(path)}`);
		expect(audio.status).toBe(200);
		expect(audio.headers["content-type"]).toBe("audio/mpeg");
		expect(
			(await t.authed(`/api/audio?path=${encodeURIComponent("/etc/hosts")}`))
				.status,
		).toBe(400);
		const other = await t.authed("/api/run", {
			method: "POST",
			body: { tool: "openai_review", args: {} },
		});
		expect(other.status).toBe(400);
	});

	it("shows progress with the current text in memory only, and where a job stopped", async () => {
		const t = await setup();
		const text = Array.from(
			{ length: 40 },
			(_, i) => `SLOW sentence number ${i} is here.`,
		).join(" ");
		const { job_id } = JSON.parse(
			(
				await t.authed("/api/run", {
					method: "POST",
					body: { tool: "tts_read", args: { text, lang: "en" } },
				})
			).body,
		);
		let progress: { done: number; total: number; current?: string } | undefined;
		for (let i = 0; i < 50 && !progress?.current; i++) {
			progress = JSON.parse(
				(await t.authed(`/api/jobs/${job_id}`)).body,
			).progress;
			await new Promise((r) => setTimeout(r, 20));
		}
		expect(progress?.total).toBeGreaterThan(1);
		expect(progress?.current).toMatch(/sentence number/);
		await t.authed(`/api/jobs/${job_id}`, { method: "DELETE" });
		const after = JSON.parse(
			(await t.authed(`/api/jobs/${job_id}?wait=5`)).body,
		);
		expect(after.status).toBe("cancelled");
		expect(after.progress.current).toMatch(/sentence number/); // where it stopped, still visible
		expect(JSON.stringify(h?.daemon.engine.list())).not.toContain(
			"Sentence number",
		); // never stored
	});
});
