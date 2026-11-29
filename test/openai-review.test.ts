import { execFileSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	DISABLED_FEATURES,
	defaultReadPaths,
	isQuotaFailure,
	openaiReviewAdapter,
	resolveCodex,
	reviewPermissions,
} from "../src/providers/openai-review.ts";
import { type Harness, harness, testConfig, textOf, tmp } from "./helpers.ts";

let h: Harness | undefined;
afterEach(async () => {
	await h?.close();
	h = undefined;
});

async function setup(mode: string) {
	const cfg = testConfig();
	const root = tmp("root");
	const repo = join(root, "repo");
	mkdirSync(join(repo, ".git"), { recursive: true });
	const log = join(tmp("log"), "argv.jsonl");
	const adapter = openaiReviewAdapter(
		{
			enabled: true,
			command: process.execPath,
			args: [
				"--disable-warning=ExperimentalWarning",
				join(import.meta.dirname, "fixtures", "fake-codex.ts"),
				`--mode=${mode}`,
				`--log=${log}`,
			],
			models: ["model-a", "model-b"],
			apiKeySecret: null,
			readPaths: [],
		},
		cfg.stateDir,
		() => [root],
	);
	h = await harness(cfg, [adapter]);
	const runs = () =>
		readFileSync(log, "utf8")
			.trim()
			.split("\n")
			.map((l) => JSON.parse(l) as string[]);
	return {
		repo,
		root,
		client: h.client,
		runs,
		tmpDir: join(cfg.stateDir, "tmp"),
	};
}

/** openai_review is always a job: start it, then wait on job_status. */
async function review(
	client: Harness["client"],
	args: Record<string, unknown>,
) {
	const first = await client.callTool({
		name: "openai_review",
		arguments: args,
	});
	if (first.isError) return first;
	const { job_id, status } = JSON.parse(textOf(first));
	expect(status).toBe("working");
	return client.callTool({
		name: "job_status",
		arguments: { job_id, wait_seconds: 10 },
	});
}

