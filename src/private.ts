import { createHash } from "node:crypto";

/**
 * Replaces private string fields with a length and hash before anything is
 * stored. Paths are dot-separated; a segment that hits an array applies to
 * every element ("items.text" covers items[].text).
 */
export function scrubPrivate(
	value: unknown,
	paths: readonly string[],
): unknown {
	let out = structuredClone(value);
	for (const path of paths) out = scrubPath(out, path.split("."));
	return out;
}

export const marker = (s: string) =>
	`[private: ${s.length} chars, sha256 ${createHash("sha256").update(s).digest("hex").slice(0, 12)}]`;

function scrubPath(v: unknown, parts: string[]): unknown {
	if (Array.isArray(v)) return v.map((x) => scrubPath(x, parts));
	if (!v || typeof v !== "object" || parts.length === 0) return v;
	const [head, ...rest] = parts;
	const o = v as Record<string, unknown>;
	if (!(head in o)) return v;
	if (rest.length === 0) {
		const x = o[head];
		if (typeof x === "string" && !x.startsWith("[private: "))
			o[head] = marker(x);
		return o;
	}
	o[head] = scrubPath(o[head], rest);
	return o;
}
