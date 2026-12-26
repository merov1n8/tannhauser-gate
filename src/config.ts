import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ElevenLabsConfig } from "./providers/elevenlabs.ts";
import type { FalConfig } from "./providers/fal.ts";
import type { GoogleReportsConfig } from "./providers/google-reports.ts";
import type { LocalAudioConfig } from "./providers/local-audio.ts";
import type { LocalTtsConfig } from "./providers/local-tts.ts";
import type { MeshyConfig } from "./providers/meshy.ts";
import type { OpenAIImageConfig } from "./providers/openai-image.ts";
import type { OpenAIReviewConfig } from "./providers/openai-review.ts";
import type { RenderConfig } from "./providers/render.ts";
import type { YouTubeConfig } from "./providers/youtube.ts";

export interface Config {
	stateDir: string;
	port: number;
	/** A call still running after this many ms is handed back as a job. */
	promoteAfterMs: number;
	maxConcurrentJobs: number;
	/** Paid / plan-quota calls per rolling hour (local and free tools never count); 0 disables. */
	maxJobsPerHour: number;
	/** Heavy local jobs on the GPU at once (TTS, transcription, render, Ollama). */
	gpuSlots: number;
	allowedRoots: string[];
	/**
	 * Local web UI on 127.0.0.1; outputDir defaults to <first allowed root>/keygate-ui.
	 * allowedHosts: names served over HTTPS by `tailscale serve` (e.g. "mini.tail1234.ts.net").
	 * sessionDays: how long a login lasts (sliding, survives restarts).
	 * tailscaleLogins: Tailscale accounts whose devices log in without a link;
	 * loginPort: where, on the Tailscale addresses only (default: port + 1).
	 */
	ui: {
		enabled: boolean;
		port: number;
		outputDir?: string;
		allowedHosts?: string[];
		sessionDays?: number;
		tailscaleLogins?: string[];
		loginPort?: number;
	};
	providers: {
		ollama: { enabled: boolean; url: string; defaultModel: string };
		meshy: MeshyConfig;
		elevenlabs: ElevenLabsConfig;
		openaiReview: OpenAIReviewConfig;
		localTts: LocalTtsConfig;
		localAudio: LocalAudioConfig;
		render: RenderConfig;
		fal: FalConfig;
		openaiImage: OpenAIImageConfig;
		youtube: YouTubeConfig;
		googleReports: GoogleReportsConfig;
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
	gpuSlots: 1,
	// Machine-specific: set in <stateDir>/config.json, never in the repo.
	allowedRoots: [],
	ui: { enabled: true, port: 7412 },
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
		localAudio: {
			enabled: true,
			uv: "uv",
			models: {
				qwen3: "mlx-community/Qwen3-TTS-12Hz-1.7B-Base-bf16",
				higgs: "bosonai/higgs-tts-3-4b",
				whisper: "mlx-community/whisper-large-v3-turbo",
			},
		},
		render: { enabled: true },
		openaiImage: { enabled: true, command: "codex", model: "gpt-6.2-astra" },
		googleReports: {
			enabled: true,
			ga4Url: "https://analyticsdata.googleapis.com/v1beta",
			searchConsoleUrl: "https://www.googleapis.com/webmasters/v3",
			urlInspectionUrl:
				"https://searchconsole.googleapis.com/v1/urlInspection/index:inspect",
			admobUrl: "https://admob.googleapis.com/v1",
			adsUrl: "https://googleads.googleapis.com/v26",
			tokenUrl: "https://oauth2.googleapis.com/token",
		},
		youtube: {
			enabled: true,
			allowPublic: false,
			authUrl: "https://accounts.google.com/o/oauth2/v2/auth",
			tokenUrl: "https://oauth2.googleapis.com/token",
			uploadUrl: "https://www.googleapis.com/upload/youtube/v3/videos",
			thumbnailUrl:
				"https://www.googleapis.com/upload/youtube/v3/thumbnails/set",
		},
		fal: {
			enabled: true,
			queueUrl: "https://queue.fal.run",
			restUrl: "https://rest.fal.ai",
			schemaUrl: "https://fal.ai/api/openapi/queue/openapi.json",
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
		ui: { ...base.ui, ...user.ui },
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
			render: { ...base.providers.render, ...user.providers?.render },
			fal: { ...base.providers.fal, ...user.providers?.fal },
			openaiImage: {
				...base.providers.openaiImage,
				...user.providers?.openaiImage,
			},
			youtube: { ...base.providers.youtube, ...user.providers?.youtube },
			googleReports: {
				...base.providers.googleReports,
				...user.providers?.googleReports,
			},
			localAudio: {
				...base.providers.localAudio,
				...user.providers?.localAudio,
				models: {
					...base.providers.localAudio.models,
					...user.providers?.localAudio?.models,
				},
			},
		},
	};
}
