import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ElevenLabsConfig } from "./providers/elevenlabs.ts";
import type { LocalTtsConfig } from "./providers/local-tts.ts";
import type { MeshyConfig } from "./providers/meshy.ts";
import type { OpenAIReviewConfig } from "./providers/openai-review.ts";

export interface Config {
	stateDir: string;
	port: number;
	/** A call still running after this many ms is handed back as a job. */
	promoteAfterMs: number;
	maxConcurrentJobs: number;
	/** Jobs started per rolling hour; 0 disables the cap. */
	maxJobsPerHour: number;
	allowedRoots: string[];
	providers: {
		ollama: { enabled: boolean; url: string; defaultModel: string };
		meshy: MeshyConfig;
		elevenlabs: ElevenLabsConfig;
		openaiReview: OpenAIReviewConfig;
		localTts: LocalTtsConfig;
	};
}

export function stateDir(): string {
	return (
		process.env.KEYGATE_STATE_DIR ??
		join(homedir(), "Library", "Application Support", "keygate")
	);
}

const defaults = (dir: string): Config => ({
	stateDir: dir,
	port: 7411,
	promoteAfterMs: 10_000,
	maxConcurrentJobs: 4,
	maxJobsPerHour: 60,
	// Machine-specific: set in <stateDir>/config.json, never in the repo.
	allowedRoots: [],
	providers: {
		ollama: {
			enabled: true,
			url: "http://127.0.0.1:11434",
			defaultModel: "qwen3:8b",
		},
		meshy: {
			enabled: true,
			command: "npx",
			args: ["-y", "@meshy-ai/meshy-mcp-server@0.6.13"],
		},
		elevenlabs: { enabled: true, baseUrl: "https://api.elevenlabs.io" },
		openaiReview: {
			enabled: true,
			command: "codex",
			args: [],
			models: ["gpt-6.2-astra", "gpt-6.2-sol"],
			apiKeySecret: null,
			readPaths: [],
		},
		// Off until a local TTS server is set up; see README.
		localTts: {
			enabled: false,
			url: "http://127.0.0.1:8880/tts",
			ext: "wav",
			extraBody: {},
		},
	},
});

/** Reads <stateDir>/config.json over the defaults (one level deep for providers). */
export function loadConfig(dir = stateDir()): Config {
	const base = defaults(dir);
	const file = join(dir, "config.json");
	if (!existsSync(file)) return base;
	const user = JSON.parse(readFileSync(file, "utf8")) as Partial<Config>;
	return {
		...base,
		...user,
		stateDir: dir,
		providers: {
			ollama: { ...base.providers.ollama, ...user.providers?.ollama },
			meshy: { ...base.providers.meshy, ...user.providers?.meshy },
			elevenlabs: {
				...base.providers.elevenlabs,
				...user.providers?.elevenlabs,
			},
			openaiReview: {
				...base.providers.openaiReview,
				...user.providers?.openaiReview,
			},
			localTts: {
				...base.providers.localTts,
				...user.providers?.localTts,
			},
		},
	};
}
