import { z } from "zod";
import type { Adapter } from "./types.ts";

interface OllamaConfig {
	url: string;
	defaultModel: string;
}

interface GenerateResponse {
	model: string;
	response: string;
	total_duration?: number;
	eval_count?: number;
}

/** Local LLM completion via POST /api/generate (non-streaming). Keyless. */
export function ollamaAdapter(config: OllamaConfig): Adapter {
	return {
		id: "ollama",
		kind: "native",
		maxConcurrent: 1,
		tools: () => [
			{
				name: "ollama_generate",
				description: `Text completion with a local Ollama model (default ${config.defaultModel}).`,
				inputSchema: z.object({
					prompt: z.string(),
					system: z.string().optional(),
					model: z.string().optional(),
				}),
				pollIntervalMs: 2000,
				ttlMs: 24 * 3_600_000,
			},
		],
		async call(_tool, args, ctx) {
			const { prompt, system, model } = args as {
				prompt: string;
				system?: string;
				model?: string;
			};
			const res = await fetch(`${config.url}/api/generate`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					model: model ?? config.defaultModel,
					prompt,
					system,
					stream: false,
				}),
				signal: ctx.signal,
			});
			if (!res.ok)
				throw new Error(
					`Ollama returned HTTP ${res.status}: ${(await res.text()).slice(0, 500)}`,
				);
			const out = (await res.json()) as GenerateResponse;
			// Metadata goes in a second text block: clients such as Claude Code show
			// structuredContent instead of content when both are present.
			const meta = {
				model: out.model,
				duration_s: out.total_duration ? out.total_duration / 1e9 : null,
				eval_count: out.eval_count ?? null,
			};
			return {
				content: [
					{ type: "text", text: out.response },
					{ type: "text", text: JSON.stringify(meta) },
				],
			};
		},
	};
}
