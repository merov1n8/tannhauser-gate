/**
 * Self-update from git, run hourly by its own LaunchAgent (`keygate update`).
 *
 * Installs only fast-forward commits on origin/main that are ALL signed by a
 * key in <stateDir>/allowed_signers (kept outside the repo, so a commit cannot
 * add its own signer). Waits until no job is running, verifies the new code,
 * restarts the daemon and health-checks it; any failure rolls back to the
 * previous commit and marks the target as failed so it is not retried.
 */
import { execFileSync } from "node:child_process";
import {
	closeSync,
	existsSync,
	openSync,
	readFileSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";

export interface UpdateOptions {
	repo: string;
	stateDir: string;
	db: DatabaseSync;
	/** Install dependencies for the checked-out commit (also run on rollback). */
	install: string[][];
	/** Commands that must pass on the new commit before it goes live. */
	checks: string[][];
	restart(): void;
	healthy(): Promise<boolean>;
	log(line: string): void;
	branch?: string;
}

interface UpdateState {
	failed: string[];
	last?: { at: string; outcome: string; from?: string; to?: string };
}

export type Outcome =
	| "up-to-date"
	| "updated"
	| "busy"
	| "locked"
	| "refused"
	| "failed-before"
	| "rolled-back";

const stateFile = (dir: string) => join(dir, "update-state.json");

function readState(dir: string): UpdateState {
	const f = stateFile(dir);
	return existsSync(f)
		? (JSON.parse(readFileSync(f, "utf8")) as UpdateState)
		: { failed: [] };
}

function writeState(dir: string, s: UpdateState): void {
	writeFileSync(stateFile(dir), JSON.stringify(s, null, 2), { mode: 0o600 });
}

/** Single-run lock: a file holding the pid; a lock left by a dead process is taken over. */
function lock(dir: string): (() => void) | undefined {
	const f = join(dir, "update.lock");
	if (existsSync(f)) {
		const pid = Number(readFileSync(f, "utf8"));
		try {
			process.kill(pid, 0);
			return undefined; // still running
		} catch {
			unlinkSync(f);
		}
	}
	const fd = openSync(f, "wx");
	writeFileSync(fd, String(process.pid));
	closeSync(fd);
	return () => unlinkSync(f);
}

export async function update(o: UpdateOptions): Promise<Outcome> {
	const branch = o.branch ?? "main";
	const git = (...args: string[]) =>
		execFileSync("git", args, {
			cwd: o.repo,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "pipe"],
		}).trim();
	const sh = (cmd: string[]) =>
		execFileSync(cmd[0], cmd.slice(1), {
			cwd: o.repo,
			stdio: ["ignore", "pipe", "pipe"],
		});
	const state = readState(o.stateDir);
	const done = (
		outcome: Outcome,
		extra: { from?: string; to?: string } = {},
	) => {
		state.last = { at: new Date().toISOString(), outcome, ...extra };
		writeState(o.stateDir, state);
		return outcome;
	};

	const release = lock(o.stateDir);
	if (!release) {
		o.log("another update is running");
		return "locked";
	}
	try {
		if (git("rev-parse", "--abbrev-ref", "HEAD") !== branch) {
			o.log(`refused: checkout is not on ${branch}`);
			return done("refused");
		}
		if (git("status", "--porcelain", "--untracked-files=no") !== "") {
			o.log("refused: tracked files have local changes");
			return done("refused");
		}
		git("fetch", "--quiet", "origin", branch);
		const head = git("rev-parse", "HEAD");
		const target = git("rev-parse", `origin/${branch}`);
		if (head === target) return done("up-to-date");
		if (state.failed.includes(target)) {
			o.log(`skipped: ${target.slice(0, 7)} failed before`);
			return done("failed-before", { from: head, to: target });
		}
		try {
			git("merge-base", "--is-ancestor", head, target);
		} catch {
			o.log(
				`refused: ${target.slice(0, 7)} is not a fast-forward of ${head.slice(0, 7)}`,
			);
			return done("refused", { from: head, to: target });
		}

		const signers = join(o.stateDir, "allowed_signers");
		if (!existsSync(signers)) {
			o.log(`refused: ${signers} is missing`);
			return done("refused", { from: head, to: target });
		}
		for (const sha of git("rev-list", `${head}..${target}`).split("\n")) {
			try {
				git(
					"-c",
					"gpg.format=ssh",
					"-c",
					`gpg.ssh.allowedSignersFile=${signers}`,
					"verify-commit",
					sha,
				);
			} catch {
				o.log(
					`refused: commit ${sha.slice(0, 7)} is not signed by an allowed key`,
				);
				return done("refused", { from: head, to: target });
			}
		}

		const { n } = o.db
			.prepare("SELECT COUNT(*) AS n FROM jobs WHERE status = 'working'")
			.get() as { n: number };
		if (n > 0) {
			o.log(`deferred: ${n} job(s) running`);
			return done("busy", { from: head, to: target });
		}

		const rollback = (reason: string) => {
			o.log(`rolling back to ${head.slice(0, 7)}: ${reason}`);
			git("reset", "--hard", head);
			for (const cmd of o.install) sh(cmd); // back to the old dependencies
			state.failed.push(target);
		};

		o.log(`updating ${head.slice(0, 7)} -> ${target.slice(0, 7)}`);
		git("merge", "--ff-only", target);
		for (const cmd of [...o.install, ...o.checks]) {
			try {
				sh(cmd);
			} catch (err) {
				const out = (err as { stdout?: Buffer; stderr?: Buffer }).stderr
					?.toString()
					.trim()
					.split("\n")
					.slice(-5)
					.join(" | ");
				rollback(`${cmd.join(" ")} failed${out ? `: ${out}` : ""}`);
				return done("rolled-back", { from: head, to: target });
			}
		}
		o.restart();
		if (!(await o.healthy())) {
			rollback("daemon unhealthy after restart");
			o.restart();
			return done("rolled-back", { from: head, to: target });
		}
		o.log(`updated to ${target.slice(0, 7)}`);
		return done("updated", { from: head, to: target });
	} finally {
		release();
	}
}

/** Polls the daemon until it answers 401 (up, auth enforced) or the deadline passes. */
export async function waitHealthy(
	port: number,
	timeoutMs = 60_000,
): Promise<boolean> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		try {
			const res = await fetch(`http://127.0.0.1:${port}/mcp`, {
				method: "POST",
				signal: AbortSignal.timeout(3000),
			});
			if (res.status === 401) return true;
		} catch {}
		await new Promise((r) => setTimeout(r, 2000));
	}
	return false;
}
