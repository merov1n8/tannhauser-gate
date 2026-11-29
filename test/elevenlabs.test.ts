import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { elevenlabsAdapter } from "../src/providers/elevenlabs.ts";
import { setSecret } from "../src/secrets.ts";
import { type Harness, harness, testConfig, textOf, tmp } from "./helpers.ts";

const KEY = "sk_elevenlabs_test_key_000111222";
let h: Harness | undefined;
let api: Server | undefined;
afterEach(async () => {
	await h?.close();
	h = undefined;
	await new Promise<void>((r) => (api ? api.close(() => r()) : r()));
	api = undefined;
});

const seen: { url?: string; key?: string; body?: string }[] = [];

/** A local stand-in for api.elevenlabs.io. */
async function fakeApi(): Promise<string> {
	const server = createServer(async (req: IncomingMessage, res) => {
		let body = "";
		for await (const c of req) body += c;
		seen.push({ url: req.url, key: req.headers["xi-api-key"] as string, body });
		if (req.headers["xi-api-key"] !== KEY) {
			res.writeHead(401, { "content-type": "application/json" });
			res.end(
				JSON.stringify({
					detail: {
						code: "invalid_api_key",
						message: `bad key ${req.headers["xi-api-key"]}`,
					},
				}),
			);
			return;
		}
		if (req.url?.startsWith("/v1/text-to-speech/voice1")) {
			res.writeHead(200, {
				"content-type": "audio/mpeg",
				"request-id": "req-1",
				"character-cost": "5",
			});
			res.end(Buffer.from("ID3fake-mp3-bytes"));
			return;
		}
		if (req.url?.startsWith("/v2/voices")) {
			res.writeHead(200, { "content-type": "application/json" });
			res.end(
				JSON.stringify({
					voices: [
						{
							voice_id: "voice1",
							name: "Test",
							category: "premade",
							samples: [1, 2],
						},
					],
					has_more: false,
					next_page_token: null,
				}),
			);
			return;
		}
		res.writeHead(404).end();
	});
	api = server;
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
	return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

async function setup(key = KEY) {
	const cfg = testConfig();
	const root = tmp("root");
	mkdirSync(cfg.stateDir, { recursive: true });
	setSecret(cfg.stateDir, "elevenlabs", key);
	const adapter = elevenlabsAdapter(
		{ enabled: true, baseUrl: await fakeApi() },
		() => [root],
	);
	h = await harness(cfg, [adapter]);
	return { root, client: h.client };
}

describe("elevenlabs adapter", () => {
	it("writes audio to output_dir and returns path and metadata only", async () => {
		const { root, client } = await setup();
		const r = await client.callTool({
			name: "elevenlabs_text_to_speech",
			arguments: {
				text: "Hello",
				voice_id: "voice1",
				output_dir: join(root, "tts"),
				file_name: "hello",
			},
		});
		const out = JSON.parse(textOf(r));
		expect(out.path).toBe(join(root, "tts", "hello.mp3"));
		expect(readFileSync(out.path, "utf8")).toBe("ID3fake-mp3-bytes");
		expect(out.character_cost).toBe("5");
		expect(existsSync(`${out.path}.part`)).toBe(false);
		expect(seen.at(-1)?.key).toBe(KEY);
		expect(seen.at(-1)?.url).toContain("output_format=mp3_44100_128");
	});

	it("never overwrites an existing file", async () => {
		const { root, client } = await setup();
		const args = {
			text: "Hi",
			voice_id: "voice1",
			output_dir: root,
			file_name: "same",
		};
		await client.callTool({
			name: "elevenlabs_text_to_speech",
			arguments: args,
		});
		const calls = seen.length;
		const second = await client.callTool({
			name: "elevenlabs_text_to_speech",
			arguments: args,
		});
		expect(second.isError).toBe(true);
		expect(textOf(second)).toMatch(/already exists/);
		expect(seen.length).toBe(calls); // no credits spent
	});

	it("refuses an output_dir outside the allowed roots before calling the API", async () => {
		const { client } = await setup();
		const before = seen.length;
		const r = await client.callTool({
			name: "elevenlabs_text_to_speech",
			arguments: { text: "Hi", voice_id: "voice1", output_dir: "/etc" },
		});
		expect(r.isError).toBe(true);
		expect(seen.length).toBe(before);
	});

	it("reports API errors by code without leaking the key", async () => {
		const { root, client } = await setup("sk_wrong_key_that_is_long_enough");
		const r = await client.callTool({
			name: "elevenlabs_text_to_speech",
			arguments: { text: "Hi", voice_id: "voice1", output_dir: root },
		});
		expect(r.isError).toBe(true);
		expect(textOf(r)).toMatch(/ElevenLabs 401 invalid_api_key/);
		expect(textOf(r)).not.toContain("sk_wrong_key_that_is_long_enough");
	});

	it("search_voices returns a compact list", async () => {
		const { client } = await setup();
		const r = await client.callTool({
			name: "elevenlabs_search_voices",
			arguments: { search: "test" },
		});
		const out = JSON.parse(textOf(r));
		expect(out.voices[0]).toEqual({
			voice_id: "voice1",
			name: "Test",
			category: "premade",
		});
		expect(seen.at(-1)?.url).toBe("/v2/voices?search=test");
	});
});
