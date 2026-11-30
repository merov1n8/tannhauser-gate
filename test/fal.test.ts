import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { startDaemon } from "../src/daemon.ts";
import { falAdapter } from "../src/providers/fal.ts";
import { setSecret } from "../src/secrets.ts";
import {
	connect,
	type Harness,
	harness,
	sleep,
	testConfig,
	textOf,
	tmp,
} from "./helpers.ts";

const KEY =
	"11111111-2222-3333-4444-555555555555:abcdefabcdefabcdefabcdefabcdef00";
let h: Harness | undefined;
let server: Server | undefined;
afterEach(async () => {
	await h?.close();
	h = undefined;
	await new Promise<void>((r) => (server ? server.close(() => r()) : r()));
	server = undefined;
});

/** A local stand-in for queue.fal.run, rest.fal.ai and the fal CDN. */
async function fakeFal(
	opts: { pollsBeforeDone?: number; fail?: boolean } = {},
) {
	const seen: { method: string; url: string; auth?: string; body?: string }[] =
		[];
	let polls = 0;
	const s = createServer(async (req, res) => {
		let body = "";
		for await (const c of req) body += c;
		seen.push({
			method: req.method ?? "",
			url: req.url ?? "",
			auth: req.headers.authorization,
			body,
		});
		const base = `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
		const json = (o: unknown) =>
			res
				.writeHead(200, { "content-type": "application/json" })
				.end(JSON.stringify(o));
		if (req.url?.startsWith("/storage/upload/initiate"))
			return json({
				upload_url: `${base}/put/in.png`,
				file_url: "https://cdn.example/in.png",
			});
		if (req.url?.startsWith("/put/")) return res.writeHead(200).end();
		if (req.method === "POST" && req.url === "/fal-ai/flux/dev")
			return json({
				request_id: "req-1",
				status_url: `${base}/fal-ai/flux/requests/req-1/status`,
				response_url: `${base}/fal-ai/flux/requests/req-1`,
				cancel_url: `${base}/fal-ai/flux/requests/req-1/cancel`,
			});
		if (req.url?.startsWith("/fal-ai/flux/requests/req-1/status")) {
			polls++;
			if (polls <= (opts.pollsBeforeDone ?? 1))
				return json({ status: "IN_PROGRESS" });
			return json(
				opts.fail
					? {
							status: "COMPLETED",
							error: "NSFW content detected",
							error_type: "content_policy_violation",
						}
					: { status: "COMPLETED" },
			);
		}
		if (req.url === "/fal-ai/flux/requests/req-1/cancel")
			return json({ status: "CANCELLATION_REQUESTED" });
		if (req.url === "/fal-ai/flux/requests/req-1")
			return json({
				images: [
					{
						url: `https://127.0.0.1.invalid/x.png`,
						content_type: "image/png",
						width: 8,
						height: 8,
					},
				],
				seed: 42,
			});
		res.writeHead(404).end();
	});
	server = s;
	await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
	const base = `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
	return { base, seen };
}

/** The adapter only downloads https URLs; tests point that one host at the fake server. */
function patchDownloads(base: string) {
	const real = globalThis.fetch;
	globalThis.fetch = ((url: string | URL | Request, init?: RequestInit) =>
		String(url).startsWith("https://127.0.0.1.invalid/")
			? real(
					String(url).replace("https://127.0.0.1.invalid", `${base}/put`),
					init,
				).then(
					() =>
						new Response("PNGDATA", {
							status: 200,
							headers: { "content-type": "image/png" },
						}),
				)
			: real(url, init)) as typeof fetch;
	return () => {
		globalThis.fetch = real;
	};
}

async function setup(opts: { pollsBeforeDone?: number; fail?: boolean } = {}) {
	const fal = await fakeFal(opts);
	const cfg = testConfig(undefined, { promoteAfterMs: 200 });
	mkdirSync(cfg.stateDir, { recursive: true });
	setSecret(cfg.stateDir, "fal", KEY);
	const root = tmp("fal-root");
	const adapter = () =>
		falAdapter(
			{
				enabled: true,
				queueUrl: fal.base,
				restUrl: fal.base,
				schemaUrl: `${fal.base}/schema`,
			},
			() => [root],
		);
	h = await harness(cfg, [adapter()]);
	return { ...fal, root, cfg, adapter, client: h.client };
}

const result = async (client: Harness["client"], r: unknown) => {
	const t = textOf(r);
	if (!t.includes('"job_id"')) return r;
	return client.callTool({
		name: "job_status",
		arguments: { job_id: JSON.parse(t).job_id, wait_seconds: 20 },
	});
};

describe("fal adapter", () => {
	it("uploads inputs, polls, downloads outputs and returns local paths", async () => {
		const t = await setup();
		const restore = patchDownloads(t.base);
		try {
			writeFileSync(join(t.root, "in.png"), "IN");
			const r = await result(
				t.client,
				await t.client.callTool({
					name: "fal_run",
					arguments: {
						model: "fal-ai/flux/dev",
						input: { prompt: "a cat" },
						input_files: { image_url: join(t.root, "in.png") },
						output_dir: join(t.root, "out"),
						file_prefix: "cat",
					},
				}),
			);
			const out = JSON.parse(textOf(r));
			expect(out.result.images[0].path).toBe(join(t.root, "out", "cat-1.png"));
			expect(out.result.images[0].url).toBeUndefined();
			expect(readFileSync(join(t.root, "out", "cat-1.png"), "utf8")).toBe(
				"PNGDATA",
			);
			const submit = t.seen.find(
				(s) => s.method === "POST" && s.url === "/fal-ai/flux/dev",
			);
			expect(submit?.auth).toBe(`Key ${KEY}`);
			expect(JSON.parse(submit?.body ?? "{}")).toEqual({
				prompt: "a cat",
				image_url: "https://cdn.example/in.png",
			});
			expect(JSON.stringify(out)).not.toContain(KEY);
		} finally {
			restore();
		}
	});

	it("reports a COMPLETED-with-error result as a failure", async () => {
		const t = await setup({ fail: true });
		const r = await result(
			t.client,
			await t.client.callTool({
				name: "fal_run",
				arguments: {
					model: "fal-ai/flux/dev",
					input: { prompt: "x" },
					output_dir: t.root,
				},
			}),
		);
		expect((r as { isError?: boolean }).isError).toBe(true);
		expect(textOf(r)).toMatch(/content_policy_violation/);
	});

	it("cancels at fal when the job is cancelled", async () => {
		const t = await setup({ pollsBeforeDone: 1000 });
		const first = await t.client.callTool({
			name: "fal_run",
			arguments: {
				model: "fal-ai/flux/dev",
				input: { prompt: "x" },
				output_dir: t.root,
			},
		});
		const { job_id } = JSON.parse(textOf(first));
		await t.client.callTool({ name: "job_cancel", arguments: { job_id } });
		await sleep(300);
		expect(
			t.seen.some((s) => s.method === "PUT" && s.url.endsWith("/req-1/cancel")),
		).toBe(true);
	});

	it("resumes polling after a gateway restart instead of losing the paid job", async () => {
		const t = await setup({ pollsBeforeDone: 3 });
		const restore = patchDownloads(t.base);
		try {
			const first = await t.client.callTool({
				name: "fal_run",
				arguments: {
					model: "fal-ai/flux/dev",
					input: { prompt: "x" },
					output_dir: t.root,
				},
			});
			const { job_id } = JSON.parse(textOf(first));
			const token = h?.token as string;
			await h?.close(); // simulated restart: the row stays 'working' with the fal request id
			h = undefined;
			const daemon = await startDaemon(t.cfg, [t.adapter()]);
			const client = await connect(
				`http://127.0.0.1:${daemon.port}/mcp`,
				token,
			);
			const r = await client.callTool({
				name: "job_status",
				arguments: { job_id, wait_seconds: 20 },
			});
			expect(JSON.parse(textOf(r)).request_id).toBe("req-1");
			expect(
				t.seen.filter(
					(s) => s.method === "POST" && s.url === "/fal-ai/flux/dev",
				),
			).toHaveLength(1); // not re-submitted
			expect(t.seen.some((s) => s.url.endsWith("/cancel"))).toBe(false); // shutdown is not a cancel
			await client.close();
			await daemon.close();
		} finally {
			restore();
		}
	}, 30_000);
});
