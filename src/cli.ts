import { mkdirSync } from "node:fs";
import { rotateToken } from "./auth.ts";
import { loadConfig } from "./config.ts";
import { type JobRow, openDb } from "./db.ts";
import { doctor } from "./doctor.ts";
import {
	DAEMON_LABEL,
	daemonPlist,
	install,
	repoDir,
	restart,
	UPDATE_LABEL,
	uninstall,
	updatePlist,
} from "./launchd.ts";
import { describeSecrets, removeSecret, setSecret } from "./secrets.ts";
import { update, waitHealthy } from "./update.ts";
import { addVoice, listVoices, removeVoice, updateVoice } from "./voices.ts";

const usage = `usage:
  keygate secret set|rotate <name>   (value read from stdin)
  keygate secret rm <name>
  keygate secret list
  keygate token rotate               (prints the new token once)
  keygate jobs list
  keygate jobs show <id>
  keygate voice add <name> --file <audio> --lang <en|hu|..> --text "<exact transcript>" [--note "..."]
  keygate voice set <name> [--speed 1.05] [--temperature 0.8] [--note ".."]
  keygate voice list
  keygate voice rm <name>
  keygate youtube auth               (one-time OAuth; needs youtube_client_id and youtube_client_secret)
  keygate google auth                (one-time OAuth for AdMob and Google Ads reports; needs google_client_id/secret)
  keygate project set <name> [--ga4 <id>] [--gsc <sc-domain:..|https://../>] [--admob <pub-..>] [--ads <cid>] [--ads-login <cid>] [--note ".."]
  keygate project list | rm <name>
  keygate ui                         (prints a one-time login link for the local web UI)
  keygate doctor                     (config, keys, providers, daemon, launchd)
  keygate install [--no-update]      (LaunchAgents for the daemon and the hourly updater)
  keygate uninstall
  keygate restart
  keygate update                     (one self-update run; normally run by launchd)`;

async function readStdin(): Promise<string> {
	if (process.stdin.isTTY) process.stderr.write("Enter value, then Ctrl-D: ");
	const chunks: Buffer[] = [];
	for await (const c of process.stdin) chunks.push(c as Buffer);
	return Buffer.concat(chunks).toString("utf8").trim();
}

function fail(message: string): never {
	process.stderr.write(`${message}\n`);
	process.exit(1);
}

const row = (j: JobRow) =>
	`${j.id}  ${j.status.padEnd(9)}  ${new Date(j.created_at).toISOString()}  ${j.tool}${j.status_message ? `  (${j.status_message})` : ""}`;

