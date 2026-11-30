import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	localAudioAdapter,
	voicesAdapter,
} from "../src/providers/local-audio.ts";
import { addVoice } from "../src/voices.ts";
import { type Harness, harness, testConfig, textOf, tmp } from "./helpers.ts";

let h: Harness | undefined;
afterEach(async () => {
	await h?.close();
	h = undefined;
});

async function setup() {
	const cfg = testConfig(undefined, { promoteAfterMs: 5000 });
	const root = tmp("audio-root");
	const bin = tmp("bin");
	const log = join(bin, "requests.jsonl");
	// A fake `uv`: ignores the uv arguments and starts the fake engine on the given port.
	const uv = join(bin, "uv");
	writeFileSync(
		uv,
		`#!/bin/sh\nexec "${process.execPath}" --disable-warning=ExperimentalWarning "${join(import.meta.dirname, "fixtures", "fake-engine.ts")}" "$@" --log=${log}\n`,
	);
	chmodSync(uv, 0o755);
	writeFileSync(join(root, "ref.wav"), "RIFFref");
	addVoice(cfg.stateDir, {
		name: "me-hu",
		lang: "hu",
		text: "Ez az én hangom.",
		source: join(root, "ref.wav"),
	});
	const adapter = localAudioAdapter(
		{
			enabled: true,
			uv,
			models: { qwen3: "q-model", higgs: "h-model", whisper: "w-model" },
		},
		cfg.stateDir,
		process.cwd(),
		() => [root],
	);
	h = await harness(cfg, [adapter, voicesAdapter(cfg.stateDir)]);
	const requests = () =>
		existsSync(log)
			? readFileSync(log, "utf8")
					.trim()
					.split("\n")
					.map((l) => JSON.parse(l) as Record<string, unknown>)
			: [];
	return { root, client: h.client, requests, stateDir: cfg.stateDir };
}

describe("local audio adapter", () => {
	it("speaks Hungarian with Higgs in a registered voice and adds the Boson AI credit", async () => {
		const { root, client, requests, stateDir } = await setup();
		const r = await client.callTool({
			name: "tts_speak",
			arguments: {
				lang: "hu",
				voice: "me-hu",
				output_dir: join(root, "out"),
				items: [{ text: "Szia", file_name: "szia" }],
			},
		});
		const out = JSON.parse(textOf(r));
		expect(out.engine).toBe("higgs");
		expect(out.attribution).toMatch(/Boson AI's Higgs Audio/);
		expect(
			readFileSync(join(root, "out", "szia.wav"))
				.subarray(0, 4)
				.toString(),
		).toBe("RIFF");
		const req = requests().at(-1) as {
			model: string;
			ref_audio: string;
			ref_text: string;
		};
		expect(req.model).toBe("h-model");
		expect(req.ref_audio).toBe(join(stateDir, "voices", "me-hu", "ref.wav"));
		expect(req.ref_text).toBe("Ez az én hangom.");
		expect(JSON.stringify(out)).not.toContain(join(stateDir, "voices")); // no voice paths in results
	});

	it("uses Qwen3 for English and refuses Hungarian on Qwen3", async () => {
		const { root, client } = await setup();
		const en = await client.callTool({
			name: "tts_speak",
			arguments: { lang: "en", output_dir: root, items: [{ text: "Hi" }] },
		});
		expect(JSON.parse(textOf(en)).engine).toBe("qwen3");
		const hu = await client.callTool({
			name: "tts_speak",
			arguments: {
				lang: "hu",
				engine: "qwen3",
				output_dir: root,
				items: [{ text: "Szia" }],
			},
		});
		expect(textOf(hu)).toMatch(/does not support "hu"/);
	});

	it("refuses unknown voices, outside paths and existing files before the engine runs", async () => {
		const { root, client, requests } = await setup();
		const voice = await client.callTool({
			name: "tts_speak",
			arguments: {
				lang: "en",
				voice: "nobody",
				output_dir: root,
				items: [{ text: "x" }],
			},
		});
		expect(textOf(voice)).toMatch(/Unknown voice/);
		const outside = await client.callTool({
			name: "tts_speak",
			arguments: { lang: "en", output_dir: "/etc", items: [{ text: "x" }] },
		});
		expect(textOf(outside)).toMatch(/outside the allowed roots/);
		writeFileSync(join(root, "taken.wav"), "old");
		const taken = await client.callTool({
			name: "tts_speak",
			arguments: {
				lang: "en",
				output_dir: root,
				items: [{ text: "x", file_name: "taken" }],
			},
		});
		expect(textOf(taken)).toMatch(/already exists/);
		expect(readFileSync(join(root, "taken.wav"), "utf8")).toBe("old");
		expect(requests().filter((r) => r.path === "/tts")).toHaveLength(0);
	});

	it("restarts the engine after a crash", async () => {
		const { root, client } = await setup();
		const crashed = await client.callTool({
			name: "tts_speak",
			arguments: { lang: "en", output_dir: root, items: [{ text: "CRASH" }] },
		});
		expect(crashed.isError).toBe(true);
		const ok = await client.callTool({
			name: "tts_speak",
			arguments: {
				lang: "en",
				output_dir: root,
				items: [{ text: "again", file_name: "again" }],
			},
		});
		expect(ok.isError).toBeFalsy();
		expect(existsSync(join(root, "again.wav"))).toBe(true);
	});

	it("transcribes to a JSON file and lists voices without paths", async () => {
		const { root, client } = await setup();
		writeFileSync(join(root, "clip.wav"), "RIFF");
		const r = await client.callTool({
			name: "transcribe",
			arguments: { path: join(root, "clip.wav"), output_dir: root },
		});
		expect(textOf(r)).toBe("hello world");
		expect(existsSync(join(root, "clip.transcript.json"))).toBe(true);
		const v = JSON.parse(
			textOf(await client.callTool({ name: "voices_list", arguments: {} })),
		);
		expect(v).toEqual([{ name: "me-hu", lang: "hu" }]);
	});

	it("tts_read turns a long text into one mp3 and removes the parts", async () => {
		const { root, client, requests } = await setup();
		const text =
			"First sentence. Second sentence! " +
			"A longer one, with commas, that goes on. ".repeat(20);
		const r = await client.callTool({
			name: "tts_read",
			arguments: {
				text,
				lang: "en",
				output_dir: join(root, "read"),
				file_name: "long",
			},
		});
		const out = JSON.parse(textOf(r));
		expect(out.path).toBe(join(root, "read", "long.mp3"));
		expect(out.chunks).toBeGreaterThan(1);
		expect(existsSync(out.path)).toBe(true);
		const { readdirSync } = await import("node:fs");
		expect(readdirSync(join(root, "read"))).toEqual(["long.mp3"]); // no leftover parts
		// One engine request per chunk, so progress and cancel work between chunks.
		const tts = requests().filter((r) => r.path === "/tts") as {
			items: unknown[];
		}[];
		expect(tts).toHaveLength(out.chunks);
		expect(tts.every((r) => r.items.length === 1)).toBe(true);
	});
});
