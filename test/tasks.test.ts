import { afterEach, describe, expect, it } from "vitest";
import { startDaemon } from "../src/daemon.ts";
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

const TASKS = "io.modelcontextprotocol/tasks";

/** Raw 2026-07-28 JSON-RPC over HTTP, so nothing in a client SDK hides what the server sent. */
async function rpc(
	method: string,
	params: Record<string, unknown>,
	opts: { tasks: boolean; name?: string },
) {
	if (!h) throw new Error("no harness");
	const res = await fetch(h.url, {
		method: "POST",
		headers: {
			"content-type": "application/json",
			accept: "application/json, text/event-stream",
			authorization: `Bearer ${h.token}`,
			"mcp-protocol-version": "2026-07-28",
			"mcp-method": method,
			...(opts.name ? { "mcp-name": opts.name } : {}),
		},
		body: JSON.stringify({
			jsonrpc: "2.0",
			id: 1,
			method,
			params: {
				...params,
				_meta: {
					"io.modelcontextprotocol/protocolVersion": "2026-07-28",
					"io.modelcontextprotocol/clientInfo": { name: "raw", version: "0" },
					"io.modelcontextprotocol/clientCapabilities": opts.tasks
						? { extensions: { [TASKS]: {} } }
						: {},
				},
			},
		}),
	});
	const body = await res.text();
	const json = body.startsWith("{")
		? JSON.parse(body)
		: JSON.parse(
				body
					.split("\n")
					.filter((l) => l.startsWith("data:"))
					.pop()
					?.slice(5) ?? "{}",
			);
	return { status: res.status, ...json } as {
		status: number;
		result?: Record<string, unknown>;
		error?: { code: number; message: string };
	};
}

const call = (args: Record<string, unknown>, tasks: boolean) =>
	rpc(
		"tools/call",
		{ name: "fake_run", arguments: args },
		{ tasks, name: "fake_run" },
	);
const taskReq = (method: string, taskId: string, extra = {}) =>
	rpc(method, { taskId, ...extra }, { tasks: true, name: taskId });

const slow = fakeAdapter(async (args, ctx) => {
	await sleep((args.ms as number) ?? 0, ctx.signal);
	return { content: [{ type: "text", text: `done:${args.text ?? ""}` }] };
});

describe("tasks extension", () => {
	it("advertises the extension in server/discover", async () => {
		h = await harness(testConfig(), [slow]);
		const r = await rpc("server/discover", {}, { tasks: true });
		expect(JSON.stringify(r.result)).toContain(TASKS);
	});

	it("fast calls return a normal result even when tasks are declared", async () => {
		h = await harness(testConfig(), [slow]);
		const r = await call({ ms: 10, text: "x" }, true);
		expect(r.result?.resultType).toBe("complete");
		expect(textOf(r.result)).toBe("done:x");
	});

	it("promotes a slow call to a task; tasks/get is reachable (#2598) and the result matches the polling path", async () => {
		h = await harness(testConfig(), [slow]);
		const created = await call({ ms: 900, text: "t" }, true);
		expect(created.error).toBeUndefined();
		expect(created.result?.resultType).toBe("task"); // #2637: survives the server encode path
		expect(created.result?.status).toBe("working");
		const taskId = created.result?.taskId as string;
		expect(typeof created.result?.ttlMs).toBe("number");

		const first = await taskReq("tasks/get", taskId);
		expect(first.error).toBeUndefined();
		expect(first.result?.status).toBe("working");

		await sleep(1200);
		const done = await taskReq("tasks/get", taskId);
		expect(done.result?.status).toBe("completed");

		const polled = await h.client.callTool({
			name: "job_status",
			arguments: { job_id: taskId },
		});
		expect(
			(done.result?.result as { content: unknown } | undefined)?.content,
		).toEqual(polled.content);
	});

	it("never returns a task to a client that did not declare the extension", async () => {
		h = await harness(testConfig(), [slow]);
		const r = await call({ ms: 900 }, false);
		expect(r.result?.resultType).toBe("complete");
		expect(JSON.parse(textOf(r.result)).status).toBe("working");
	});

	it("tasks/cancel and tasks/update are reachable and ack", async () => {
		h = await harness(testConfig(), [slow]);
		const created = await call({ ms: 60_000 }, true);
		const taskId = created.result?.taskId as string;
		const upd = await taskReq("tasks/update", taskId, { inputResponses: {} });
		expect(upd.error).toBeUndefined();
		const cancel = await taskReq("tasks/cancel", taskId);
		expect(cancel.error).toBeUndefined();
		const after = await taskReq("tasks/get", taskId);
		expect(after.result?.status).toBe("cancelled");
	});

	it("unknown task ids get -32602", async () => {
		h = await harness(testConfig(), [slow]);
		const r = await taskReq("tasks/get", "does-not-exist");
		expect(r.error?.code).toBe(-32602);
	});

	it("refuses tasks/* from a request that did not declare the extension (-32021)", async () => {
		h = await harness(testConfig(), [slow]);
		const created = await call({ ms: 900 }, true);
		const taskId = created.result?.taskId as string;
		const r = await rpc(
			"tasks/get",
			{ taskId },
			{ tasks: false, name: taskId },
		);
		expect(r.error?.code).toBe(-32021);
	});

	it("a job lost to a restart reads as failed, with a JSON-RPC error", async () => {
		const cfg = testConfig();
		h = await harness(cfg, [
			fakeAdapter(async (_a, ctx) => {
				await sleep(60_000, ctx.signal);
				return { content: [] };
			}),
		]);
		const taskId = (await call({}, true)).result?.taskId as string;
		const token = h.token;
		await h.daemon.close(); // the row stays 'working'
		await h.client.close();

		const daemon = await startDaemon(cfg, [slow]);
		h = {
			...h,
			daemon,
			token,
			url: `http://127.0.0.1:${daemon.port}/mcp`,
			close: () => daemon.close(),
		};
		const r = await taskReq("tasks/get", taskId);
		expect(r.result?.status).toBe("failed");
		expect((r.result?.error as { code: number } | undefined)?.code).toBe(
			-32603,
		);
	});

	it("a finished task past its TTL is not found", async () => {
		const shortTtl = fakeAdapter(
			async (_a, ctx) => {
				await sleep(500, ctx.signal);
				return { content: [{ type: "text", text: "x" }] };
			},
			{
				tools: () => [{ ...slow.tools()[0], ttlMs: 1000 }],
			},
		);
		h = await harness(testConfig(), [shortTtl]);
		const taskId = (await call({}, true)).result?.taskId as string;
		await sleep(400);
		expect((await taskReq("tasks/get", taskId)).result?.status).toBe(
			"completed",
		);
		await sleep(1000);
		expect((await taskReq("tasks/get", taskId)).error?.code).toBe(-32602);
	});
});
