import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { toNodeHandler } from "@modelcontextprotocol/node";
import { createMcpHandler } from "@modelcontextprotocol/server";
import { checkRequest, loadTokenHash } from "./auth.ts";
import { type Config, loadConfig } from "./config.ts";
import { openDb } from "./db.ts";
import { Engine } from "./engine.ts";
import { log, setLogSecrets } from "./log.ts";
import { buildServer } from "./mcp.ts";
import { elevenlabsAdapter } from "./providers/elevenlabs.ts";
import { localTtsAdapter } from "./providers/local-tts.ts";
import { meshySpec } from "./providers/meshy.ts";
import { ollamaAdapter } from "./providers/ollama.ts";
import { openaiReviewAdapter } from "./providers/openai-review.ts";
import { proxyAdapter } from "./providers/proxy.ts";
import type { Adapter } from "./providers/types.ts";
import { SecretResolver } from "./secrets.ts";
import { JobTaskStore, TasksExtension } from "./tasks.ts";

export interface Daemon {
	http: Server;
	port: number;
	engine: Engine;
	close(): Promise<void>;
}

export function adaptersFor(
	config: Config,
	secrets: SecretResolver,
): Adapter[] {
	const list: Adapter[] = [];
	const { ollama, meshy, elevenlabs, openaiReview, localTts } =
		config.providers;
	const roots = () => config.allowedRoots;
	const secret = (name: string) => secrets.get(name);
	if (ollama.enabled) list.push(ollamaAdapter(ollama));
	if (elevenlabs.enabled) list.push(elevenlabsAdapter(elevenlabs, roots));
	if (openaiReview.enabled)
		list.push(openaiReviewAdapter(openaiReview, config.stateDir, roots));
	if (localTts.enabled) list.push(localTtsAdapter(localTts, roots));
	if (meshy.enabled)
		list.push(proxyAdapter(meshySpec(meshy, config.stateDir), roots, secret));
	return list;
}

export async function startDaemon(
	config: Config,
	given?: Adapter[],
): Promise<Daemon> {
	const db = openDb(config.stateDir);
	const secrets = new SecretResolver(config.stateDir);
	setLogSecrets(() => secrets.values());

	// An adapter that fails to start is left out; the gateway serves the rest.
	const adapters: Adapter[] = [];
	for (const adapter of given ?? adaptersFor(config, secrets)) {
		try {
			await adapter.start?.();
			adapters.push(adapter);
		} catch (err) {
			log(
				"error",
				`adapter ${adapter.id} failed to start: ${err instanceof Error ? err.message : String(err)}`,
			);
		}
	}

	const engine = new Engine(
		db,
		adapters,
		{
			maxConcurrentJobs: config.maxConcurrentJobs,
			maxJobsPerHour: config.maxJobsPerHour,
		},
		(name) => secrets.get(name),
		() => secrets.values(),
	);
	engine.recover();

	const tasks = new TasksExtension(new JobTaskStore(engine));
	const handler = createMcpHandler(() =>
		buildServer({ engine, promoteAfterMs: config.promoteAfterMs, tasks }),
	);
	const node = toNodeHandler(handler);

	let port = config.port;
	const http = createServer((req, res) => {
		// Re-read so a CLI token rotation applies without a restart.
		const status = checkRequest(req, port, loadTokenHash(config.stateDir));
		if (status) {
			res
				.writeHead(status, { "content-type": "text/plain" })
				.end(status === 401 ? "Unauthorized" : "Forbidden");
			return;
		}
		if (req.url?.split("?")[0] !== "/mcp") {
			res.writeHead(404).end();
			return;
		}
		void node(req, res);
	});
	await new Promise<void>((resolve) =>
		http.listen(config.port, "127.0.0.1", resolve),
	);
	port = (http.address() as AddressInfo).port;
	log("info", `keygate listening on http://127.0.0.1:${port}/mcp`);

	return {
		http,
		port,
		engine,
		async close() {
			await handler.close();
			for (const adapter of adapters) await adapter.stop?.().catch(() => {});
			await engine.close();
			await new Promise<void>((resolve) => http.close(() => resolve()));
			db.close();
		},
	};
}

if (import.meta.main) {
	const daemon = await startDaemon(loadConfig());
	for (const sig of ["SIGTERM", "SIGINT"] as const) {
		process.on(sig, () => void daemon.close().then(() => process.exit(0)));
	}
}
