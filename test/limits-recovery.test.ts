import { afterEach, describe, expect, it } from "vitest";
import { startDaemon } from "../src/daemon.ts";
import {
	connect,
	fakeAdapter,
	type Harness,
	harness,
	sleep,
	testConfig,
	textOf,
} from "./helpers.ts";

let h: Harness | undefined;
afterEach(async () => {
	await h?.close();
	h = undefined;
});

describe("limits stop a call before the provider is contacted", () => {
	it("hourly cap counts only metered (paid) tools", async () => {
		const base = fakeAdapter(async () => ({
			content: [{ type: "text", text: "ok" }],
		}));
		const free = base.tools()[0];
		const adapter = {
			...base,
			tools: () => [
				{ ...free, name: "fake_paid", metered: true },
				{ ...free, name: "fake_free" },
			],
		};
		h = await harness(testConfig(undefined, { maxJobsPerHour: 2 }), [adapter]);
		for (let i = 0; i < 3; i++) {
			const r = await h.client.callTool({ name: "fake_free", arguments: {} });
			expect(r.isError).toBeFalsy(); // free/local calls never count
		}
		await h.client.callTool({ name: "fake_paid", arguments: {} });
		await h.client.callTool({ name: "fake_paid", arguments: {} });
		const third = await h.client.callTool({ name: "fake_paid", arguments: {} });
		expect(third.isError).toBe(true);
		expect(textOf(third)).toMatch(/Hourly limit for paid calls/);
		const after = await h.client.callTool({ name: "fake_free", arguments: {} });
		expect(after.isError).toBeFalsy(); // free stays usable at the cap
	});

	it("global and per-adapter concurrency", async () => {
		const adapter = fakeAdapter(
			async (_a, ctx) => {
				await sleep(5000, ctx.signal).catch(() => {});
				return { content: [] };
			},
			{ maxConcurrent: 1 },
		);
		h = await harness(testConfig(), [adapter]);
		await h.client.callTool({ name: "fake_run", arguments: {} });
		const second = await h.client.callTool({ name: "fake_run", arguments: {} });
		expect(second.isError).toBe(true);
		expect(textOf(second)).toMatch(/Concurrency limit reached for fake/);
		expect(adapter.calls).toBe(1);
	});
});

describe("daemon restart mid-job", () => {
	it("resumes a resumable job and delivers the result", async () => {
		const cfg = testConfig();
		const first = fakeAdapter(async (_a, ctx) => {
			ctx.setProviderRef({ remote: "job-42" });
			await sleep(60_000, ctx.signal);
			return { content: [] };
		});
		h = await harness(cfg, [first]);
		const info = JSON.parse(
			textOf(await h.client.callTool({ name: "fake_run", arguments: {} })),
		);
		const token = h.token;
		await h.close(); // simulated crash: the in-flight call is abandoned, the row stays 'working'
		h = undefined;

		const second = fakeAdapter(async () => ({ content: [] }), {
			async resume(_tool, ref) {
				return {
					content: [
						{
							type: "text",
							text: `resumed ${(ref as { remote: string }).remote}`,
						},
					],
				};
			},
		});
		const daemon = await startDaemon(cfg, [second]);
		const client = await connect(`http://127.0.0.1:${daemon.port}/mcp`, token);
		const r = await client.callTool({
			name: "job_status",
			arguments: { job_id: info.job_id, wait_seconds: 5 },
		});
		expect(textOf(r)).toBe("resumed job-42");
		await client.close();
		await daemon.close();
	});

	it("marks a non-resumable job failed: interrupted and keeps the provider ref", async () => {
		const cfg = testConfig();
		h = await harness(cfg, [
			fakeAdapter(async (_a, ctx) => {
				ctx.setProviderRef({ remote: "job-7" });
				await sleep(60_000, ctx.signal);
				return { content: [] };
			}),
		]);
		const info = JSON.parse(
			textOf(await h.client.callTool({ name: "fake_run", arguments: {} })),
		);
		await h.close();
		h = undefined;

		const daemon = await startDaemon(cfg, [
			fakeAdapter(async () => ({ content: [] })),
		]);
		const job = daemon.engine.get(info.job_id);
		expect(job?.status).toBe("failed");
		expect(job?.status_message).toBe("interrupted");
		expect(JSON.parse(job?.provider_ref ?? "null")).toEqual({
			remote: "job-7",
		});
		await daemon.close();
	});
});
