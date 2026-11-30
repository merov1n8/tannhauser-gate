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
		for (const it of r.items) writeFileSync(it.out_path, "RIFFfake");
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
