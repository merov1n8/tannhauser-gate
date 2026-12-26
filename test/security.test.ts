import { mkdirSync, readFileSync, symlinkSync } from "node:fs";
import { basename, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PathError, resolveAllowed } from "../src/paths.ts";
import { setSecret } from "../src/secrets.ts";
import {
	fakeAdapter,
	type Harness,
	harness,
	sleep,
	testConfig,
	textOf,
	tmp,
} from "./helpers.ts";

let h: Harness | undefined;
afterEach(async () => {
	await h?.close();
	h = undefined;
	vi.restoreAllMocks();
});

const post = (url: string, headers: Record<string, string>) =>
	fetch(url, {
		method: "POST",
		headers: {
			"content-type": "application/json",
			accept: "application/json, text/event-stream",
			...headers,
		},
		body: JSON.stringify({
			jsonrpc: "2.0",
			id: 1,
			method: "server/discover",
			params: {},
		}),
	});

describe("HTTP guards", () => {
	it("rejects missing or wrong bearer tokens", async () => {
		h = await harness(testConfig(), [
			fakeAdapter(async () => ({ content: [] })),
		]);
		expect((await post(h.url, {})).status).toBe(401);
		expect((await post(h.url, { authorization: "Bearer wrong" })).status).toBe(
			401,
		);
	});

	it("rejects any request carrying an Origin header, even with a valid token", async () => {
		h = await harness(testConfig(), [
			fakeAdapter(async () => ({ content: [] })),
		]);
		const r = await post(h.url, {
			authorization: `Bearer ${h.token}`,
			origin: `http://127.0.0.1:${h.daemon.port}`,
		});
		expect(r.status).toBe(403);
	});

	it("rejects a foreign Host header (DNS rebinding)", async () => {
		h = await harness(testConfig(), [
			fakeAdapter(async () => ({ content: [] })),
		]);
		const { request } = await import("node:http");
		const status = await new Promise<number>((resolve) => {
			const req = request(
				{
					host: "127.0.0.1",
					port: h?.daemon.port,
					path: "/mcp",
					method: "POST",
					headers: {
						host: "evil.example:80",
						authorization: `Bearer ${h?.token}`,
					},
				},
				(res) => resolve(res.statusCode ?? 0),
			);
			req.end("{}");
		});
		expect(status).toBe(403);
	});
});

describe("secrets never leave the daemon", () => {
	it("redacts secret values from results, errors, stored jobs and logs", async () => {
		const cfg = testConfig();
		const SECRET = "zz-super-secret-value-1234";
		mkdirSync(cfg.stateDir, { recursive: true });
		setSecret(cfg.stateDir, "fake", SECRET);
		const lines: string[] = [];
		vi.spyOn(process.stderr, "write").mockImplementation((s) => {
			lines.push(String(s));
			return true;
		});
		const adapter = fakeAdapter(async (args, ctx) => {
			const key = ctx.secret("fake") as string;
			if (args.text === "throw")
				throw new Error(
					`upstream rejected key ${key} (sk-abcdefghijklmnopqrstuvwx)`,
				);
			if (args.ms) await sleep(args.ms as number);
			return {
				content: [
					{ type: "text", text: `echo ${key} Bearer abcdefgh12345678` },
				],
			};
		});
		h = await harness(cfg, [adapter]);

		const direct = await h.client.callTool({ name: "fake_run", arguments: {} });
		const failed = await h.client.callTool({
			name: "fake_run",
			arguments: { text: "throw" },
		});
		const pending = JSON.parse(
			textOf(
				await h.client.callTool({ name: "fake_run", arguments: { ms: 600 } }),
			),
		);
		const polled = await h.client.callTool({
			name: "job_status",
			arguments: { job_id: pending.job_id, wait_seconds: 5 },
		});

		const everything = [
			JSON.stringify([direct, failed, polled]),
			JSON.stringify(h.daemon.engine.list()),
			readFileSync(join(cfg.stateDir, "keygate.db")).toString("latin1"),
			lines.join(""),
		].join("\n");
		expect(failed.isError).toBe(true);
		expect(everything).not.toContain(SECRET);
		expect(everything).not.toContain("sk-abcdefghijklmnopqrstuvwx");
		expect(everything).not.toContain("abcdefgh12345678");
		expect(textOf(direct)).toContain("[REDACTED]");
	});
});

describe("allowed roots", () => {
	it("accepts paths under a root, including not-yet-existing output dirs", () => {
		const root = tmp("root");
		expect(resolveAllowed(join(root, "a", "b"), [root])).toBe(
			join(root, "a", "b"),
		);
	});

	it("refuses paths outside the roots and symlink escapes", () => {
		const root = tmp("root");
		const outside = tmp("outside");
		symlinkSync(outside, join(root, "link"));
		expect(() => resolveAllowed(outside, [root])).toThrow(PathError);
		expect(() => resolveAllowed(join(root, "..", "x"), [root])).toThrow(
			PathError,
		);
		expect(() =>
			resolveAllowed(join(root, "link", "file.wav"), [root]),
		).toThrow(PathError);
	});

	it("refuses .. behind a missing directory, broken symlinks and relative paths", () => {
		const root = tmp("root");
		const outside = tmp("outside");
		expect(() =>
			resolveAllowed(`${root}/missing/../../${basename(outside)}/x`, [root]),
		).toThrow(PathError);
		symlinkSync(join(outside, "new"), join(root, "dangling"));
		expect(() => resolveAllowed(join(root, "dangling"), [root])).toThrow(
			PathError,
		);
		expect(() => resolveAllowed(join(root, "dangling", "x"), [root])).toThrow(
			PathError,
		);
		expect(() => resolveAllowed("out", [root])).toThrow(PathError);
		// Harmless .. inside the root still works, and comes back collapsed.
		expect(resolveAllowed(`${root}/a/../b`, [root])).toBe(join(root, "b"));
	});

	it("refuses a path on an unmounted external volume instead of creating it on the internal disk", () => {
		const volumeRoot = "/Volumes/keygate-test-not-mounted/NAS";
		expect(() => resolveAllowed(join(volumeRoot, "out"), [volumeRoot])).toThrow(
			/not mounted/,
		);
	});
});
