/**
 * Stand-in for the Python audio engine in tests. Invoked like `uv run ... --port N`;
 * honours KEYGATE_ENGINE_TOKEN and writes tiny fake WAV files. Records requests
 * to the file named by FAKE_ENGINE_LOG when set (passed through PATH-less env, so
 * the log path is taken from the last argv entry after "--log=").
 */
import { appendFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";

const argv = process.argv.slice(2);
const port = Number(argv[argv.indexOf("--port") + 1]);
const log = argv.find((a) => a.startsWith("--log="))?.slice(6);
const token = process.env.KEYGATE_ENGINE_TOKEN;

/** 0.2 s of 24 kHz mono 16-bit silence as a valid WAV file. */
function wav(): Buffer {
	const samples = 4800;
	const b = Buffer.alloc(44 + samples * 2);
	b.write("RIFF", 0);
	b.writeUInt32LE(36 + samples * 2, 4);
	b.write("WAVEfmt ", 8);
	b.writeUInt32LE(16, 16);
	b.writeUInt16LE(1, 20);
	b.writeUInt16LE(1, 22);
	b.writeUInt32LE(24000, 24);
	b.writeUInt32LE(48000, 28);
	b.writeUInt16LE(2, 32);
	b.writeUInt16LE(16, 34);
	b.write("data", 36);
	b.writeUInt32LE(samples * 2, 40);
	return b;
}

createServer(async (req, res) => {
	if (req.headers.authorization !== `Bearer ${token}`)
		return res.writeHead(401).end("{}");
	if (req.url === "/health")
		return res.writeHead(200).end(JSON.stringify({ ok: true }));
	let body = "";
	for await (const c of req) body += c;
	const r = JSON.parse(body || "{}");
	if (log) appendFileSync(log, `${JSON.stringify({ path: req.url, ...r })}\n`);
	if (req.url === "/tts") {
		if (r.items.some((i: { text: string }) => i.text === "CRASH"))
			process.exit(3);
		if (r.items.some((i: { text: string }) => i.text.includes("SLOW")))
			await new Promise((ok) => setTimeout(ok, 400));
		for (const it of r.items) writeFileSync(it.out_path, wav());
		return res.writeHead(200).end(
			JSON.stringify({
				items: r.items.map(() => ({
					sample_rate: 24000,
					duration_s: 1,
					elapsed_s: 0.1,
				})),
			}),
		);
	}
	if (req.url === "/transcribe") {
		return res.writeHead(200).end(
			JSON.stringify({
				text: "hello world",
				language: "en",
				segments: [{ start: 0, end: 1, text: "hello world", words: [] }],
			}),
		);
	}
	res.writeHead(404).end("{}");
}).listen(port, "127.0.0.1");
