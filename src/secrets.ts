import {
	chmodSync,
	existsSync,
	readFileSync,
	renameSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { excludeFromBackup } from "./backup.ts";

interface Entry {
	value: string;
	updatedAt: string;
}
type Store = Record<string, Entry>;

const fileOf = (stateDir: string) => join(stateDir, "secrets.json");

function read(stateDir: string): Store {
	const file = fileOf(stateDir);
	if (!existsSync(file)) return {};
	return JSON.parse(readFileSync(file, "utf8")) as Store;
}

function write(stateDir: string, store: Store): void {
	const file = fileOf(stateDir);
	const tmp = `${file}.tmp`;
	writeFileSync(tmp, JSON.stringify(store, null, 2), { mode: 0o600 });
	chmodSync(tmp, 0o600);
	renameSync(tmp, file);
	// Keep secrets out of Time Machine.
	excludeFromBackup(file);
}

/** CLI only. */
export function setSecret(stateDir: string, name: string, value: string): void {
	const store = read(stateDir);
	store[name] = { value, updatedAt: new Date().toISOString() };
	write(stateDir, store);
}

/** CLI only. Returns false when nothing was stored under that name. */
export function removeSecret(stateDir: string, name: string): boolean {
	const store = read(stateDir);
	if (!(name in store)) return false;
	delete store[name];
	write(stateDir, store);
	return true;
}

/** CLI only: reads one value for a local OAuth exchange; never printed. */
export function getSecretValue(
	stateDir: string,
	name: string,
): string | undefined {
	return read(stateDir)[name]?.value;
}

/** CLI only: never exposes a value, only the last 4 characters. */
export function describeSecrets(
	stateDir: string,
): { name: string; last4: string; updatedAt: string }[] {
	return Object.entries(read(stateDir)).map(([name, e]) => ({
		name,
		last4: e.value.slice(-4),
		updatedAt: e.updatedAt,
	}));
}

/**
 * Daemon-side read at call time. The file is re-read when it changes, so a
 * CLI rotation takes effect without a restart.
 */
export class SecretResolver {
	private mtime = -1;
	private store: Store = {};
	private readonly stateDir: string;
	constructor(stateDir: string) {
		this.stateDir = stateDir;
	}

	private refresh(): void {
		const file = fileOf(this.stateDir);
		const mtime = existsSync(file) ? statSync(file).mtimeMs : 0;
		if (mtime !== this.mtime) {
			this.store = read(this.stateDir);
			this.mtime = mtime;
		}
	}

	get(name: string): string | undefined {
		this.refresh();
		return this.store[name]?.value;
	}

	values(): string[] {
		this.refresh();
		return Object.values(this.store).map((e) => e.value);
	}
}
