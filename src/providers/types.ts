import type {
	CallToolResult,
	StandardSchemaWithJSON,
} from "@modelcontextprotocol/server";

export interface CallContext {
	/**
	 * Aborted with reason "cancel" (job_cancel / tasks/cancel) or "shutdown"
	 * (gateway stopping). Only "cancel" should cancel paid work at the provider;
	 * on "shutdown" the job is resumed after the restart. Not tied to the HTTP request.
	 */
	signal: AbortSignal;
	jobId: string;
	/** Resolves a secret inside the daemon at call time. */
	secret(name: string): string | undefined;
	/** Records a provider-side job id as soon as it is known, before polling. */
	setProviderRef(ref: unknown): void;
	/**
	 * Reports progress (memory only, never stored). `current` may hold the text
	 * being processed so the local UI can show where a job is or stopped.
	 */
	progress?(p: Progress): void;
}

export interface Progress {
	done: number;
	total: number;
	current?: string;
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
	/** Overrides the adapter's usesGpu for this tool. */
	usesGpu?: boolean;
	/**
	 * Costs money or plan quota per call (paid API, ChatGPT plan). Only these
	 * count toward maxJobsPerHour; local and free calls never do.
	 */
	metered?: boolean;
	/**
	 * Input fields never written to the database (dot paths, arrays expanded,
	 * e.g. "items.text"). Stored as length + hash; only memory holds the text.
	 */
	privateFields?: string[];
	/**
	 * Indexes of result content blocks that are never written to the database.
	 * The full result stays in memory until its TTL, so job_status and tasks/get
	 * still return it; after a restart only the length + hash marker remains.
	 */
	privateResultBlocks?: number[];
}

export interface Adapter {
	id: string;
	kind: "proxy" | "native";
	/** Per-adapter concurrency cap; calls beyond it are refused. */
	maxConcurrent?: number;
	/** Heavy local work: waits for the shared GPU lock instead of running alongside others. */
	usesGpu?: boolean;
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
