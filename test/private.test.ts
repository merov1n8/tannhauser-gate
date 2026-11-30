import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { startDaemon } from "../src/daemon.ts";
import { openDb } from "../src/db.ts";
import { scrubPrivate } from "../src/private.ts";
import { localAudioAdapter } from "../src/providers/local-audio.ts";
import { type Harness, harness, testConfig, textOf, tmp } from "./helpers.ts";

let h: Harness | undefined;
afterEach(async () => {
	await h?.close();
	h = undefined;
});

/** Every byte the database keeps on disk: main file plus write-ahead log. */
const dbBytes = (stateDir: string) =>
	["keygate.db", "keygate.db-wal"]
		.map((f) => join(stateDir, f))
		.filter((f) => existsSync(f))
		.map((f) => readFileSync(f).toString("latin1"))
		.join("");

function audio(stateDir: string, root: string, log: string) {
	const bin = tmp("priv-bin");
	const uv = join(bin, "uv");
	writeFileSync(
		uv,
		`#!/bin/sh\nexec "${process.execPath}" --disable-warning=ExperimentalWarning "${join(import.meta.dirname, "fixtures", "fake-engine.ts")}" "$@" --log=${log}\n`,
	);
	chmodSync(uv, 0o755);
	return localAudioAdapter(
		{ enabled: true, uv, models: { qwen3: "q", higgs: "h", whisper: "w" } },
		stateDir,
		process.cwd(),
		() => [root],
	);
}

describe("private input fields", () => {
	it("replaces strings with length and hash, along arrays, idempotently", () => {
		const out = scrubPrivate(
			{ items: [{ text: "secret one" }, { text: "two" }], lang: "en" },
			["items.text"],
		) as {
			items: { text: string }[];
			lang: string;
		};
		expect(out.items[0].text).toMatch(
			/^\[private: 10 chars, sha256 [0-9a-f]{12}\]$/,
		);
		expect(out.lang).toBe("en");
		expect(scrubPrivate(out, ["items.text"])).toEqual(out);
	});

	it("never writes read-aloud text to the database, while the engine still gets it", async () => {
		const cfg = testConfig(undefined, { promoteAfterMs: 10_000 });
		const root = tmp("priv-root");
		const log = join(tmp("priv-log"), "req.jsonl");
		h = await harness(cfg, [audio(cfg.stateDir, root, log)]);
		const TEXT =
			"Confidential draft: the launch moves to March. Nobody outside the team knows yet.";
		const r = await h.client.callTool({
			name: "tts_read",
			arguments: { text: TEXT, lang: "en", output_dir: root },
		});
		expect(JSON.parse(textOf(r)).path).toBeDefined();
		await h.client.callTool({
			name: "tts_speak",
			arguments: { lang: "en", output_dir: root, items: [{ text: TEXT }] },
		});
		expect(readFileSync(log, "utf8")).toContain("launch moves to March"); // the engine got it
		const stored = JSON.stringify(h.daemon.engine.list());
		expect(stored).not.toContain("March");
		expect(stored).toContain("[private: ");
		expect(dbBytes(cfg.stateDir)).not.toContain("launch moves to March");
	});

	it("scrubs rows written before the field became private, leaving no trace in the file", async () => {
		const cfg = testConfig();
		const root = tmp("priv-root");
		const db = openDb(cfg.stateDir);
		const OLD = "An old private paragraph that was stored in clear text.";
		db.prepare(
			"INSERT INTO jobs (id, tool, input_json, status, created_at, updated_at) VALUES ('old', 'tts_read', ?, 'completed', 0, 0)",
		).run(JSON.stringify({ text: OLD, lang: "en" }));
		db.close();
		expect(dbBytes(cfg.stateDir)).toContain(OLD);
		const daemon = await startDaemon(cfg, [
			audio(cfg.stateDir, root, join(tmp("l"), "x")),
		]);
		expect(daemon.engine.get("old")?.input_json).toContain("[private: ");
		await daemon.close();
		expect(dbBytes(cfg.stateDir)).not.toContain(OLD);
	});

	it("keeps a transcript out of the database but returns it while the daemon runs", async () => {
		const cfg = testConfig(undefined, { promoteAfterMs: 10_000 });
		const root = tmp("priv-root");
		writeFileSync(join(root, "clip.wav"), "RIFF");
		const adapter = () => audio(cfg.stateDir, root, join(tmp("l"), "x"));
		h = await harness(cfg, [adapter()]);
		const r = await h.client.callTool({
			name: "transcribe",
			arguments: { path: join(root, "clip.wav"), output_dir: root },
		});
		expect(textOf(r)).toBe("hello world"); // the fake engine's transcript
		const [job] = h.daemon.engine.list();
		const polled = await h.client.callTool({
			name: "job_status",
			arguments: { job_id: job.id },
		});
		expect(textOf(polled)).toBe("hello world");
		expect(job.result_json).not.toContain("hello world");
		expect(dbBytes(cfg.stateDir)).not.toContain("hello world");
		await h.close();
		h = undefined;
		const daemon = await startDaemon(cfg, [adapter()]);
		const after = daemon.engine.result(
			daemon.engine.get(job.id) as NonNullable<
				ReturnType<typeof daemon.engine.get>
			>,
		);
		expect((after?.content[0] as { text: string } | undefined)?.text).toMatch(
			/^\[private: 11 chars/,
		);
		await daemon.close();
	});
});
