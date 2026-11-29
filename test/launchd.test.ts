import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { daemonPlist, servicePath, updatePlist } from "../src/launchd.ts";
import { tmp } from "./helpers.ts";

describe("launchd plists", () => {
	it("render valid plists with a stable PATH and the state dir", () => {
		const dir = tmp("plist");
		for (const [name, body] of [
			["daemon", daemonPlist("/x/state & co")],
			["update", updatePlist("/x/state & co")],
		]) {
			const f = join(dir, `${name}.plist`);
			writeFileSync(f, body);
			expect(() =>
				execFileSync("plutil", ["-lint", f], { stdio: "ignore" }),
			).not.toThrow();
			expect(body).toContain("<string>/x/state &amp; co</string>");
		}
		expect(daemonPlist("/s")).toContain("<key>KeepAlive</key><true/>");
		expect(updatePlist("/s")).toContain(
			"<key>StartInterval</key><integer>3600</integer>",
		);
		expect(servicePath()).not.toMatch(/multishell/);
	});
});
