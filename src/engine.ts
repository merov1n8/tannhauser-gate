import { createHash, randomBytes } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { CallToolResult } from "@modelcontextprotocol/server";
import type { JobRow, JobStatus } from "./db.ts";
import { GpuLock } from "./gpu.ts";
import { log } from "./log.ts";
import { marker, scrubPrivate } from "./private.ts";
import type {
	Adapter,
	CallContext,
	Progress,
	ToolDef,
} from "./providers/types.ts";
import { redact } from "./redact.ts";

export class LimitError extends Error {}
/** Invalid tool input caught before the job is written. */
export class InputError extends Error {}

export interface Limits {
	maxConcurrentJobs: number;
	maxJobsPerHour: number;
	/** Heavy local jobs allowed on the GPU at once; the rest wait in line. */
	gpuSlots?: number;
}

interface Running {
	abort: AbortController;
	settled: Promise<void>;
	adapterId: string;
}

export const isTerminal = (s: JobStatus) => s !== "working";

const errorResult = (text: string): CallToolResult => ({
	content: [{ type: "text", text }],
	isError: true,
});

/**
 * Owns every job: writes the row before the provider is contacted, runs the
 * adapter call detached from the HTTP request, stores the (redacted) result.
 */
export class Engine {
	private readonly running = new Map<string, Running>();
	/** Latest progress per job, memory only (may contain private text). */
	private readonly progressMap = new Map<string, Progress & { at: number }>();
	/** Full results of tools with private result blocks; never on disk. */
	private readonly memoryResults = new Map<
		string,
		{ result: CallToolResult; exp: number }
	>();
	private closing = false;
	private readonly gpu: GpuLock;
	private readonly byTool = new Map<
		string,
		{ adapter: Adapter; def: ToolDef }
	>();

	private readonly db: DatabaseSync;
	private readonly limits: Limits;
	private readonly secret: (name: string) => string | undefined;
	private readonly knownSecrets: () => string[];

	constructor(
		db: DatabaseSync,
		adapters: Adapter[],
		limits: Limits,
		secret: (name: string) => string | undefined,
		knownSecrets: () => string[],
	) {
		this.db = db;
		this.limits = limits;
		this.gpu = new GpuLock(limits.gpuSlots ?? 1);
		this.secret = secret;
		this.knownSecrets = knownSecrets;
		for (const adapter of adapters) {
			for (const def of adapter.tools())
				this.byTool.set(def.name, { adapter, def });
		}
		this.scrubStoredInputs();
	}

	/**
	 * Applies privateFields to rows written before a field became private, then
	 * vacuums so the old text does not linger in free database pages.
	 */
	private scrubStoredInputs(): void {
		let changed = 0;
		for (const { def } of this.byTool.values()) {
			if (def.privateResultBlocks?.length) {
				const rows = this.db
					.prepare(
						"SELECT id, result_json FROM jobs WHERE tool = ? AND result_json IS NOT NULL",
					)
					.all(def.name) as unknown as {
					id: string;
					result_json: string;
				}[];
				for (const row of rows) {
					const r = JSON.parse(row.result_json) as CallToolResult;
					if (r.isError) continue;
					const content = r.content.map((b, i) =>
						def.privateResultBlocks?.includes(i) &&
						b.type === "text" &&
						!b.text.startsWith("[private: ")
							? { type: "text" as const, text: marker(b.text) }
							: b,
					);
					const clean = JSON.stringify({ ...r, content });
					if (clean !== row.result_json) {
						this.db
							.prepare("UPDATE jobs SET result_json = ? WHERE id = ?")
							.run(clean, row.id);
						changed++;
					}
				}
			}
			if (!def.privateFields?.length) continue;
			const rows = this.db
				.prepare("SELECT id, input_json FROM jobs WHERE tool = ?")
				.all(def.name) as unknown as {
				id: string;
				input_json: string;
			}[];
			for (const row of rows) {
				const clean = JSON.stringify(
					scrubPrivate(JSON.parse(row.input_json), def.privateFields),
				);
				if (clean !== row.input_json) {
					this.db
						.prepare("UPDATE jobs SET input_json = ? WHERE id = ?")
						.run(clean, row.id);
					changed++;
				}
			}
		}
		if (changed > 0) {
			this.db.exec(
				"PRAGMA wal_checkpoint(TRUNCATE); VACUUM; PRAGMA wal_checkpoint(TRUNCATE);",
			);
			log("info", `scrubbed private text from ${changed} stored job(s)`);
		}
	}

	tools(): ToolDef[] {
		return [...this.byTool.values()].map((t) => t.def);
	}

	tool(name: string): ToolDef | undefined {
		return this.byTool.get(name)?.def;
	}

