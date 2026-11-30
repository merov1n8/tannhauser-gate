import {
	type CallToolResult,
	McpServer,
	type ServerContext,
	type StandardSchemaWithJSON,
} from "@modelcontextprotocol/server";
import { z } from "zod";
import type { JobRow } from "./db.ts";
import { type Engine, InputError, isTerminal, LimitError } from "./engine.ts";
import { PathError } from "./paths.ts";

export type CallOutcome =
	| { done: true; job: JobRow; result: CallToolResult }
	| { done: false; job: JobRow };

const text = (t: string, isError = false): CallToolResult => ({
	content: [{ type: "text", text: t }],
	...(isError ? { isError: true } : {}),
});

/**
 * Starts the job and waits up to `promoteAfterMs`. Shared by the polling path
 * below and, later, the Tasks module: the one seam where a still-running call
 * is turned into either a job id (polling) or a task handle (Tasks extension).
 */
export async function startAndRace(
	engine: Engine,
	tool: string,
	args: Record<string, unknown>,
	promoteAfterMs: number,
): Promise<CallOutcome> {
	const started = engine.start(tool, args);
	const job = (await engine.wait(started.id, promoteAfterMs)) as JobRow;
	if (isTerminal(job.status)) {
		return { done: true, job, result: engine.result(job) as CallToolResult };
	}
	return { done: false, job };
}

export function pendingPayload(engine: Engine, job: JobRow): CallToolResult {
	const def = engine.tool(job.tool);
	return text(
		JSON.stringify({
			job_id: job.id,
			status: job.status,
			tool: job.tool,
			elapsed_s: Math.round((Date.now() - job.created_at) / 1000),
			...(engine.progress(job.id)
				? {
						progress: `${engine.progress(job.id)?.done}/${engine.progress(job.id)?.total}`,
					}
				: {}),
			poll_interval_s: Math.ceil((def?.pollIntervalMs ?? 5000) / 1000),
			next: "Call job_status with this job_id (wait_seconds up to 30) until the status is terminal.",
		}),
	);
}

function rejection(err: unknown): CallToolResult {
	if (
		err instanceof LimitError ||
		err instanceof PathError ||
		err instanceof InputError
	)
		return text(err.message, true);
	throw err;
}

/**
 * The single seam where the Tasks module attaches (step 3). Without it the
 * gateway serves the polling path only.
 */
export interface TasksModule {
	/** Registers tasks/* handlers and declares the extension capability. */
	attach(server: McpServer): void;
	/** Returns a task handle for a still-running job, or undefined when the client did not declare the extension. */
	create(ctx: ServerContext, job: JobRow): CallToolResult | undefined;
}

export interface ServerOptions {
	engine: Engine;
	promoteAfterMs: number;
	tasks?: TasksModule;
	/** Session-start map of the gateway (MCP server instructions). */
	instructions?: string;
	/** Skills over MCP, attached to every per-request server. */
	skills?: { attach(server: McpServer): void };
}

/** A fresh server per HTTP exchange (2026-07-28 HTTP is stateless). */
export function buildServer({
	engine,
	promoteAfterMs,
	tasks,
	instructions,
	skills,
}: ServerOptions): McpServer {
	const server = new McpServer(
		{ name: "keygate", version: "0.1.0" },
		instructions ? { instructions } : {},
	);
	tasks?.attach(server);
	skills?.attach(server);

	for (const def of engine.tools()) {
		server.registerTool(
			def.name,
			{
				description: def.description,
				inputSchema: def.inputSchema as StandardSchemaWithJSON<
					Record<string, unknown>
				>,
			},
			async (args: Record<string, unknown>, ctx: ServerContext) => {
				try {
					const outcome = await startAndRace(
						engine,
						def.name,
						args,
						def.promoteAfterMs ?? promoteAfterMs,
					);
					engine.audit(
						def.name,
						args,
						outcome.job.id,
						outcome.done ? outcome.job.status : "pending",
					);
					if (outcome.done) return outcome.result;
					return (
						tasks?.create(ctx, outcome.job) ??
						pendingPayload(engine, outcome.job)
					);
				} catch (err) {
					engine.audit(def.name, args, null, "rejected");
					return rejection(err);
				}
			},
		);
	}

	server.registerTool(
		"job_status",
		{
			description:
				"Get the status of a job. When the job has finished, returns the tool's result. With wait_seconds (max 30), holds the request until the job finishes or the wait elapses.",
			inputSchema: z.object({
				job_id: z.string(),
				wait_seconds: z.number().min(0).max(30).optional(),
			}),
		},
		async ({ job_id, wait_seconds }) => {
			const job = await engine.wait(job_id, (wait_seconds ?? 0) * 1000);
			engine.audit(
				"job_status",
				{ job_id },
				job_id,
				job ? job.status : "not_found",
			);
			if (!job) return text(`Job not found: ${job_id}`, true);
			if (isTerminal(job.status)) return engine.result(job) as CallToolResult;
			return pendingPayload(engine, job);
		},
	);

	server.registerTool(
		"job_cancel",
		{
			description: "Cancel a running job. Cancellation is cooperative.",
			inputSchema: z.object({ job_id: z.string() }),
		},
		async ({ job_id }) => {
			const job = engine.cancel(job_id);
			engine.audit(
				"job_cancel",
				{ job_id },
				job_id,
				job ? job.status : "not_found",
			);
			if (!job) return text(`Job not found: ${job_id}`, true);
			return text(JSON.stringify({ job_id, status: job.status }));
		},
	);

	return server;
}