async function main(argv: string[]): Promise<void> {
	const config = loadConfig();
	mkdirSync(config.stateDir, { recursive: true, mode: 0o700 });
	const [group, cmd, arg] = argv;

	if (group === "secret") {
		if ((cmd === "set" || cmd === "rotate") && arg) {
			const value = await readStdin();
			if (!value) fail("Empty value, nothing stored.");
			setSecret(config.stateDir, arg, value);
			console.log(`${arg}: stored (…${value.slice(-4)})`);
			return;
		}
		if (cmd === "rm" && arg) {
			console.log(
				removeSecret(config.stateDir, arg)
					? `${arg}: removed`
					: `${arg}: not set`,
			);
			return;
		}
		if (cmd === "list") {
			for (const s of describeSecrets(config.stateDir))
				console.log(`${s.name}  set  …${s.last4}  ${s.updatedAt}`);
			return;
		}
	}
	if (group === "token" && cmd === "rotate") {
		console.log(rotateToken(config.stateDir));
		return;
	}
	if (group === "jobs") {
		const db = openDb(config.stateDir);
		if (cmd === "list") {
			const rows = db
				.prepare("SELECT * FROM jobs ORDER BY created_at DESC LIMIT 50")
				.all() as unknown as JobRow[];
			for (const j of rows) console.log(row(j));
			return;
		}
		if (cmd === "show" && arg) {
			const j = db.prepare("SELECT * FROM jobs WHERE id = ?").get(arg) as
				| JobRow
				| undefined;
			if (!j) fail(`Job not found: ${arg}`);
			console.log(
				JSON.stringify(
					{
						...j,
						input_json: JSON.parse(j.input_json),
						result_json: j.result_json && JSON.parse(j.result_json),
					},
					null,
					2,
				),
			);
			return;
		}
	}
	if (group === "voice") {
		const flag = (f: string) => {
			const i = argv.indexOf(`--${f}`);
			return i >= 0 ? argv[i + 1] : undefined;
		};
		if (cmd === "add" && arg) {
			const file = flag("file");
			const lang = flag("lang");
			const text = flag("text");
			if (!file || !lang || !text)
				fail("voice add needs --file, --lang and --text.");
			const v = addVoice(config.stateDir, {
				name: arg,
				lang,
				text,
				source: file,
				note: flag("note"),
			});
			console.log(
				`${v.name}: stored (${v.lang}, sha256 ${v.sha256.slice(0, 12)})`,
			);
			return;
		}
		if (cmd === "set" && arg) {
			const num = (f: string) =>
				flag(f) !== undefined ? Number(flag(f)) : undefined;
			const v = updateVoice(config.stateDir, arg, {
				...(num("speed") !== undefined ? { speed: num("speed") } : {}),
				...(num("temperature") !== undefined
					? { temperature: num("temperature") }
					: {}),
				...(flag("note") ? { note: flag("note") } : {}),
			});
			console.log(
				`${v.name}: speed ${v.speed ?? 1}, temperature ${v.temperature ?? "engine default"}`,
			);
			return;
		}
		if (cmd === "list") {
			for (const v of listVoices(config.stateDir))
				console.log(
					`${v.name.padEnd(20)} ${v.lang.padEnd(4)} speed ${String(v.speed ?? 1).padEnd(5)} ${v.note ?? ""}`,
				);
			return;
		}
		if (cmd === "rm" && arg) {
			console.log(
				removeVoice(config.stateDir, arg)
					? `${arg}: removed`
					: `${arg}: not found`,
			);
			return;
		}
	}
	// One-time OAuth logins. youtube: uploads. google: AdMob and Google Ads reports.
	if ((group === "youtube" || group === "google") && cmd === "auth") {
		const { getSecretValue } = await import("./secrets.ts");
		const { authorize } = await import("./google-auth.ts");
		const prefix = group === "youtube" ? "youtube" : "google";
		const id = getSecretValue(config.stateDir, `${prefix}_client_id`);
		const secret = getSecretValue(config.stateDir, `${prefix}_client_secret`);
		if (!id || !secret)
			fail(
				`Set ${prefix}_client_id and ${prefix}_client_secret first (keygate secret set <name>).`,
			);
		const { YOUTUBE_SCOPE } = await import("./providers/youtube.ts");
		const { REPORT_OAUTH_SCOPES } = await import(
			"./providers/google-reports.ts"
		);
		const yt = config.providers.youtube;
		const refresh = await authorize(
			group === "youtube"
				? {
						clientId: id,
						clientSecret: secret,
						scopes: [YOUTUBE_SCOPE],
						authUrl: yt.authUrl,
						tokenUrl: yt.tokenUrl,
					}
				: { clientId: id, clientSecret: secret, scopes: REPORT_OAUTH_SCOPES },
			(s) => console.log(s),
		);
		setSecret(config.stateDir, `${prefix}_refresh_token`, refresh);
		console.log(`${prefix}_refresh_token: stored`);
		return;
	}
	if (group === "project") {
		const { readProjects, removeProject, setProject } = await import(
			"./projects.ts"
		);
		const flag = (f: string) => {
			const i = argv.indexOf(`--${f}`);
			return i >= 0 ? argv[i + 1] : undefined;
		};
		if (cmd === "set" && arg) {
			const prev = readProjects(config.stateDir)[arg] ?? {};
			const ads = flag("ads") ?? prev.ads?.customerId;
			setProject(config.stateDir, arg, {
				...prev,
				...(flag("ga4") ? { ga4: flag("ga4") } : {}),
				...(flag("gsc") ? { searchConsole: flag("gsc") } : {}),
				...(flag("admob") ? { admob: flag("admob") } : {}),
				...(ads
					? {
							ads: {
								customerId: ads.replace(/-/g, ""),
								...((flag("ads-login") ?? prev.ads?.loginCustomerId)
									? {
											loginCustomerId: (
												flag("ads-login") ?? prev.ads?.loginCustomerId
											)?.replace(/-/g, ""),
										}
									: {}),
							},
						}
					: {}),
				...(flag("note") ? { note: flag("note") } : {}),
			});
			console.log(`${arg}: saved`);
			return;
		}
		if (cmd === "list") {
			for (const [name, p] of Object.entries(readProjects(config.stateDir)))
				console.log(`${name.padEnd(20)} ${JSON.stringify(p)}`);
			return;
		}
		if (cmd === "rm" && arg) {
			console.log(
				removeProject(config.stateDir, arg)
					? `${arg}: removed`
					: `${arg}: not found`,
			);
			return;
		}
	}
	if (group === "ui") {
		const { issueLogin } = await import("./ui/server.ts");
		const token = issueLogin(config.stateDir);
		console.log(
			`Open within 10 minutes (one use): http://127.0.0.1:${config.ui.port}/login?t=${token}`,
		);
		for (const name of config.ui.allowedHosts ?? [])
			console.log(`Or over Tailscale: https://${name}/login?t=${token}`);
		console.log(
			`From another machine: ssh -N -L ${config.ui.port}:127.0.0.1:${config.ui.port} <user>@<host>, then open the same link.`,
		);
		return;
	}
	if (group === "doctor") {
		const checks = await doctor(config);
		const mark = { ok: "ok  ", warn: "warn", fail: "FAIL" } as const;
		for (const c of checks)
			console.log(`${mark[c.level]}  ${c.name.padEnd(18)} ${c.detail}`);
		if (checks.some((c) => c.level === "fail")) process.exit(1);
		return;
	}
	if (group === "install") {
		console.log(
			`daemon:  ${install(DAEMON_LABEL, daemonPlist(config.stateDir), config.stateDir)}`,
		);
		if (cmd !== "--no-update") {
			console.log(
				`updater: ${install(UPDATE_LABEL, updatePlist(config.stateDir), config.stateDir)}`,
			);
			console.log(
				"The updater installs only commits signed by a key in <stateDir>/allowed_signers.",
			);
		}
		return;
	}
	if (group === "uninstall") {
		for (const label of [UPDATE_LABEL, DAEMON_LABEL])
			console.log(
				`${label}: ${uninstall(label) ? "removed" : "not installed"}`,
			);
		return;
	}
	if (group === "restart") {
		restart(DAEMON_LABEL);
		console.log(
			(await waitHealthy(config.port, 30_000))
				? "daemon is up"
				: "daemon did not come up; see logs/daemon.log",
		);
		return;
	}
	if (group === "update") {
		const outcome = await update({
			repo: repoDir(),
			stateDir: config.stateDir,
			db: openDb(config.stateDir),
			install: [
				["pnpm", "install", "--frozen-lockfile"],
				["uv", "sync", "--frozen", "--project", "engines"],
			],
			checks: [
				["pnpm", "check"],
				["pnpm", "test"],
			],
			restart: () => restart(DAEMON_LABEL),
			healthy: () => waitHealthy(config.port),
			log: (line) => console.log(`${new Date().toISOString()} ${line}`),
		});
		console.log(`${new Date().toISOString()} ${outcome}`);
		if (outcome === "rolled-back" || outcome === "refused") process.exit(1);
		return;
	}
	fail(usage);
}

try {
	await main(process.argv.slice(2));
} catch (err) {
	fail(err instanceof Error ? err.message : String(err));
}
