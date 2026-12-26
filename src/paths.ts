import { existsSync, lstatSync, realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, resolve, sep } from "node:path";

export class PathError extends Error {}

const isUnder = (path: string, root: string) =>
	path === root || path.startsWith(root.endsWith(sep) ? root : root + sep);

/** "/Volumes/X/..." -> "/Volumes/X", otherwise undefined. */
function volumeOf(path: string): string | undefined {
	const m = /^\/Volumes\/[^/]+/.exec(path);
	return m?.[0];
}

/** An external volume counts as mounted when its mount point is a different device from "/". */
export function isMounted(volume: string): boolean {
	if (!existsSync(volume)) return false;
	return statSync(volume).dev !== statSync("/").dev;
}

/**
 * Resolves `path` (following symlinks) and requires it to sit under one of the
 * allowed roots. For a path that does not exist yet (an output dir), the
 * nearest existing ancestor is resolved instead. `..` is collapsed first, so it
 * cannot hide behind a missing directory, and a dangling symlink is refused:
 * writing through it would create its target wherever it points.
 */
export function resolveAllowed(
	requested: string,
	roots: readonly string[],
): string {
	if (!isAbsolute(requested))
		throw new PathError(`Path must be absolute: ${requested}`);
	const path = resolve(requested);
	const volume = volumeOf(path);
	if (volume && !isMounted(volume)) {
		throw new PathError(`Volume ${volume} is not mounted.`);
	}
	let existing = path;
	let rest = "";
	while (!existsSync(existing)) {
		if (lstatSync(existing, { throwIfNoEntry: false })?.isSymbolicLink())
			throw new PathError(`Path goes through a broken symlink: ${requested}`);
		const parent = dirname(existing);
		if (parent === existing) break;
		rest = existing.slice(parent.length) + rest;
		existing = parent;
	}
	const real = realpathSync(existing) + rest;
	for (const root of roots) {
		const rootVolume = volumeOf(root);
		if (rootVolume && !isMounted(rootVolume)) continue;
		if (!existsSync(root)) continue;
		if (isUnder(real, realpathSync(root))) return real;
	}
	throw new PathError(`Path is outside the allowed roots: ${requested}`);
}
