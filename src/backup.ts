import { execFileSync } from "node:child_process";

/**
 * Excludes a path from Time Machine (sticky, follows the item). `tmutil
 * addexclusion` takes ~10 s, so it only runs when the path is not excluded yet.
 * Failures are ignored: the file's own permissions still protect it.
 */
export function excludeFromBackup(path: string): void {
	try {
		const state = execFileSync("tmutil", ["isexcluded", path], {
			encoding: "utf8",
		});
		if (state.includes("[Excluded]")) return;
		execFileSync("tmutil", ["addexclusion", path], { stdio: "ignore" });
	} catch {
		// tmutil unavailable or refused.
	}
}
