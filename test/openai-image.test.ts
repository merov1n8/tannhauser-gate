import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { openaiImageAdapter } from "../src/providers/openai-image.ts";
import { type Harness, harness, testConfig, textOf, tmp } from "./helpers.ts";

let h: Harness | undefined;
const savedHome = process.env.CODEX_HOME;
afterEach(async () => {
	await h?.close();
	h = undefined;
	process.env.CODEX_HOME = savedHome;
});

async function setup() {
	const root = tmp("img-root");
	const bin = tmp("img-bin");
	const log = join(bin, "argv.jsonl");
	process.env.CODEX_HOME = tmp("codex-home");
	const codex = join(bin, "codex");
	writeFileSync(
		codex,
		`#!/bin/sh\nexec "${process.execPath}" --disable-warning=ExperimentalWarning "${join(import.meta.dirname, "fixtures", "fake-codex-image.ts")}" "$@" --log=${log}\n`,
	);
	chmodSync(codex, 0o755);
	h = await harness(testConfig(), [
		openaiImageAdapter({ enabled: true, command: codex, model: "m" }, () => [
			root,
		]),
	]);
	const run = async (args: Record<string, unknown>) => {
		const first = await h?.client.callTool({
			name: "openai_image",
			arguments: args,
		});
		const t = textOf(first);
		if (!t.includes('"job_id"')) return first;
		return h?.client.callTool({
			name: "job_status",
			arguments: { job_id: JSON.parse(t).job_id, wait_seconds: 10 },
		});
	};
	const argv = () =>
		JSON.parse(
			readFileSync(log, "utf8").trim().split("\n").at(-1) as string,
		) as string[];
	return { root, run, argv };
}

describe("openai image adapter", () => {
	it("copies the image codex saved for this thread into output_dir", async () => {
		const { root, run, argv } = await setup();
		const r = await run({
			prompt: "a lighthouse",
			output_dir: join(root, "out"),
			file_name: "lh",
		});
		expect(JSON.parse(textOf(r)).path).toBe(join(root, "out", "lh.png"));
		expect(readFileSync(join(root, "out", "lh.png"), "utf8")).toBe("PNGDATA");
		const a = argv().join(" ");
		expect(a).toContain("--ignore-user-config");
		expect(a).toContain("--disable apps");
		expect(a).not.toContain("--disable image_generation");
	});

	it("reports a codex failure and refuses outside inputs and existing outputs", async () => {
		const { root, run } = await setup();
		const failed = await run({ prompt: "NOIMAGE", output_dir: root });
		expect((failed as { isError?: boolean }).isError).toBe(true);
		expect(textOf(failed)).toMatch(/not available on this plan/);
		const outside = await run({
			prompt: "x",
			input_images: ["/etc/hosts"],
			output_dir: root,
		});
		expect(textOf(outside)).toMatch(/outside the allowed roots/);
		writeFileSync(join(root, "taken.png"), "old");
		const taken = await run({
			prompt: "x",
			output_dir: root,
			file_name: "taken",
		});
		expect(textOf(taken)).toMatch(/already exists/);
		expect(existsSync(join(root, "taken.png"))).toBe(true);
	});
});
