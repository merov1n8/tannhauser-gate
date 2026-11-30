import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { existsSync, realpathSync, statSync } from "node:fs";
import { mkdir, readFile, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { createInterface } from "node:readline";
import type { CallToolResult } from "@modelcontextprotocol/server";
import { z } from "zod";
import { InputError } from "../engine.ts";
import { resolveAllowed } from "../paths.ts";
import type { Adapter, CallContext } from "./types.ts";

export interface OpenAIReviewConfig {
	enabled: boolean;
	/** The codex executable (absolute path recommended under launchd), plus fixed leading args. */
	command: string;
	args: string[];
	/** Tried in order; on a quota or rate-limit failure the next one is tried once. */
	models: string[];
	/** Secret holding a CODEX_API_KEY. Null = use the existing ChatGPT login in ~/.codex. */
	apiKeySecret: string | null;
	/** Extra absolute paths the review may read besides the repo (e.g. a toolchain). */
	readPaths: string[];
}

/**
 * The codex executable's real path. codex re-executes itself as a sandboxed fs
 * helper, and that only works when it runs from its real path (a symlinked
 * launcher such as ~/.local/bin/codex is refused under the profile).
 */
export function resolveCodex(command: string): string {
	try {
		const found = command.includes("/")
			? command
			: execFileSync("/bin/sh", ["-c", `command -v ${command}`], {
					encoding: "utf8",
				}).trim();
		return realpathSync(found);
	} catch {
		return command; // not found: spawn fails with a clear error
	}
}

/**
 * Read paths the review needs besides the repo on macOS: codex's own release
 * directory (only that: auth.json in ~/.codex stays denied), ~/.gitconfig, and
 * the active developer directory that /usr/bin/git shims into.
 */
export function defaultReadPaths(codexPath: string): string[] {
	const paths: string[] = [];
	if (codexPath.startsWith("/")) {
		// The standalone installer layout <...>/releases/<version>/bin/codex ships
		// helpers next to the binary: grant that one release directory. Anything
		// else gets only the executable; extra dependencies go in readPaths.
		const bin = dirname(codexPath);
		const release = dirname(bin);
		const isRelease =
			basename(bin) === "bin" && basename(dirname(release)) === "releases";
		paths.push(isRelease ? release : codexPath);
	}
	const gitconfig = join(homedir(), ".gitconfig");
	if (existsSync(gitconfig)) paths.push(gitconfig);
	try {
		paths.push(
			execFileSync("xcode-select", ["-p"], { encoding: "utf8" }).trim(),
		);
	} catch {
		// No developer directory selected: git via Homebrew needs readPaths in config.
	}
	return paths;
}

/**
 * Features that hand the model tools beyond the shell (connected-account apps,
 * plugins, browser and computer use, sub-agents, hooks). Off for reviews, so
 * a caller-supplied focus cannot reach anything outside the repository.
 * Taken from `codex features list` (0.167.0); web search is already disabled
 * for reviews by codex itself.
 */
export const DISABLED_FEATURES = [
	"apps",
	"plugins",
	"remote_plugin",
	"plugin_discovery_prefetch",
	"browser_use",
	"browser_use_external",
	"browser_use_full_cdp_access",
	"in_app_browser",
	"computer_use",
	"image_generation",
	"multi_agent",
	"hooks",
	"skill_search",
	"skill_mcp_dependency_install",
	"tool_suggest",
];

/**
 * A codex permission profile for the review: read the repo (-C) and the macOS
 * platform minimum, nothing else of the user's; /tmp and $TMPDIR denied; no
 * writes anywhere. The built-in read-only sandbox would allow reading every
 * file, including the gateway's secrets.
 */
export function reviewPermissions(readPaths: string[]): string[] {
	const entries = [
		'":minimal"="read"',
		'":workspace_roots"={"."="read"}',
		'":slash_tmp"="deny"',
		'":tmpdir"="deny"',
		...readPaths.map((p) => `${JSON.stringify(p)}="read"`),
	];
	return [
		"-c",
		'default_permissions="keygate_review"',
		"-c",
		`permissions.keygate_review.filesystem={${entries.join(", ")}}`,
	];
}

/**
 * Failure messages codex 0.167.0 prints for quota and rate limits
 * (codex-rs/protocol/src/error.rs). Matched after normalising ’ to '.
 * Exec JSONL carries no typed error, so text is all there is.
 */
const QUOTA_SIGNALS = [
	/^You'?ve hit your usage limit/i,
	/^You hit your spend cap/i,
	/^Your workspace is out of credits/i,
	/^Quota exceeded\. Check your plan/i,
	/^rate limit exceeded:/i,
	/^exceeded retry limit, last status: 429/i,
	/^Selected model is at capacity/i,
];

export const isQuotaFailure = (message: string) =>
	QUOTA_SIGNALS.some((re) => re.test(message.replace(/’/g, "'")));

type Attempt = { ok: true; review: string } | { ok: false; message: string };

const toml = (s: string) => JSON.stringify(s); // a JSON string is a valid TOML basic string

/** SIGTERM, then SIGKILL if the process is still alive after 5 s. */
function terminate(child: ChildProcess): void {
	if (child.exitCode !== null || child.signalCode !== null) return;
	child.kill("SIGTERM");
	const timer = setTimeout(() => child.kill("SIGKILL"), 5000);
	child.once("close", () => clearTimeout(timer));
}

export function openaiReviewAdapter(
	config: OpenAIReviewConfig,
	stateDir: string,
	allowedRoots: () => string[],
): Adapter {
	const running = new Set<ChildProcess>();
	const codex = resolveCodex(config.command);
	const readPaths = [...defaultReadPaths(codex), ...config.readPaths];
	const env = (ctx: CallContext): Record<string, string> => {
		const keep = [
			"HOME",
			"PATH",
			"USER",
			"LOGNAME",
			"LANG",
			"TMPDIR",
			"CODEX_HOME",
		];
		const out = Object.fromEntries(
			keep
				.filter((k) => process.env[k] !== undefined)
				.map((k) => [k, process.env[k] as string]),
		);
		if (config.apiKeySecret) {
			const key = ctx.secret(config.apiKeySecret);
			if (!key) throw new Error(`Secret "${config.apiKeySecret}" is not set.`);
			out.CODEX_API_KEY = key;
		}
		return out;
	};

	/** One `codex exec ... review` run: read-only sandbox, JSONL events, final message to a file. */
	const attempt = async (
		n: number,
		model: string,
		args: Record<string, unknown>,
		ctx: CallContext,
	): Promise<Attempt> => {
		const dir = join(stateDir, "tmp");
		await mkdir(dir, { recursive: true, mode: 0o700 });
		// Opaque name: a model id may contain "/".
		const outFile = join(dir, `${ctx.jobId}-${n}.md`);
		const argv = [
			...config.args,
			"exec",
			// No user config: a sandbox_mode there would silently switch codex back to
			// the legacy full-read sandbox. Auth still comes from CODEX_HOME.
			"--ignore-user-config",
			"--ignore-rules",
			"-C",
			args.repo_path as string,
			...reviewPermissions(readPaths),
			...DISABLED_FEATURES.flatMap((f) => ["--disable", f]),
			"--json",
			"--ephemeral",
			"--output-last-message",
			outFile,
			"--model",
			model,
			// exec review uses review_model when set, else the turn model; pin both.
			"-c",
			`review_model=${toml(model)}`,
			// review --base/--uncommitted conflicts with custom instructions, so focus goes here.
			...(args.focus
				? [
						"-c",
						`developer_instructions=${toml(`Review focus: ${args.focus}`)}`,
					]
				: []),
			"review",
			...(args.uncommitted
				? ["--uncommitted"]
				: ["--base", args.base as string]),
		];
		// An abort during the setup above is not replayed to a later listener.
		if (ctx.signal.aborted) return { ok: false, message: "cancelled" };
		const child = spawn(codex, argv, {
			env: env(ctx),
			stdio: ["ignore", "pipe", "pipe"],
		});
		running.add(child);
		const onAbort = () => terminate(child);
		ctx.signal.addEventListener("abort", onAbort, { once: true });
		const failures: string[] = [];
		let stderr = "";
		child.stderr.on("data", (c: Buffer) => {
			stderr = (stderr + c.toString()).slice(-2000);
		});
		const lines = createInterface({ input: child.stdout });
		lines.on("line", (line) => {
			let ev: { type?: string; message?: string; error?: { message?: string } };
			try {
				ev = JSON.parse(line);
			} catch {
				return;
			}
			if (ev.type === "turn.failed" && ev.error?.message)
				failures.push(ev.error.message);
			// "Reconnecting... n/m" error events are retries in progress, not failures.
			if (
				ev.type === "error" &&
				ev.message &&
				!/^Reconnecting\.\.\./.test(ev.message)
			)
				failures.push(ev.message);
		});
		// Settle only once the process has exited, so a cancelled review never
		// overlaps the next one and its output file is always cleaned up.
		let spawnError: Error | undefined;
		const code = await new Promise<number | null>((resolve) => {
			child.on("error", (err) => {
				spawnError = err;
			});
			child.on("close", resolve);
		});
		running.delete(child);
		ctx.signal.removeEventListener("abort", onAbort);
		try {
			if (code === 0 && existsSync(outFile)) {
				const review = (await readFile(outFile, "utf8")).trim();
				if (review) return { ok: true, review };
			}
			if (ctx.signal.aborted) return { ok: false, message: "cancelled" };
			const message =
				failures.at(-1) ??
				spawnError?.message ??
				(stderr.trim() || `codex exited with code ${code}`);
			return { ok: false, message };
		} finally {
			await unlink(outFile).catch(() => {});
		}
	};

	return {
		id: "openai-review",
		kind: "native",
		maxConcurrent: 1,
		tools: () => [
			{
				name: "openai_review",
				description:
					"Code review of a git repository by the codex CLI in a read-only sandbox. Review either the uncommitted changes or the changes against a base branch. Always runs as a background job.",
				inputSchema: z.object({
					repo_path: z
						.string()
						.describe("Git repository under an allowed root."),
					base: z
						.string()
						.optional()
						.describe("Review changes against this base branch."),
					uncommitted: z
						.boolean()
						.optional()
						.describe("Review staged, unstaged and untracked changes."),
					focus: z
						.string()
						.max(2000)
						.optional()
						.describe("What the review should concentrate on."),
				}),
				metered: true,
				pollIntervalMs: 15_000,
				ttlMs: 7 * 24 * 3_600_000,
				promoteAfterMs: 0,
			},
		],

		/** Daemon shutdown: terminate active reviews and wait for them to exit. */
		async stop() {
			await Promise.all(
				[...running].map(
					(child) =>
						new Promise<void>((resolve) => {
							child.once("close", () => resolve());
							terminate(child);
						}),
				),
			);
		},

		prepare(_tool, args) {
			if ((args.base === undefined) === (args.uncommitted !== true)) {
				throw new InputError(
					"Pass exactly one of base (a branch) or uncommitted: true.",
				);
			}
			const repo = resolveAllowed(args.repo_path as string, allowedRoots());
			if (!existsSync(join(repo, ".git")))
				throw new InputError(`Not a git repository: ${repo}`);
			// A linked worktree's .git is a file pointing at metadata outside the
			// sandbox's read scope, so only plain repositories are accepted.
			if (!statSync(join(repo, ".git")).isDirectory()) {
				throw new InputError(
					`Linked worktrees are not supported; pass the main checkout: ${repo}`,
				);
			}
			return { ...args, repo_path: repo };
		},

		async call(_tool, args, ctx) {
			const [first, next] = config.models;
			if (!first) throw new Error("openai-review: no models configured.");
			const started = Date.now();
			let used = first;
			let result = await attempt(1, first, args, ctx);
			let fallbackFrom: { model: string; error: string } | undefined;
			if (
				!result.ok &&
				next &&
				isQuotaFailure(result.message) &&
				!ctx.signal.aborted
			) {
				fallbackFrom = { model: first, error: result.message };
				used = next;
				result = await attempt(2, next, args, ctx);
			}
			if (!result.ok)
				throw new Error(`codex review failed (${used}): ${result.message}`);
			const meta = {
				model: used,
				...(fallbackFrom ? { fallback_from: fallbackFrom } : {}),
				elapsed_s: Math.round((Date.now() - started) / 1000),
			};
			const out: CallToolResult = {
				content: [
					{ type: "text", text: result.review },
					{ type: "text", text: JSON.stringify(meta) },
				],
			};
			return out;
		},
	};
}
