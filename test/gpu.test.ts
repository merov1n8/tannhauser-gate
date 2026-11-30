import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import type { Adapter } from "../src/providers/types.ts";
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

/** A GPU adapter that records when each call is actually running. */
function gpuAdapter(log: string[]): Adapter {
	return {
		id: "gpu-fake",
		kind: "native",
		usesGpu: true,
		tools: () => [
			{
				name: "gpu_run",
				description: "",
				inputSchema: z.object({ tag: z.string(), ms: z.number() }),
				pollIntervalMs: 50,
				ttlMs: 60_000,
			},
		],
		async call(_t, args, ctx) {
			log.push(`start ${args.tag}`);
			await sleep(args.ms as number, ctx.signal);
			log.push(`end ${args.tag}`);
			return { content: [{ type: "text", text: String(args.tag) }] };
		},
	};
}

const startJob = async (
	client: Harness["client"],
	name: string,
	args: Record<string, unknown>,
) =>
	JSON.parse(textOf(await client.callTool({ name, arguments: args })))
		.job_id as string;

describe("shared GPU lock", () => {
	it("runs GPU jobs one at a time, the next one waits instead of being refused", async () => {
		const log: string[] = [];
		h = await harness(testConfig(undefined, { promoteAfterMs: 50 }), [
			gpuAdapter(log),
		]);
		const a = await startJob(h.client, "gpu_run", { tag: "a", ms: 400 });
		const b = await startJob(h.client, "gpu_run", { tag: "b", ms: 50 });
		expect(h.daemon.engine.get(b)?.status_message).toBe("waiting for gpu");
		for (const id of [a, b])
			await h.client.callTool({
				name: "job_status",
				arguments: { job_id: id, wait_seconds: 5 },
			});
		expect(log).toEqual(["start a", "end a", "start b", "end b"]);
	});

	it("a waiting job can be cancelled and never runs", async () => {
		const log: string[] = [];
		h = await harness(testConfig(undefined, { promoteAfterMs: 50 }), [
			gpuAdapter(log),
		]);
		const a = await startJob(h.client, "gpu_run", { tag: "a", ms: 300 });
		const b = await startJob(h.client, "gpu_run", { tag: "b", ms: 10 });
		await h.client.callTool({ name: "job_cancel", arguments: { job_id: b } });
		await h.client.callTool({
			name: "job_status",
			arguments: { job_id: a, wait_seconds: 5 },
		});
		await sleep(100);
		expect(log).toEqual(["start a", "end a"]);
		expect(h.daemon.engine.get(b)?.status).toBe("cancelled");
	});

	it("non-GPU jobs do not wait for the lock", async () => {
		const log: string[] = [];
		const cpu = fakeAdapter(async () => {
			log.push("cpu");
			return { content: [{ type: "text", text: "cpu" }] };
		});
		h = await harness(testConfig(undefined, { promoteAfterMs: 50 }), [
			gpuAdapter(log),
			cpu,
		]);
		await startJob(h.client, "gpu_run", { tag: "a", ms: 400 });
		const r = await h.client.callTool({ name: "fake_run", arguments: {} });
		expect(textOf(r)).toBe("cpu");
		expect(log).toEqual(["start a", "cpu"]);
	});
});
