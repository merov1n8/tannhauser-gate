import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { renderAdapter } from "../src/providers/render.ts";
import { type Harness, harness, testConfig, textOf, tmp } from "./helpers.ts";

let h: Harness | undefined;
afterEach(async () => {
	await h?.close();
	h = undefined;
});

async function setup() {
	const root = tmp("render-root");
	cpSync(join(import.meta.dirname, "fixtures", "scene"), join(root, "scene"), {
		recursive: true,
	});
	h = await harness(testConfig(undefined, { promoteAfterMs: 60_000 }), [
		renderAdapter(process.cwd(), () => [root]),
	]);
	return { root, client: h.client };
}

const chrome = (() => {
	try {
		const p = execFileSync(
			join(process.cwd(), "node_modules", ".bin", "hyperframes"),
			["browser", "path"],
			{
				encoding: "utf8",
				env: {
					...process.env,
					HYPERFRAMES_NO_TELEMETRY: "1",
					HYPERFRAMES_NO_UPDATE_CHECK: "1",
					HYPERFRAMES_NO_AUTO_INSTALL: "1",
				},
				stdio: ["ignore", "pipe", "ignore"],
			},
		)
			.trim()
			.split("\n")
			.at(-1);
		return p && existsSync(p);
	} catch {
		return false;
	}
})();

describe("render adapter", () => {
	it("lints a scene without a browser", async () => {
		const { root, client } = await setup();
		const r = await client.callTool({
			name: "video_lint",
			arguments: { scene_dir: join(root, "scene") },
		});
		expect(JSON.parse(textOf(r)).errorCount).toBe(0);
	});

	it("refuses scenes outside the roots, directories without index.html, and existing outputs", async () => {
		const { root, client } = await setup();
		const outside = await client.callTool({
			name: "video_lint",
			arguments: { scene_dir: "/etc" },
		});
		expect(textOf(outside)).toMatch(/outside the allowed roots/);
		mkdirSync(join(root, "empty"));
		const empty = await client.callTool({
			name: "video_lint",
			arguments: { scene_dir: join(root, "empty") },
		});
		expect(textOf(empty)).toMatch(/No index.html/);
		writeFileSync(join(root, "taken.mp4"), "old");
		const taken = await client.callTool({
			name: "video_render",
			arguments: {
				scene_dir: join(root, "scene"),
				output_dir: root,
				file_name: "taken",
			},
		});
		expect(textOf(taken)).toMatch(/already exists/);
	});

	it.skipIf(!chrome)(
		"renders a scene to MP4",
		async () => {
			const { root, client } = await setup();
			const r = await client.callTool({
				name: "video_render",
				arguments: {
					scene_dir: join(root, "scene"),
					output_dir: join(root, "out"),
					file_name: "s",
					quality: "draft",
				},
			});
			const out = JSON.parse(textOf(r));
			expect(out.path).toBe(join(root, "out", "s.mp4"));
			expect(out.bytes).toBeGreaterThan(1000);
		},
		60_000,
	);
});
