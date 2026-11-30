/**
 * Voice references for cloning (personal biometric data). Stored only in the
 * state dir (0700, excluded from Time Machine), never in the repository.
 * Tools refer to voices by name; file paths never leave the gateway.
 */

import { createHash } from "node:crypto";
import {
	chmodSync,
	copyFileSync,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { extname, join } from "node:path";
import { excludeFromBackup } from "./backup.ts";

export interface Voice {
	name: string;
	/** BCP-47-ish language of the reference, e.g. "en", "hu". */
	lang: string;
	/** Exact transcript of the reference clip; improves cloning fidelity. */
	text: string;
	/** Absolute path of the stored reference (inside the state dir). */
	file: string;
	sha256: string;
	addedAt: string;
	note?: string;
	/** Default tempo for this voice (1 = as generated; 1.05 = 5% faster, pitch kept). */
	speed?: number;
	/** Default sampling temperature for this voice (engine default when unset). */
	temperature?: number;
}

const NAME = /^[a-z0-9][a-z0-9_-]{0,39}$/;
const AUDIO = new Set([".wav", ".flac", ".mp3", ".m4a", ".aiff"]);

export const voicesDir = (stateDir: string) => join(stateDir, "voices");

export function addVoice(
	stateDir: string,
	v: {
		name: string;
		lang: string;
		text: string;
		source: string;
		note?: string;
	},
): Voice {
	if (!NAME.test(v.name))
		throw new Error("Voice name: lowercase letters, digits, - and _ (max 40).");
	const ext = extname(v.source).toLowerCase();
	if (!AUDIO.has(ext))
		throw new Error(
			`Unsupported audio type ${ext}; use ${[...AUDIO].join(" ")}.`,
		);
	if (!existsSync(v.source)) throw new Error(`File not found: ${v.source}`);
	const root = voicesDir(stateDir);
	mkdirSync(root, { recursive: true, mode: 0o700 });
	excludeFromBackup(root);
	const dir = join(root, v.name);
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	const file = join(dir, `ref${ext}`);
	copyFileSync(v.source, file);
	chmodSync(file, 0o600);
	const voice: Voice = {
		name: v.name,
		lang: v.lang,
		text: v.text.trim(),
		file,
		sha256: createHash("sha256").update(readFileSync(file)).digest("hex"),
		addedAt: new Date().toISOString(),
		...(v.note ? { note: v.note } : {}),
	};
	writeFileSync(join(dir, "meta.json"), JSON.stringify(voice, null, 2), {
		mode: 0o600,
	});
	return voice;
}

export function getVoice(stateDir: string, name: string): Voice | undefined {
	if (!NAME.test(name)) return undefined;
	const meta = join(voicesDir(stateDir), name, "meta.json");
	return existsSync(meta)
		? (JSON.parse(readFileSync(meta, "utf8")) as Voice)
		: undefined;
}

export function listVoices(stateDir: string): Voice[] {
	const root = voicesDir(stateDir);
	if (!existsSync(root)) return [];
	return readdirSync(root)
		.map((n) => getVoice(stateDir, n))
		.filter((v): v is Voice => v !== undefined);
}

/** Updates a voice's defaults (tempo, temperature, note) without touching the reference. */
export function updateVoice(
	stateDir: string,
	name: string,
	patch: { speed?: number; temperature?: number; note?: string },
): Voice {
	const v = getVoice(stateDir, name);
	if (!v) throw new Error(`Unknown voice: ${name}`);
	if (patch.speed !== undefined && !(patch.speed >= 0.7 && patch.speed <= 1.5))
		throw new Error("speed: 0.7 to 1.5.");
	if (
		patch.temperature !== undefined &&
		!(patch.temperature >= 0 && patch.temperature <= 2)
	) {
		throw new Error("temperature: 0 to 2.");
	}
	const next = { ...v, ...patch };
	writeFileSync(
		join(voicesDir(stateDir), name, "meta.json"),
		JSON.stringify(next, null, 2),
		{ mode: 0o600 },
	);
	return next;
}

export function removeVoice(stateDir: string, name: string): boolean {
	if (!getVoice(stateDir, name)) return false;
	rmSync(join(voicesDir(stateDir), name), { recursive: true, force: true });
	return true;
}
