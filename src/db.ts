import { chmodSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

export type JobStatus = "working" | "completed" | "failed" | "cancelled";

export interface JobRow {
	id: string;
	tool: string;
	input_json: string;
	status: JobStatus;
	status_message: string | null;
	provider_ref: string | null;
	result_json: string | null;
	created_at: number;
	updated_at: number;
}

/** Creates the 0700 state dir and opens <stateDir>/keygate.db. */
export function openDb(stateDir: string): DatabaseSync {
	mkdirSync(stateDir, { recursive: true, mode: 0o700 });
	chmodSync(stateDir, 0o700);
	const db = new DatabaseSync(join(stateDir, "keygate.db"));
	db.exec(`
		PRAGMA journal_mode = WAL;
		CREATE TABLE IF NOT EXISTS jobs (
			id TEXT PRIMARY KEY,
			tool TEXT NOT NULL,
			input_json TEXT NOT NULL,
			status TEXT NOT NULL,
			status_message TEXT,
			provider_ref TEXT,
			result_json TEXT,
			created_at INTEGER NOT NULL,
			updated_at INTEGER NOT NULL
		);
		CREATE INDEX IF NOT EXISTS jobs_status ON jobs(status);
		CREATE INDEX IF NOT EXISTS jobs_created ON jobs(created_at);
		CREATE TABLE IF NOT EXISTS audit (
			id INTEGER PRIMARY KEY,
			at INTEGER NOT NULL,
			tool TEXT NOT NULL,
			input_hash TEXT NOT NULL,
			job_id TEXT,
			outcome TEXT NOT NULL
		);
	`);
	return db;
}
