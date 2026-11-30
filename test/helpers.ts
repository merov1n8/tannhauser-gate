import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	Client,
	StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import type { CallToolResult } from "@modelcontextprotocol/server";
import { z } from "zod";
import { rotateToken } from "../src/auth.ts";
import type { Config } from "../src/config.ts";
import { type Daemon, startDaemon } from "../src/daemon.ts";
import type { Adapter, CallContext } from "../src/providers/types.ts";

export const tmp = (prefix: string) =>
	realpathSync(mkdtempSync(join(tmpdir(), `keygate-${prefix}-`)));

export function testConfig(
	stateDir = tmp("state"),
	over: Partial<Config> = {},
): Config {
	return {
		stateDir,
		port: 0,
		promoteAfterMs: 300,
		maxConcurrentJobs: 4,
		maxJobsPerHour: 0,
		gpuSlots: 1,
		allowedRoots: [],
		ui: { enabled: false, port: 0 },
		providers: {
			ollama: { enabled: false, url: "", defaultModel: "" },
			meshy: { enabled: false, command: "", args: [] },
			elevenlabs: { enabled: false, baseUrl: "" },
			openaiReview: {
				enabled: false,
				command: "",
				args: [],
				models: [],
				apiKeySecret: null,
				readPaths: [],
			},
			localTts: { enabled: false, url: "", ext: "wav", extraBody: {} },
			render: { enabled: false },
			fal: { enabled: false, queueUrl: "", restUrl: "", schemaUrl: "" },
			openaiImage: { enabled: false, command: "", model: "" },
			googleReports: {
				enabled: false,
				ga4Url: "",
				searchConsoleUrl: "",
				urlInspectionUrl: "",
				admobUrl: "",
				adsUrl: "",
				tokenUrl: "",
			},
			youtube: {
				enabled: false,
				allowPublic: false,
				authUrl: "",
				tokenUrl: "",
				uploadUrl: "",
				thumbnailUrl: "",
			},
			localAudio: {
				enabled: false,
				uv: "uv",
				models: { qwen3: "", higgs: "", whisper: "" },
			},
		},
		...over,
	};
}

/** A scriptable adapter: each call runs `behaviour`, and every call is counted. */
export function fakeAdapter(
	behaviour: (
		args: Record<string, unknown>,
		ctx: CallContext,
	) => Promise<CallToolResult>,
	extra: Partial<Adapter> = {},
): Adapter & { calls: number } {
	const adapter = {
		id: "fake",
		kind: "native" as const,
		calls: 0,
		tools: () => [
			{
				name: "fake_run",
				description: "test tool",
				inputSchema: z.object({
					ms: z.number().optional(),
					text: z.string().optional(),
				}),
				pollIntervalMs: 100,
				ttlMs: 60_000,
			},
		],
		async call(_tool: string, args: Record<string, unknown>, ctx: CallContext) {
			adapter.calls++;
			return behaviour(args, ctx);
		},
		...extra,
	};
	return adapter;
}

export const sleep = (ms: number, signal?: AbortSignal) =>
	new Promise<void>((resolve, reject) => {
		const t = setTimeout(resolve, ms);
		signal?.addEventListener("abort", () => {
			clearTimeout(t);
			reject(new Error("aborted"));
		});
	});

export interface Harness {
	daemon: Daemon;
	token: string;
	url: string;
	client: Client;
	close(): Promise<void>;
}

export async function harness(
	config: Config,
	adapters: Adapter[],
): Promise<Harness> {
	const token = rotateToken(config.stateDir);
	const daemon = await startDaemon(config, adapters);
	const url = `http://127.0.0.1:${daemon.port}/mcp`;
	const client = await connect(url, token);
	return {
		daemon,
		token,
		url,
		client,
		async close() {
			await client.close();
			await daemon.close();
		},
	};
}

export async function connect(url: string, token: string): Promise<Client> {
	const client = new Client(
		{ name: "keygate-test", version: "0.0.0" },
		{ versionNegotiation: { mode: { pin: "2026-07-28" } } },
	);
	await client.connect(
		new StreamableHTTPClientTransport(new URL(url), {
			requestInit: { headers: { Authorization: `Bearer ${token}` } },
		}),
	);
	return client;
}

export const textOf = (r: unknown) =>
	((r as CallToolResult).content[0] as { text: string }).text;
