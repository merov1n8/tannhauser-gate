import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { openDb } from "../src/db.ts";
import { type UpdateOptions, update } from "../src/update.ts";
import { tmp } from "./helpers.ts";

const run = (cwd: string, cmd: string, ...args: string[]) =>
	execFileSync(cmd, args, {
		cwd,
		encoding: "utf8",
		stdio: ["ignore", "pipe", "pipe"],
	}).trim();

/** A throwaway SSH signing key, never the user's. */
function key(dir: string, name: string) {
	const path = join(dir, name);
	run(
		dir,
		"ssh-keygen",
		"-q",
		"-t",
		"ed25519",
		"-N",
		"",
		"-C",
		name,
		"-f",
		path,
	);
	return { path, pub: readFileSync(`${path}.pub`, "utf8").trim() };
}

/** origin (bare) <- dev (author) ; work = the gateway's checkout. */
function setup() {
	const base = tmp("upd");
	const origin = join(base, "origin.git");
	const dev = join(base, "dev");
	const work = join(base, "work");
	const stateDir = tmp("upd-state");
	const signer = key(base, "signer");
	const stranger = key(base, "stranger");
	writeFileSync(
		join(stateDir, "allowed_signers"),
		`owner@example.invalid namespaces="git" ${signer.pub}\n`,
	);

	run(base, "git", "init", "-q", "--bare", "-b", "main", origin);
	run(base, "git", "clone", "-q", origin, dev);
	const cfg = (repo: string) => {
		run(repo, "git", "config", "user.name", "test");
		run(repo, "git", "config", "user.email", "owner@example.invalid");
		run(repo, "git", "config", "gpg.format", "ssh");
	};
	cfg(dev);
	const commit = (file: string, body: string, signWith?: string) => {
		writeFileSync(join(dev, file), body);
		run(dev, "git", "add", "-A");
		const sign = signWith
			? ["-c", `user.signingkey=${signWith}`, "commit", "-S"]
			: ["commit", "--no-gpg-sign"];
		run(dev, "git", ...sign, "-q", "-m", `${file}`);
		run(dev, "git", "push", "-q", "origin", "main");
		return run(dev, "git", "rev-parse", "HEAD");
	};
	const first = commit("a.txt", "1", signer.path);
	run(base, "git", "clone", "-q", origin, work);
	cfg(work);

	const db = openDb(stateDir);
	const lines: string[] = [];
	let restarts = 0;
	const opts = (over: Partial<UpdateOptions> = {}): UpdateOptions => ({
		repo: work,
		stateDir,
		db,
		install: [["true"]],
		checks: [["sh", "-c", "test ! -f broken"]],
		restart: () => {
			restarts++;
		},
		healthy: async () => true,
		log: (l) => lines.push(l),
		...over,
	});
	const head = () => run(work, "git", "rev-parse", "HEAD");
	return {
		commit,
		signer,
		stranger,
		opts,
		head,
		first,
		lines,
		db,
		stateDir,
		restarts: () => restarts,
	};
}

describe("self-update", () => {
	it("is a no-op when up to date", async () => {
		const t = setup();
		expect(await update(t.opts())).toBe("up-to-date");
	});

	it("installs a commit signed by an allowed key, then restarts", async () => {
		const t = setup();
		const next = t.commit("b.txt", "2", t.signer.path);
		expect(await update(t.opts())).toBe("updated");
		expect(t.head()).toBe(next);
		expect(t.restarts()).toBe(1);
	});

	it("refuses unsigned commits and commits signed by an unknown key", async () => {
		const t = setup();
		t.commit("b.txt", "2");
		expect(await update(t.opts())).toBe("refused");
		expect(t.head()).toBe(t.first);
		const u = setup();
		u.commit("b.txt", "2", u.stranger.path);
		expect(await update(u.opts())).toBe("refused");
		expect(u.lines.join("\n")).toMatch(/not signed by an allowed key/);
	});

	it("refuses when any commit in the range is unsigned, even if the tip is signed", async () => {
		const t = setup();
		t.commit("b.txt", "2"); // unsigned in the middle
		t.commit("c.txt", "3", t.signer.path);
		expect(await update(t.opts())).toBe("refused");
		expect(t.head()).toBe(t.first);
	});

	it("waits while a job is running", async () => {
		const t = setup();
		t.commit("b.txt", "2", t.signer.path);
		t.db
			.prepare(
				"INSERT INTO jobs (id, tool, input_json, status, created_at, updated_at) VALUES ('j', 't', '{}', 'working', 0, 0)",
			)
			.run();
		expect(await update(t.opts())).toBe("busy");
		expect(t.head()).toBe(t.first);
	});

	it("rolls back when a check fails, and does not retry that commit", async () => {
		const t = setup();
		t.commit("broken", "x", t.signer.path);
		expect(await update(t.opts())).toBe("rolled-back");
		expect(t.head()).toBe(t.first);
		expect(t.restarts()).toBe(0);
		expect(await update(t.opts())).toBe("failed-before");
	});

	it("rolls back when the daemon is unhealthy after the restart", async () => {
		const t = setup();
		t.commit("b.txt", "2", t.signer.path);
		expect(await update(t.opts({ healthy: async () => false }))).toBe(
			"rolled-back",
		);
		expect(t.head()).toBe(t.first);
		expect(t.restarts()).toBe(2); // new code, then the old code again
	});

	it("refuses a dirty checkout", async () => {
		const t = setup();
		t.commit("b.txt", "2", t.signer.path);
		writeFileSync(join(t.opts().repo, "a.txt"), "local edit");
		expect(await update(t.opts())).toBe("refused");
	});
});