describe("openai-review adapter", () => {
	it("runs codex review under the read-restricted profile with both model settings pinned", async () => {
		const { repo, client, runs } = await setup("ok");
		const r = await review(client, {
			repo_path: repo,
			uncommitted: true,
			focus: "error handling",
		});
		expect(textOf(r)).toContain("Review by model-a");
		const [argv] = runs();
		expect(argv).not.toContain("--sandbox"); // the built-in read-only sandbox reads everything
		expect(argv).toContain("--ignore-user-config");
		for (const f of DISABLED_FEATURES)
			expect(argv.join(" ")).toContain(`--disable ${f}`);
		expect(argv).toContain('default_permissions="keygate_review"');
		const fs = argv.find((a) =>
			a.startsWith("permissions.keygate_review.filesystem="),
		);
		expect(fs).toContain('":workspace_roots"={"."="read"}');
		expect(fs).toContain('":tmpdir"="deny"');
		expect(argv).toContain('review_model="model-a"');
		expect(argv).toContain(
			'developer_instructions="Review focus: error handling"',
		);
		expect(argv.slice(-2)).toEqual(["review", "--uncommitted"]);
	});

	it("falls back once to the next model on a quota failure", async () => {
		const { repo, client, runs } = await setup("quota-first");
		const r = await review(client, { repo_path: repo, base: "main" });
		expect(r.isError).toBeFalsy();
		expect(textOf(r)).toContain("Review by model-b");
		const meta = JSON.parse((r.content[1] as { text: string }).text);
		expect(meta.model).toBe("model-b");
		expect(meta.fallback_from.model).toBe("model-a");
		expect(runs().map((a) => a[a.indexOf("--model") + 1])).toEqual([
			"model-a",
			"model-b",
		]);
	});

	it("stops after one fallback when every model is out of quota", async () => {
		const { repo, client, runs } = await setup("quota-always");
		const r = await review(client, { repo_path: repo, base: "main" });
		expect(r.isError).toBe(true);
		expect(textOf(r)).toMatch(
			/codex review failed \(model-b\): You.ve hit your usage limit/,
		);
		expect(runs()).toHaveLength(2);
	});

	it("does not fall back on other failures", async () => {
		const { repo, client, runs } = await setup("other-error");
		const r = await review(client, { repo_path: repo, uncommitted: true });
		expect(r.isError).toBe(true);
		expect(runs()).toHaveLength(1);
	});

	it("validates input before any job starts", async () => {
		const { repo, root, client } = await setup("ok");
		const both = await client.callTool({
			name: "openai_review",
			arguments: { repo_path: repo, base: "main", uncommitted: true },
		});
		expect(textOf(both)).toMatch(/exactly one/);
		const neither = await client.callTool({
			name: "openai_review",
			arguments: { repo_path: repo },
		});
		expect(textOf(neither)).toMatch(/exactly one/);
		const notGit = await client.callTool({
			name: "openai_review",
			arguments: { repo_path: root, uncommitted: true },
		});
		expect(textOf(notGit)).toMatch(/Not a git repository/);
		const outside = await client.callTool({
			name: "openai_review",
			arguments: { repo_path: "/etc", uncommitted: true },
		});
		expect(textOf(outside)).toMatch(/outside the allowed roots/);
		expect(h?.daemon.engine.list()).toHaveLength(0);
	});

	it("recognises the codex quota and rate-limit messages", () => {
		expect(
			isQuotaFailure(
				"You’ve hit your usage limit for GPT-6.2. Switch to another model now",
			),
		).toBe(true);
		expect(
			isQuotaFailure("Quota exceeded. Check your plan and billing details."),
		).toBe(true);
		expect(isQuotaFailure("rate limit exceeded: slow down")).toBe(true);
		expect(
			isQuotaFailure(
				"exceeded retry limit, last status: 429 Too Many Requests",
			),
		).toBe(true);
		expect(
			isQuotaFailure(
				"Selected model is at capacity. Please try a different model.",
			),
		).toBe(true);
		expect(isQuotaFailure("unexpected status 401 Unauthorized")).toBe(false);
		expect(isQuotaFailure("Disk quota exceeded (os error 69)")).toBe(false);
	});

	it("cancel terminates codex and settles only after it exits", async () => {
		const { repo, client, tmpDir } = await setup("slow");
		const first = await client.callTool({
			name: "openai_review",
			arguments: { repo_path: repo, uncommitted: true },
		});
		const { job_id } = JSON.parse(textOf(first));
		const pidFile = () => readdirSync(tmpDir).find((f) => f.endsWith(".pid"));
		for (let i = 0; i < 50 && !pidFile(); i++)
			await new Promise((r) => setTimeout(r, 50));
		const pid = Number(readFileSync(join(tmpDir, pidFile() as string), "utf8"));
		await client.callTool({ name: "job_cancel", arguments: { job_id } });
		await new Promise((r) => setTimeout(r, 500));
		expect(() => process.kill(pid, 0)).toThrow(); // gone
		expect(readdirSync(tmpDir).filter((f) => f.endsWith(".md"))).toEqual([]);
	});

	it("daemon shutdown terminates an active review", async () => {
		const { repo, client, tmpDir } = await setup("slow");
		await client.callTool({
			name: "openai_review",
			arguments: { repo_path: repo, uncommitted: true },
		});
		const pidFile = () => readdirSync(tmpDir).find((f) => f.endsWith(".pid"));
		for (let i = 0; i < 50 && !pidFile(); i++)
			await new Promise((r) => setTimeout(r, 50));
		const pid = Number(readFileSync(join(tmpDir, pidFile() as string), "utf8"));
		const engine = h?.daemon.engine;
		const [job] = engine?.list() ?? [];
		await h?.close();
		h = undefined;
		expect(() => process.kill(pid, 0)).toThrow();
		expect(existsSync(tmpDir)).toBe(true);
		expect(job?.status).toBe("working"); // left for the next start to mark interrupted
	});

	const codex = (() => {
		try {
			return execFileSync("/bin/sh", ["-c", "command -v codex"], {
				encoding: "utf8",
			}).trim();
		} catch {
			return "";
		}
	})();

	// Runs the real Seatbelt policy through `codex sandbox`: no model call.
	it.skipIf(!codex)(
		"the review profile reads the repo but nothing else of the user's",
		() => {
			const repo = join(
				homedir(),
				".keygate-sandbox-test",
				String(process.pid),
			);
			const outside = join(
				homedir(),
				".keygate-sandbox-test",
				`outside-${process.pid}.txt`,
			);
			mkdirSync(join(repo, ".git"), { recursive: true });
			writeFileSync(join(repo, "inside.txt"), "x");
			writeFileSync(outside, "x");
			const probe = (file: string) =>
				execFileSync(
					codex,
					[
						"sandbox",
						"-C",
						repo,
						...reviewPermissions(defaultReadPaths(resolveCodex(codex))),
						"-P",
						"keygate_review",
						"--",
						"/bin/sh",
						"-c",
						`cat "${file}" >/dev/null 2>&1 && echo READ || echo DENIED`,
					],
					{ encoding: "utf8" },
				).trim();
			try {
				expect(probe(join(repo, "inside.txt"))).toBe("READ");
				expect(probe(outside)).toBe("DENIED");
				expect(probe("/tmp/../etc/hosts")).toBe("READ"); // platform minimum stays readable
			} finally {
				execFileSync("rm", ["-rf", join(homedir(), ".keygate-sandbox-test")]);
			}
		},
	);

	it("grants a release directory only for the standalone layout, else just the binary", () => {
		expect(defaultReadPaths("/opt/x/releases/1.2.3-arm64/bin/codex")[0]).toBe(
			"/opt/x/releases/1.2.3-arm64",
		);
		expect(defaultReadPaths("/home/u/.local/bin/codex")[0]).toBe(
			"/home/u/.local/bin/codex",
		);
	});

	it("refuses a linked worktree", async () => {
		const { root, client } = await setup("ok");
		const wt = join(root, "wt");
		mkdirSync(wt, { recursive: true });
		writeFileSync(join(wt, ".git"), "gitdir: /elsewhere/.git/worktrees/wt\n");
		const r = await client.callTool({
			name: "openai_review",
			arguments: { repo_path: wt, uncommitted: true },
		});
		expect(textOf(r)).toMatch(/Linked worktrees are not supported/);
	});
});
