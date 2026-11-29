import type {
	CallToolResult,
	StandardSchemaWithJSON,
} from "@modelcontextprotocol/server";

export interface CallContext {
	/** Aborted on job_cancel / tasks/cancel. Not tied to the HTTP request. */
	signal: AbortSignal;
	jobId: string;
	/** Resolves a secret inside the daemon at call time. */
	secret(name: string): string | undefined;
	/** Records a provider-side job id as soon as it is known, before polling. */
	setProviderRef(ref: unknown): void;
}

export interface ToolDef {
	name: string;
	description: string;
	/** A zod object for native tools; the upstream JSON Schema for proxied ones. */
	inputSchema: StandardSchemaWithJSON;
	/** Suggested client poll interval while the job runs. */
	pollIntervalMs: number;
	/** How long a finished job's result stays retrievable; null = unlimited. */
	ttlMs: number | null;
	/** Overrides the gateway threshold; 0 = always a task/job. */
	promoteAfterMs?: number;
}

export interface Adapter {
	id: string;
	kind: "proxy" | "native";
	/** Per-adapter concurrency cap (1 for local-model adapters). */
	maxConcurrent?: number;
	/** Async setup before tools() is read (proxy: spawn upstream, list its tools). */
	start?(): Promise<void>;
	stop?(): Promise<void>;
	tools(): ToolDef[];
	/**
	 * Validates and normalises arguments before the job row is written or any
	 * limit is counted (e.g. path checks). Throws PathError to refuse.
	 */
	prepare?(
		tool: string,
		args: Record<string, unknown>,
	): Record<string, unknown>;
	call(
		tool: string,
		args: Record<string, unknown>,
		ctx: CallContext,
	): Promise<CallToolResult>;
	/** Re-attach to a provider job after a daemon restart. Absent = not resumable. */
	resume?(
		tool: string,
		providerRef: unknown,
		ctx: CallContext,
	): Promise<CallToolResult>;
}