	/** Throws LimitError (or PathError from prepare) before anything is written or contacted. */
	start(tool: string, rawArgs: Record<string, unknown>): JobRow {
		const entry = this.byTool.get(tool);
		if (!entry) throw new Error(`Unknown tool: ${tool}`);
		const { adapter } = entry;
		const args = adapter.prepare ? adapter.prepare(tool, rawArgs) : rawArgs;
		this.checkLimits(adapter, entry.def.metered === true);

		const id = randomBytes(16).toString("base64url");
		const now = Date.now();
		this.db
			.prepare(
				"INSERT INTO jobs (id, tool, input_json, status, created_at, updated_at) VALUES (?, ?, ?, 'working', ?, ?)",
			)
			.run(
				id,
				tool,
				JSON.stringify(
					redact(
						scrubPrivate(args, entry.def.privateFields ?? []),
						this.knownSecrets(),
					),
				),
				now,
				now,
			);

		const gpu = entry.def.usesGpu ?? adapter.usesGpu ?? false;
		this.run(id, adapter, (ctx) => adapter.call(tool, args, ctx), gpu);
		return this.get(id) as JobRow;
	}

	get(id: string): JobRow | undefined {
		return this.db.prepare("SELECT * FROM jobs WHERE id = ?").get(id) as
			| JobRow
			| undefined;
	}

	list(limit = 50): JobRow[] {
		return this.db
			.prepare("SELECT * FROM jobs ORDER BY created_at DESC LIMIT ?")
			.all(limit) as unknown as JobRow[];
	}

	/** Resolves when the job is terminal or `ms` elapsed, whichever comes first. */
	async wait(id: string, ms: number): Promise<JobRow | undefined> {
		const r = this.running.get(id);
		if (r && ms > 0) {
			let timer: NodeJS.Timeout | undefined;
			await Promise.race([
				r.settled,
				new Promise<void>((res) => {
					timer = setTimeout(res, ms);
				}),
			]);
			clearTimeout(timer);
		}
		return this.get(id);
	}

	/** Cooperative: aborts the adapter call and marks the job cancelled. */
	cancel(id: string): JobRow | undefined {
		const job = this.get(id);
		if (!job || isTerminal(job.status)) return job;
		this.finish(
			id,
			"cancelled",
			errorResult("Job was cancelled."),
			"cancelled",
		);
		this.running.get(id)?.abort.abort("cancel");
		return this.get(id);
	}

	/** Latest reported progress, with the time it was reported (memory only). */
	progress(id: string): (Progress & { at: number }) | undefined {
		return this.progressMap.get(id);
	}

	result(job: JobRow): CallToolResult | undefined {
		const mem = this.memoryResults.get(job.id);
		if (mem && mem.exp > Date.now()) return mem.result;
		if (mem) this.memoryResults.delete(job.id);
		return job.result_json
			? (JSON.parse(job.result_json) as CallToolResult)
			: undefined;
	}

	/**
	 * On daemon start: re-attach to every non-terminal job whose adapter can
	 * resume; mark the rest failed with any provider ref kept in the row.
	 */
	recover(): void {
		const rows = this.db
			.prepare("SELECT * FROM jobs WHERE status = 'working'")
			.all() as unknown as JobRow[];
		for (const job of rows) {
			const entry = this.byTool.get(job.tool);
			const ref = job.provider_ref ? JSON.parse(job.provider_ref) : null;
			const resume = entry?.adapter.resume?.bind(entry.adapter);
			if (entry && resume && ref !== null) {
				const { adapter } = entry;
				log("info", `resuming job ${job.id} (${job.tool})`);
				this.run(job.id, adapter, (ctx) => resume(job.tool, ref, ctx));
			} else {
				log("info", `job ${job.id} (${job.tool}) interrupted by restart`);
				this.finish(
					job.id,
					"failed",
					errorResult(
						"Job was interrupted by a gateway restart and cannot be resumed.",
					),
					"interrupted",
				);
			}
		}
	}

	audit(
		tool: string,
		args: unknown,
		jobId: string | null,
		outcome: string,
	): void {
		const hash = createHash("sha256")
			.update(JSON.stringify(args ?? {}))
			.digest("hex");
		this.db
			.prepare(
				"INSERT INTO audit (at, tool, input_hash, job_id, outcome) VALUES (?, ?, ?, ?, ?)",
			)
			.run(Date.now(), tool, hash, jobId, outcome);
	}

