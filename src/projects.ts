/**
 * Named projects for read-only reporting: each maps to the Google properties it
 * may read. Tools take a project name and can only query what it lists.
 * Stored in <stateDir>/projects.json (0600); edited by the CLI or the local UI.
 */
import {
	chmodSync,
	existsSync,
	readFileSync,
	renameSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";

export interface Project {
	/** GA4 property id, digits only (e.g. "123456789"). */
	ga4?: string;
	/** Search Console property: "sc-domain:example.com" or a URL prefix "https://example.com/". */
	searchConsole?: string;
	/** AdMob publisher id, e.g. "pub-1234567890123456". */
	admob?: string;
	/** Google Ads customer id (digits) and optional manager (login) customer id. */
	ads?: { customerId: string; loginCustomerId?: string };
	note?: string;
}

const NAME = /^[a-z0-9][a-z0-9_-]{0,39}$/;
const file = (stateDir: string) => join(stateDir, "projects.json");

export function readProjects(stateDir: string): Record<string, Project> {
	const f = file(stateDir);
	return existsSync(f)
		? (JSON.parse(readFileSync(f, "utf8")) as Record<string, Project>)
		: {};
}

function write(stateDir: string, all: Record<string, Project>): void {
	const f = file(stateDir);
	writeFileSync(`${f}.tmp`, JSON.stringify(all, null, 2), { mode: 0o600 });
	chmodSync(`${f}.tmp`, 0o600);
	renameSync(`${f}.tmp`, f);
}

/** Validates ids so a typo fails here, not as a confusing API error later. */
export function validateProject(p: Project): void {
	if (p.ga4 !== undefined && !/^\d{5,15}$/.test(p.ga4))
		throw new Error("ga4: the numeric GA4 property id.");
	if (
		p.searchConsole !== undefined &&
		!/^(sc-domain:[a-z0-9.-]+|https?:\/\/\S+\/)$/i.test(p.searchConsole)
	) {
		throw new Error(
			'searchConsole: "sc-domain:example.com" or a URL prefix ending in "/".',
		);
	}
	if (p.admob !== undefined && !/^pub-\d{10,20}$/.test(p.admob))
		throw new Error("admob: a publisher id like pub-1234567890123456.");
	if (p.ads !== undefined) {
		if (!/^\d{10}$/.test(p.ads.customerId))
			throw new Error("ads.customerId: 10 digits, no dashes.");
		if (
			p.ads.loginCustomerId !== undefined &&
			!/^\d{10}$/.test(p.ads.loginCustomerId)
		) {
			throw new Error("ads.loginCustomerId: 10 digits, no dashes.");
		}
	}
}

export function setProject(stateDir: string, name: string, p: Project): void {
	if (!NAME.test(name))
		throw new Error(
			"Project name: lowercase letters, digits, - and _ (max 40).",
		);
	validateProject(p);
	const all = readProjects(stateDir);
	all[name] = p;
	write(stateDir, all);
}

export function removeProject(stateDir: string, name: string): boolean {
	const all = readProjects(stateDir);
	if (!(name in all)) return false;
	delete all[name];
	write(stateDir, all);
	return true;
}

export function getProject(
	stateDir: string,
	name: string,
): Project | undefined {
	return readProjects(stateDir)[name];
}
