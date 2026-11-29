import { readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { localTtsAdapter } from "../src/providers/local-tts.ts";
import { type Harness, harness, testConfig, textOf, tmp } from "./helpers.ts";

let h: Harness | undefined;
let server: Server | undefined;
afterEach(async () => {
	await h?.close();
	h = undefined;
	await new Promise<void>((r) => (server ? server.close(() => r()) : r()));
	server = undefined;
});

const bodies: unknown[] = [];

async function setup() {
	const s = createServer(async (req, res) => {
		let body = "";
		for await (const c of req) body += c;
		bodies.push(JSON.parse(body));
		res.writeHead(200, { "content-type": "audio/wav" });
		res.end(Buffer.from("RIFFfake-wav"));
	});
	server = s;
	await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
	const root = tmp("root");
	const adapter = localTtsAdapter(
		{
			enabled: true,
			url: `http://127.0.0.1:${(s.address() as AddressInfo).port}/tts`,
			ext: "wav",
			extraBody: { speed: 1 },
		},
		() => [root],
	);
	h = await harness(testConfig(), [adapter]);
	return { root, client: h.client };
}

describe("local-tts adapter", () => {
	it("posts text and writes the audio under the output dir", async () => {
		const { root, client } = await setup();
		const r = await client.callTool({
			name: "local_tts_speak",
			arguments: {
				text: "Hi",
				voice: "v1",
				output_dir: join(root, "out"),
				file_name: "hi",
			},
		});
		const out = JSON.parse(textOf(r));
		expect(out.path).toBe(join(root, "out", "hi.wav"));
		expect(readFileSync(out.path, "utf8")).toBe("RIFFfake-wav");
		expect(bodies.at(-1)).toEqual({ speed: 1, text: "Hi", voice: "v1" });
	});

	it("never overwrites an existing file", async () => {
		const { root, client } = await setup();
		const args = { text: "Hi", output_dir: root, file_name: "same" };
		await client.callTool({ name: "local_tts_speak", arguments: args });
		const again = await client.callTool({
			name: "local_tts_speak",
			arguments: args,
		});
		expect(textOf(again)).toMatch(/already exists/);
	});

	it("refuses a non-loopback endpoint at start", async () => {
		const adapter = localTtsAdapter(
			{
				enabled: true,
				url: "http://example.com/tts",
				ext: "wav",
				extraBody: {},
			},
			() => [],
		);
		await expect(adapter.start?.()).rejects.toThrow(/loopback/);
	});
});