	private checkLimits(adapter: Adapter, metered: boolean): void {
		if (this.running.size >= this.limits.maxConcurrentJobs) {
			throw new LimitError(
				`Concurrency limit reached (${this.limits.maxConcurrentJobs} jobs running). Retry later.`,
			);
		}
		if (adapter.maxConcurrent !== undefined) {
			const mine = [...this.running.values()].filter(
				(r) => r.adapterId === adapter.id,
			);
			if (mine.length >= adapter.maxConcurrent) {
				throw new LimitError(
					`Concurrency limit reached for ${adapter.id} (${adapter.maxConcurrent} running). Retry later.`,
				);
			}
		}
		// Only paid / plan-quota calls are counted; local and free ones never are.
		if (this.limits.maxJobsPerHour > 0 && metered) {
			const names = this.tools()
				.filter((t) => t.metered)
				.map((t) => t.name);
			const { n } = this.db
				.prepare(
					"SELECT COUNT(*) AS n FROM jobs WHERE created_at > ? AND tool IN (SELECT value FROM json_each(?))",
				)
				.get(Date.now() - 3_600_000, JSON.stringify(names)) as { n: number };
			if (n >= this.limits.maxJobsPerHour) {
				throw new LimitError(
					`Hourly limit for paid calls reached (${this.limits.maxJobsPerHour} per hour). Retry later.`,
				);
			}
		}
	}

	private run(
		id: string,
		adapter: Adapter,
		work: (ctx: CallContext) => Promise<CallToolResult>,
		gpu = adapter.usesGpu ?? false,
	): void {
		const abort = new AbortController();
		const ctx: CallContext = {
			signal: abort.signal,
			jobId: id,
			secret: this.secret,
			progress: (p) => {
				const now = Date.now();
				for (const [k, v] of this.progressMap)
					if (now - v.at > 3_600_000) this.progressMap.delete(k);
				this.progressMap.set(id, { ...p, at: now });
			},
			setProviderRef: (ref) => {
				this.db
					.prepare(
						"UPDATE jobs SET provider_ref = ?, updated_at = ? WHERE id = ?",
					)
					.run(JSON.stringify(ref), Date.now(), id);
			},
		};
		const settled = (async () => {
			let release: (() => void) | undefined;
			try {
				if (gpu) {
					this.setMessage(id, "waiting for gpu");
					release = await this.gpu.acquire(abort.signal);
					this.setMessage(id, null);
				}
				const result = await work(ctx);
				this.finish(id, result.isError ? "failed" : "completed", result, null);
			} catch (err) {
				const message = err instanceof Error ? err.message : String(err);
				this.finish(id, "failed", errorResult(message), "error");
			} finally {
				release?.();
				this.running.delete(id);
			}
		})();
		this.running.set(id, { abort, settled, adapterId: adapter.id });
	}

	/**
	 * Daemon shutdown, after adapters were stopped: abort in-flight calls and
	 * wait up to `graceMs` for them to settle. Successful results that land now
	 * are still stored; failures caused by the shutdown are not, so those rows
	 * stay 'working' and the next start resumes or marks them interrupted.
	 */
	async close(graceMs = 5000): Promise<void> {
		this.closing = true;
		const settled = [...this.running.values()].map((r) => {
			r.abort.abort("shutdown");
			return r.settled;
		});
		let timer: NodeJS.Timeout | undefined;
		await Promise.race([
			Promise.allSettled(settled),
			new Promise<void>((res) => {
				timer = setTimeout(res, graceMs);
			}),
		]);
		clearTimeout(timer);
	}

	private setMessage(id: string, message: string | null): void {
		this.db
			.prepare(
				"UPDATE jobs SET status_message = ?, updated_at = ? WHERE id = ? AND status = 'working'",
			)
			.run(message, Date.now(), id);
	}

	/** First terminal write wins; later ones (e.g. after cancel) are ignored. */
	private finish(
		id: string,
		status: JobStatus,
		result: CallToolResult,
		message: string | null,
	): void {
		if (this.closing && status !== "completed") return;
		const clean = redact(result, this.knownSecrets());
		const tool = (
			this.db.prepare("SELECT tool FROM jobs WHERE id = ?").get(id) as
				| { tool: string }
				| undefined
		)?.tool;
		const def = tool ? this.byTool.get(tool)?.def : undefined;
		const priv = status === "completed" ? (def?.privateResultBlocks ?? []) : [];
		const stored = priv.length
			? {
					...clean,
					content: clean.content.map((b, i) =>
						priv.includes(i) && b.type === "text"
							? { type: "text" as const, text: marker(b.text) }
							: b,
					),
				}
			: clean;
		const changed = this.db
			.prepare(
				"UPDATE jobs SET status = ?, status_message = ?, result_json = ?, updated_at = ? WHERE id = ? AND status = 'working'",
			)
			.run(status, message, JSON.stringify(stored), Date.now(), id);
		if (changed.changes > 0) {
			if (priv.length)
				this.memoryResults.set(id, {
					result: clean,
					exp: Date.now() + (def?.ttlMs ?? 3_600_000),
				});
			log("info", `job ${id} ${status}`);
		}
	}
}
