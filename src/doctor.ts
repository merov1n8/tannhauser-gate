import { spawnSync } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { join } from "node:path";
import type { Config } from "./config.ts";
import {
	DAEMON_LABEL,
	status as launchdStatus,
	repoDir,
	servicePath,
	UPDATE_LABEL,
} from "./launchd.ts";
import { isMounted } from "./paths.ts";
import { resolveCodex } from "./providers/openai-review.ts";
import { SecretResolver } from "./secrets.ts";
import { listVoices } from "./voices.ts";

type Level = "ok" | "warn" | "fail";
export interface Check {
	level: Level;
	name: string;
	detail: string;
}

const mode = (p: string) =>
	(statSync(p).mode & 0o777).toString(8).padStart(3, "0");

/**
 * Runs a command with the PATH the launchd jobs get, so the checks reflect the
 * installed service rather than this shell. Returns stdout+stderr on exit 0.
 */
const run = (cmd: string, args: string[], env: Record<string, string> = {}) => {
	const r = spawnSync(cmd, args, {
		encoding: "utf8",
		timeout: 15_000,
		env: { ...process.env, PATH: servicePath(), ...env },
	});
	return r.status === 0 ? `${r.stdout}${r.stderr}`.trim() : undefined;
};

async function reachable(
	url: string,
	init?: RequestInit,
): Promise<number | string> {
	try {
		const res = await fetch(url, {
			...init,
			signal: AbortSignal.timeout(5000),
		});
		return res.status;
	} catch (err) {
		return err instanceof Error ? err.message : String(err);
	}
}

