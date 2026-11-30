import { chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildInstructions, INSTRUCTIONS_LIMIT } from "../src/instructions.ts";
import { localAudioAdapter } from "../src/providers/local-audio.ts";
import { type Harness, harness, testConfig, tmp } from "./helpers.ts";

let h: Harness | undefined;
afterEach(async () => {
	await h?.close();
	h = undefined;
});

async function rpc(method: string, params: Record<string, unknown> = {}) {
	if (!h) throw new Error("no harness");
	const res = await fetch(h.url, {
		method: "POST",
		headers: {
			"content-type": "application/json",
			accept: "application/json, text/event-stream",
			authorization: `Bearer ${h.token}`,
			"mcp-protocol-version": "2026-07-28",
			"mcp-method": method,
			...(typeof params.uri === "string" ? { "mcp-name": params.uri } : {}),
		},
		body: JSON.stringify({
			jsonrpc: "2.0",
			id: 1,
			method,
			params: {
				...params,
				_meta: {
					"io.modelcontextprotocol/protocolVersion": "2026-07-28",
					"io.modelcontextprotocol/clientInfo": { name: "t", version: "0" },
					"io.modelcontextprotocol/clientCapabilities": {
						extensions: { "io.modelcontextprotocol/skills": {} },
					},
				},
			},
		}),
	});
	const body = await res.text();
	const line = body.startsWith("{")
		? body
		: (body
				.split("\n")
				.filter((l) => l.startsWith("data:"))
				.pop()
				?.slice(5) ?? "{}");
	return JSON.parse(line) as {
		result?: Record<string, unknown>;
		error?: { message: string };
	};
}

async function setup() {
	const cfg = testConfig(undefined, { allowedRoots: ["/tmp/roots-a"] });
	const bin = tmp("sk-bin");
	const uv = join(bin, "uv");
	writeFileSync(uv, "#!/bin/sh\nexit 1\n");
	chmodSync(uv, 0o755);
	const audio = localAudioAdapter(
		{ enabled: true, uv, models: { qwen3: "q", higgs: "h", whisper: "w" } },
		cfg.stateDir,
		process.cwd(),
		() => [],
	);
	h = await harness(cfg, [audio]);
}

describe("server instructions and skills", () => {
	it("describes only the enabled tools, within the client limit", async () => {
		await setup();
		const r = await rpc("server/discover");
		const text = String(r.result?.instructions ?? "");
		expect(text).toContain("tts_read");
		expect(text).toContain("/tmp/roots-a");
		expect(text).not.toContain("fal_run"); // fal not enabled here
		expect(text).toContain("keygate:local-audio");
		const all = buildInstructions(
			[
				"tts_speak",
				"voices_list",
				"transcribe",
				"elevenlabs_text_to_speech",
				"video_render",
				"openai_image",
				"fal_run",
				"meshy_text_to_3d",
				"ollama_generate",
				"openai_review",
				"youtube_upload",
				"ga4_report",
			],
			["/a/very/long/root/one", "/Volumes/External/Media"],
			["local-audio", "video-render", "elevenlabs", "fal", "meshy"],
		);
		expect(all.length).toBeLessThanOrEqual(INSTRUCTIONS_LIMIT);
		expect(all.endsWith("…")).toBe(false); // the full text fits, nothing cut
	});

	it("serves only the skills whose provider is enabled, with their SKILL.md", async () => {
		await setup();
		const list = await rpc("skills/list");
		const skills = (list.result?.skills ?? []) as {
			uri: string;
			frontmatter: { name: string };
		}[];
		expect(skills.map((s) => s.frontmatter.name)).toEqual(["local-audio"]);
		const read = await rpc("resources/read", { uri: skills[0].uri });
		const content = JSON.stringify(read.result);
		expect(content).toContain("tts_read");
	});
});
