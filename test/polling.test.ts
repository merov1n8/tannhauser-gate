import { afterEach, describe, expect, it } from "vitest";
import {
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

const slow = fakeAdapter(async (args, ctx) => {
	await sleep((args.ms as number) ?? 0, ctx.signal);
	return { content: [{ type: "text", text: `done:${args.text ?? ""}` }] };
});

describe("promotion threshold and polling path", () => {
	it("returns the result directly when the call finishes under the threshold", async () => {
		h = await harness(testConfig(), [slow]);
		const r = await h.client.callTool({
			name: "fake_run",
			arguments: { ms: 10, text: "a" },
		});
		expect(textOf(r)).toBe("done:a");
	});

	it("returns a job id after the threshold, and job_status delivers the same result", async () => {
		h = await harness(testConfig(), [slow]);
		const t0 = Date.now();
		const pending = await h.client.callTool({
			name: "fake_run",
			arguments: { ms: 1200, text: "b" },
		});
		expect(Date.now() - t0).toBeLessThan(1000);
		const info = JSON.parse(textOf(pending));
		expect(info.status).toBe("working");

		const still = await h.client.callTool({
			name: "job_status",
			arguments: { job_id: info.job_id },
		});
		expect(JSON.parse(textOf(still)).status).toBe("working");

		const final = await h.client.callTool({
			name: "job_status",
			arguments: { job_id: info.job_id, wait_seconds: 5 },
		});
		const direct = await h.client.callTool({
			name: "fake_run",
			arguments: { ms: 10, text: "b" },
		});
		expect(final.content).toEqual(direct.content);
		expect(final.isError).toBe(direct.isError);
	});

	it("wait_seconds returns early when the job finishes", async () => {
		h = await harness(testConfig(), [slow]);
		const info = JSON.parse(
			textOf(
				await h.client.callTool({ name: "fake_run", arguments: { ms: 800 } }),
			),
		);
		const t0 = Date.now();
		await h.client.callTool({
			name: "job_status",
			arguments: { job_id: info.job_id, wait_seconds: 30 },
		});
		expect(Date.now() - t0).toBeLessThan(3000);
	});

	it("job_cancel aborts the job", async () => {
		h = await harness(testConfig(), [slow]);
		const info = JSON.parse(
			textOf(
				await h.client.callTool({
					name: "fake_run",
					arguments: { ms: 60_000 },
				}),
			),
		);
		const c = await h.client.callTool({
			name: "job_cancel",
			arguments: { job_id: info.job_id },
		});
		expect(JSON.parse(textOf(c)).status).toBe("cancelled");
		const s = await h.client.callTool({
			name: "job_status",
			arguments: { job_id: info.job_id },
		});
		expect(s.isError).toBe(true);
		expect(textOf(s)).toMatch(/cancelled/);
	});

	it("unknown job ids are not found", async () => {
		h = await harness(testConfig(), [slow]);
		const s = await h.client.callTool({
			name: "job_status",
			arguments: { job_id: "nope" },
		});
		expect(s.isError).toBe(true);
	});
});