/** Read-only health checks. Never prints a secret value. */
export async function doctor(config: Config): Promise<Check[]> {
	const out: Check[] = [];
	const add = (level: Level, name: string, detail: string) =>
		out.push({ level, name, detail });
	const { stateDir } = config;
	const secrets = new SecretResolver(stateDir);

	// State and files
	if (!existsSync(stateDir))
		add("fail", "state dir", `${stateDir} does not exist`);
	else
		add(
			mode(stateDir) === "700" ? "ok" : "fail",
			"state dir",
			`${stateDir} (mode ${mode(stateDir)})`,
		);
	const secretsFile = join(stateDir, "secrets.json");
	if (existsSync(secretsFile)) {
		add(
			mode(secretsFile) === "600" ? "ok" : "fail",
			"secrets file",
			`mode ${mode(secretsFile)}`,
		);
		const tm = run("tmutil", ["isexcluded", secretsFile]) ?? "";
		add(
			tm.includes("[Excluded]") ? "ok" : "warn",
			"backup exclusion",
			tm.includes("[Excluded]")
				? "excluded from Time Machine"
				: "not excluded from Time Machine",
		);
	} else add("warn", "secrets file", "none yet (keygate secret set <name>)");
	add(
		existsSync(join(stateDir, "token.sha256")) ? "ok" : "fail",
		"client token",
		existsSync(join(stateDir, "token.sha256"))
			? "set"
			: "missing (keygate token rotate)",
	);

	// Allowed roots
	if (config.allowedRoots.length === 0)
		add(
			"warn",
			"allowed roots",
			"none configured: tools with file paths will refuse every path",
		);
	for (const root of config.allowedRoots) {
		const volume = /^\/Volumes\/[^/]+/.exec(root)?.[0];
		if (volume && !isMounted(volume))
			add("warn", "allowed root", `${root}: volume not mounted`);
		else
			add(
				existsSync(root) ? "ok" : "warn",
				"allowed root",
				`${root}${existsSync(root) ? "" : ": missing"}`,
			);
	}

	// Providers
	const p = config.providers;
	const needSecret = (name: string, provider: string) => {
		if (secrets.get(name)) add("ok", `${provider} key`, "set");
		else add("fail", `${provider} key`, `missing (keygate secret set ${name})`);
	};
	if (p.ollama.enabled) {
		const r = await reachable(`${p.ollama.url}/api/tags`);
		add(
			r === 200 ? "ok" : "fail",
			"ollama",
			r === 200 ? `${p.ollama.url} reachable` : `${p.ollama.url}: ${r}`,
		);
	}
	if (p.elevenlabs.enabled) {
		needSecret("elevenlabs", "elevenlabs");
		const key = secrets.get("elevenlabs");
		if (key) {
			const r = await reachable(`${p.elevenlabs.baseUrl}/v1/models`, {
				headers: { "xi-api-key": key },
			});
			add(
				r === 200 ? "ok" : "fail",
				"elevenlabs api",
				r === 200 ? "key accepted" : `HTTP/error: ${r}`,
			);
		}
	}
	if (p.meshy.enabled) {
		needSecret("meshy", "meshy");
		const cmd = run("/bin/sh", ["-c", `command -v ${p.meshy.command}`]);
		add(
			cmd ? "ok" : "fail",
			"meshy launcher",
			cmd ?? `${p.meshy.command} not on PATH`,
		);
	}
	if (p.openaiReview.enabled) {
		const codex = resolveCodex(p.openaiReview.command);
		const version = run(codex, ["--version"]);
		add(
			version ? "ok" : "fail",
			"codex",
			version
				? `${version} at ${codex}`
				: `${p.openaiReview.command} not runnable`,
		);
		if (p.openaiReview.apiKeySecret)
			needSecret(p.openaiReview.apiKeySecret, "codex");
		else {
			const login = run(codex, ["login", "status"]);
			add(
				login ? "ok" : "fail",
				"codex login",
				login ?? "not logged in (codex login)",
			);
		}
	}
	if (p.localTts.enabled) {
		const r = await reachable(p.localTts.url, { method: "HEAD" });
		add(
			typeof r === "number" ? "ok" : "fail",
			"local-tts",
			typeof r === "number"
				? `${p.localTts.url} answers`
				: `${p.localTts.url}: ${r}`,
		);
	}

	if (p.fal.enabled) needSecret("fal", "fal");
	if (p.googleReports.enabled) {
		const { readProjects } = await import("./projects.ts");
		const n = Object.keys(readProjects(stateDir)).length;
		add(
			secrets.get("google_service_account") ? "ok" : "warn",
			"google (GA4, GSC)",
			secrets.get("google_service_account")
				? "service account set"
				: "google_service_account not set",
		);
		const oauth = [
			"google_client_id",
			"google_client_secret",
			"google_refresh_token",
		].every((k) => secrets.get(k));
		add(
			oauth ? "ok" : "warn",
			"google (AdMob, Ads)",
			oauth ? "authorized" : "not authorized (keygate google auth)",
		);
		add("ok", "report projects", `${n} configured`);
	}
	if (p.youtube.enabled) {
		const ok = [
			"youtube_client_id",
			"youtube_client_secret",
			"youtube_refresh_token",
		].every((n) => secrets.get(n));
		add(
			ok ? "ok" : "warn",
			"youtube",
			ok
				? `authorized (public uploads ${p.youtube.allowPublic ? "allowed" : "off"})`
				: "not authorized (keygate youtube auth)",
		);
	}
	if (p.localAudio.enabled) {
		const uv = run("/bin/sh", ["-c", `command -v ${p.localAudio.uv}`]);
		add(uv ? "ok" : "fail", "uv", uv ?? `${p.localAudio.uv} not on PATH`);
		const venv = join(repoDir(), "engines", ".venv");
		add(
			existsSync(venv) ? "ok" : "fail",
			"audio engines",
			existsSync(venv)
				? "installed"
				: "missing (uv sync --frozen --project engines)",
		);
		add("ok", "voices", `${listVoices(stateDir).length} registered`);
	}
	if (p.render.enabled || p.localAudio.enabled) {
		const ff = run("/bin/sh", ["-c", "command -v ffmpeg"]);
		add(
			ff ? "ok" : "warn",
			"ffmpeg",
			ff ?? "not on PATH (brew install ffmpeg)",
		);
	}
	if (p.render.enabled) {
		const chrome = run(
			join(repoDir(), "node_modules", ".bin", "hyperframes"),
			["browser", "path"],
			{
				HYPERFRAMES_NO_TELEMETRY: "1",
				HYPERFRAMES_NO_UPDATE_CHECK: "1",
				HYPERFRAMES_NO_AUTO_INSTALL: "1",
				DO_NOT_TRACK: "1",
			},
		);
		const path = chrome?.split("\n").at(-1);
		add(
			path && existsSync(path) ? "ok" : "fail",
			"render browser",
			path && existsSync(path)
				? "chrome-headless-shell ready"
				: "missing (node_modules/.bin/hyperframes browser ensure)",
		);
	}

	if (config.ui.enabled && config.ui.allowedHosts?.length) {
		// The macOS app ships its CLI inside the bundle; the open-source build puts it on PATH.
		const cli = run("/bin/sh", [
			"-c",
			"command -v tailscale || ls /Applications/Tailscale.app/Contents/MacOS/Tailscale",
		]);
		const status = cli
			? run(cli.split("\n")[0], ["serve", "status"])
			: undefined;
		const target = `127.0.0.1:${config.ui.port}`;
		if (!cli) add("warn", "tailscale serve", "tailscale CLI not found");
		else if (!status?.includes(target))
			add(
				"warn",
				"tailscale serve",
				`no serve entry for ${target} (tailscale serve --bg ${config.ui.port})`,
			);
		else
			add(
				"ok",
				"tailscale serve",
				`serving ${target} on ${config.ui.allowedHosts.join(", ")}`,
			);
		if (config.ui.tailscaleLogins?.length) {
			const at = `${config.ui.allowedHosts[0]}:${config.ui.loginPort ?? config.ui.port + 1}`;
			// This machine is always refused, so 403 means the listener works.
			const r = await reachable(`https://${at}/`);
			add(
				r === 403 ? "ok" : "warn",
				"tailscale login",
				r === 403
					? `listening; no link needed for ${config.ui.tailscaleLogins.join(", ")}`
					: `${at} not answering (${r}); login links still work`,
			);
		}
	}

	// Service
	const r = await reachable(`http://127.0.0.1:${config.port}/mcp`, {
		method: "POST",
	});
	add(
		r === 401 ? "ok" : "warn",
		"daemon",
		r === 401
			? `listening on 127.0.0.1:${config.port}`
			: `not answering on 127.0.0.1:${config.port}`,
	);
	add("ok", "launchd daemon", launchdStatus(DAEMON_LABEL));
	add("ok", "launchd updater", launchdStatus(UPDATE_LABEL));
	return out;
}
