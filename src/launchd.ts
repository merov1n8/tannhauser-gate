import { execFileSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	realpathSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

export const DAEMON_LABEL = "dev.keygate.daemon";
export const UPDATE_LABEL = "dev.keygate.update";

/** The repository checkout this code runs from. */
export const repoDir = () => resolve(import.meta.dirname, "..");

export const plistPath = (label: string) =>
	join(homedir(), "Library", "LaunchAgents", `${label}.plist`);

const xml = (s: string) =>
	s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** PATH for launchd jobs: launchd starts with a minimal PATH, so name the usual tool dirs. */
export function servicePath(): string {
	const dirs = [
		// The real node dir (not a per-shell fnm/nvm shim dir); pnpm and npx live there too.
		dirname(realpathSync(process.execPath)),
		join(homedir(), ".local", "bin"),
		"/opt/homebrew/bin",
		"/usr/local/bin",
		"/usr/bin",
		"/bin",
		"/usr/sbin",
		"/sbin",
	];
	return [...new Set(dirs)].join(":");
}

export interface PlistOptions {
	label: string;
	args: string[];
	stateDir: string;
	logName: string;
	/** Keep running (daemon) or run every N seconds (updater). */
	keepAlive?: boolean;
	intervalS?: number;
}

export function renderPlist(o: PlistOptions): string {
	const env: Record<string, string> = {
		PATH: servicePath(),
		KEYGATE_STATE_DIR: o.stateDir,
	};
	const log = join(o.stateDir, "logs", o.logName);
	return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>Label</key><string>${xml(o.label)}</string>
	<key>ProgramArguments</key>
	<array>
${o.args.map((a) => `		<string>${xml(a)}</string>`).join("\n")}
	</array>
	<key>WorkingDirectory</key><string>${xml(repoDir())}</string>
	<key>EnvironmentVariables</key>
	<dict>
${Object.entries(env)
	.map(([k, v]) => `		<key>${xml(k)}</key><string>${xml(v)}</string>`)
	.join("\n")}
	</dict>
	<key>StandardOutPath</key><string>${xml(log)}</string>
	<key>StandardErrorPath</key><string>${xml(log)}</string>
${o.keepAlive ? "\t<key>RunAtLoad</key><true/>\n\t<key>KeepAlive</key><true/>\n\t<key>ThrottleInterval</key><integer>10</integer>" : ""}${o.intervalS ? `\t<key>StartInterval</key><integer>${o.intervalS}</integer>` : ""}
</dict>
</plist>
`;
}

const node = (script: string, ...rest: string[]) => [
	realpathSync(process.execPath),
	"--disable-warning=ExperimentalWarning",
	join(repoDir(), "src", script),
	...rest,
];

export const daemonPlist = (stateDir: string) =>
	renderPlist({
		label: DAEMON_LABEL,
		args: node("daemon.ts"),
		stateDir,
		logName: "daemon.log",
		keepAlive: true,
	});

export const updatePlist = (stateDir: string) =>
	renderPlist({
		label: UPDATE_LABEL,
		args: node("cli.ts", "update"),
		stateDir,
		logName: "update.log",
		intervalS: 3600,
	});

const domain = () => `gui/${process.getuid?.()}`;

function launchctl(args: string[], allowFail = false): string {
	try {
		return execFileSync("launchctl", args, {
			encoding: "utf8",
			stdio: ["ignore", "pipe", "pipe"],
		});
	} catch (err) {
		if (allowFail) return "";
		throw err;
	}
}

/** Writes the plist and (re)loads the job in the user's GUI domain. */
export function install(
	label: string,
	plist: string,
	stateDir: string,
): string {
	mkdirSync(join(stateDir, "logs"), { recursive: true, mode: 0o700 });
	const path = plistPath(label);
	mkdirSync(dirname(path), { recursive: true });
	uninstall(label); // unload any previous version first
	writeFileSync(path, plist, { mode: 0o644 });
	execFileSync("plutil", ["-lint", path], { stdio: "ignore" });
	launchctl(["bootstrap", domain(), path]);
	return path;
}

/** Unloads the job (bootout is asynchronous, so wait until it is gone) and removes the plist. */
export function uninstall(label: string): boolean {
	launchctl(["bootout", `${domain()}/${label}`], true);
	const pause = new Int32Array(new SharedArrayBuffer(4));
	for (let i = 0; i < 50 && status(label) !== "not loaded"; i++)
		Atomics.wait(pause, 0, 0, 200);
	const path = plistPath(label);
	if (!existsSync(path)) return false;
	unlinkSync(path);
	return true;
}

export function restart(label: string): void {
	launchctl(["kickstart", "-k", `${domain()}/${label}`]);
}

/** "running (pid N)", "loaded, not running", or "not loaded". */
export function status(label: string): string {
	const out = launchctl(["print", `${domain()}/${label}`], true);
	if (!out) return "not loaded";
	const pid = /\bpid = (\d+)/.exec(out)?.[1];
	return pid ? `running (pid ${pid})` : "loaded, not running";
}
