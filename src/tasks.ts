/**
 * io.modelcontextprotocol/tasks (2026-07-28) on top of the job engine.
 *
 * Attaches through the TasksModule seam in mcp.ts and nowhere else. The shape
 * loosely follows typescript-sdk PR #2782 (a TasksExtension over a four-method
 * TaskStore) so it can be swapped for `@modelcontextprotocol/server/ext/tasks`
 * once that ships: JobTaskStore would then implement the SDK's TaskStore and
 * this file's TasksExtension would go away. Wire shapes come from
 * @modelcontextprotocol/ext-tasks/core/v2.
 *
 * Not implemented: notifications/tasks (the SDK PR does not have it either),
 * principal binding (one static token, by spec).
 */
import {
	CancelTaskRequestV2Schema,
	GetTaskRequestV2Schema,
	TASKS_EXTENSION_ID_V2,
	UpdateTaskRequestV2Schema,
} from "@modelcontextprotocol/ext-tasks/core/v2";
import {
	type CallToolResult,
	CLIENT_CAPABILITIES_META_KEY,
	INVALID_PARAMS,
	type McpServer,
	MissingRequiredClientCapabilityError,
	ProtocolError,
	type ServerContext,
} from "@modelcontextprotocol/server";
import type { JobRow } from "./db.ts";
import { type Engine, isTerminal } from "./engine.ts";
import { log } from "./log.ts";
import type { TasksModule } from "./mcp.ts";

interface TaskBase {
	taskId: string;
	statusMessage?: string;
	createdAt: string;
	lastUpdatedAt: string;
	ttlMs: number | null;
	pollIntervalMs?: number;
}

export type DetailedTask = TaskBase &
	(
		| { status: "working" }
		| { status: "cancelled" }
		| { status: "completed"; result: CallToolResult }
		| { status: "failed"; error: { code: number; message: string } }
	);

/** Same four verbs as the SDK PR's TaskStore, over the server's own state. */
export interface TaskStore {
	/** The handle for a task whose work is already running (durable before return). */
	create(taskId: string): DetailedTask;
	/** Undefined when unknown or past its TTL. */
	get(taskId: string): DetailedTask | undefined;
	/** v1 tools never ask for input, so responses are accepted and ignored. */
	update(taskId: string, inputResponses: Record<string, unknown>): void;
	cancel(taskId: string): void;
}

const iso = (ms: number) => new Date(ms).toISOString();

/** Maps job rows to tasks. Tool errors stay `completed` with isError; only gateway-level loss is `failed`. */
export class JobTaskStore implements TaskStore {
	private readonly engine: Engine;
	constructor(engine: Engine) {
		this.engine = engine;
	}

	create(taskId: string): DetailedTask {
		const task = this.get(taskId);
		if (!task) throw new Error(`Job ${taskId} does not exist`);
		return task;
	}

	get(taskId: string): DetailedTask | undefined {
		const job = this.engine.get(taskId);
		if (!job) return undefined;
		const def = this.engine.tool(job.tool);
		const ttl = def?.ttlMs ?? null;
		if (
			isTerminal(job.status) &&
			ttl !== null &&
			Date.now() > job.updated_at + ttl
		)
			return undefined;
		const base: TaskBase = {
			taskId: job.id,
			createdAt: iso(job.created_at),
			lastUpdatedAt: iso(job.updated_at),
			ttlMs: ttl,
			pollIntervalMs: def?.pollIntervalMs,
			...(job.status_message ? { statusMessage: job.status_message } : {}),
		};
		return { ...base, ...this.state(job) };
	}

	update(_taskId: string, _inputResponses: Record<string, unknown>): void {}

	cancel(taskId: string): void {
		this.engine.cancel(taskId);
	}

	private state(job: JobRow) {
		if (job.status === "working") return { status: "working" as const };
		if (job.status === "cancelled") return { status: "cancelled" as const };
		const result = this.engine.result(job) as CallToolResult;
		if (job.status_message === "interrupted") {
			const message =
				(result.content[0] as { text?: string })?.text ?? "Interrupted.";
			return { status: "failed" as const, error: { code: -32603, message } };
		}
		return { status: "completed" as const, result };
	}
}

export function declaresTasks(ctx: ServerContext): boolean {
	// RequestMetaEnvelope is published as `{}` in 2.4.0's .d.mts; read it as a record.
	const envelope = ctx.mcpReq.envelope as Record<string, unknown> | undefined;
	const caps = envelope?.[CLIENT_CAPABILITIES_META_KEY] as
		| { extensions?: Record<string, unknown> }
		| undefined;
	return caps?.extensions?.[TASKS_EXTENSION_ID_V2] !== undefined;
}

const notDeclared = () =>
	new MissingRequiredClientCapabilityError(
		{ requiredCapabilities: { extensions: { [TASKS_EXTENSION_ID_V2]: {} } } },
		"Declare the io.modelcontextprotocol/tasks extension to use tasks/*.",
	);

export class TasksExtension implements TasksModule {
	readonly id = TASKS_EXTENSION_ID_V2;
	private readonly store: TaskStore;
	constructor(store: TaskStore) {
		this.store = store;
	}

	/** SDK 2.4.0 has no `extensions` option, so this wires the methods the way its SkillsExtension does. */
	attach(mcp: McpServer): void {
		const low = mcp.server;
		low.registerCapabilities({ extensions: { [this.id]: {} } });

		/** Unknown or expired -> -32602, per spec. */
		const find = (taskId: string, ctx: ServerContext): DetailedTask => {
			if (!declaresTasks(ctx)) throw notDeclared();
			const task = this.store.get(taskId);
			if (!task)
				throw new ProtocolError(INVALID_PARAMS, `Task not found: ${taskId}`);
			return task;
		};

		low.setRequestHandler(
			"tasks/get",
			{ params: GetTaskRequestV2Schema.shape.params },
			({ taskId }, ctx) => ({
				resultType: "complete",
				...find(taskId, ctx),
			}),
		);
		low.setRequestHandler(
			"tasks/cancel",
			{ params: CancelTaskRequestV2Schema.shape.params },
			({ taskId }, ctx) => {
				find(taskId, ctx);
				this.store.cancel(taskId);
				return { resultType: "complete" };
			},
		);
		// The SDK lifts `inputResponses` out of params onto ctx.mcpReq before validation,
		// so the params schema carries only taskId.
		low.setRequestHandler(
			"tasks/update",
			{ params: UpdateTaskRequestV2Schema.shape.params.pick({ taskId: true }) },
			({ taskId }, ctx) => {
				find(taskId, ctx);
				this.store.update(taskId, ctx.mcpReq.inputResponses ?? {});
				return { resultType: "complete" };
			},
		);
	}

	/** A task handle for a running job, or undefined when the client did not declare the extension. */
	create(ctx: ServerContext, job: JobRow): CallToolResult | undefined {
		if (!declaresTasks(ctx)) {
			log(
				"info",
				`job ${job.id} pending, client did not declare tasks: polling path`,
			);
			return undefined;
		}
		log("info", `job ${job.id} pending, returned as task`);
		return {
			resultType: "task",
			...this.store.create(job.id),
		} as unknown as CallToolResult;
	}
}
