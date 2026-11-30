import { mkdirSync } from "node:fs";
import { Client } from "@modelcontextprotocol/client";
import {
	getDefaultEnvironment,
	StdioClientTransport,
} from "@modelcontextprotocol/client/stdio";
import {
	type CallToolResult,
	fromJsonSchema,
	type JsonSchemaType,
} from "@modelcontextprotocol/server";
import { log } from "../log.ts";
import { PathError, resolveAllowed } from "../paths.ts";
import type { Adapter, CallContext, ToolDef } from "./types.ts";

export interface ProxySpec {
	id: string;
	command: string;
	args: string[];
	/** Upstream working directory: an empty dir in the state dir, so no stray .env is picked up. */
	cwd: string;
	/** Secret name -> env var it is passed in. Resolved at spawn time. */
	secretEnv: Record<string, string>;
	/** Upstream tool names exposed through the gateway; everything else is hidden. */
	allow: string[];
	/** Argument names holding input file paths (string or string[]). */
	inputPathArgs: string[];
	/** Argument names holding output paths; tool -> args that must be present. */
	outputPathArgs: Record<string, string[]>;
	/** Read-only tools that are safe to call again after a daemon restart. */
	idempotent: string[];
	/** Tools that cost money or credits per call (count toward maxJobsPerHour). */
	metered: string[];
	pollIntervalMs: number;
	ttlMs: number | null;
	/** Per-call timeout for the upstream request. */
	callTimeoutMs: number;
}

const BINARY_TYPES = new Set(["image", "audio"]);

/**
 * Results carry paths and metadata only: inline bytes from upstream are dropped.
 * structuredContent is folded into a text block, because the gateway does not
 * forward output schemas and clients such as Claude Code show structuredContent
 * instead of content when both are present.
 */
function normalize(result: CallToolResult): CallToolResult {
	const content = result.content.map((block) => {
		const b = block as { type: string; resource?: { blob?: string } };
		if (BINARY_TYPES.has(b.type) || b.resource?.blob !== undefined) {
			return {
				type: "text" as const,
				text: `[${b.type} content omitted by gateway]`,
			};
		}
		return block;
	});
	if (result.structuredContent !== undefined) {
		content.push({
			type: "text",
			text: JSON.stringify(result.structuredContent),
		});
	}
	return { content, ...(result.isError ? { isError: true } : {}) };
}

/**
 * Spawns an upstream stdio MCP server with its secret in the env, exposes an
 * allow-listed subset of its tools, and forwards calls. A crashed upstream is
 * respawned on the next call; calls in flight at the crash fail.
 */
export function proxyAdapter(
	spec: ProxySpec,
	allowedRoots: () => string[],
	secret: (name: string) => string | undefined,
): Adapter {
	let defs: ToolDef[] = [];
	let conn: Promise<Client> | undefined;
	let stopping = false;

	const connect = async (): Promise<Client> => {
		const env: Record<string, string> = { ...getDefaultEnvironment() };
		for (const [name, envVar] of Object.entries(spec.secretEnv)) {
			const value = secret(name);
			if (!value)
				throw new Error(
					`Secret "${name}" is not set. Run: keygate secret set ${name}`,
				);
			env[envVar] = value;
		}
		mkdirSync(spec.cwd, { recursive: true, mode: 0o700 });
		const client = new Client({ name: "keygate", version: "0.1.0" });
		client.onclose = () => {
			if (!stopping)
				log(
					"warn",
					`upstream ${spec.id} exited; it will be restarted on the next call`,
				);
			conn = undefined;
		};
		await client.connect(
			new StdioClientTransport({
				command: spec.command,
				args: spec.args,
				cwd: spec.cwd,
				env,
				stderr: "ignore",
			}),
		);
		log("info", `upstream ${spec.id} started`);
		return client;
	};

	const client = (): Promise<Client> => {
		if (!conn) {
			conn = connect().catch((err) => {
				conn = undefined;
				throw err;
			});
		}
		return conn;
	};

	const forward = async (
		tool: string,
		args: Record<string, unknown>,
		ctx: CallContext,
	): Promise<CallToolResult> => {
		const c = await client();
		try {
			const result = (await c.callTool(
				{ name: tool, arguments: args },
				{ signal: ctx.signal, timeout: spec.callTimeoutMs },
			)) as CallToolResult;
			return normalize(result);
		} catch (err) {
			if (ctx.signal.aborted) throw err;
			const message = err instanceof Error ? err.message : String(err);
			throw new Error(`Upstream ${spec.id} failed during ${tool}: ${message}`);
		}
	};

	return {
		id: spec.id,
		kind: "proxy",

		async start() {
			const { tools } = await (await client()).listTools();
			const allow = new Set(spec.allow);
			defs = tools
				.filter((t) => allow.has(t.name))
				.map((t) => ({
					name: t.name.startsWith(`${spec.id}_`)
						? t.name
						: `${spec.id}_${t.name}`,
					description: t.description ?? "",
					inputSchema: fromJsonSchema(t.inputSchema as JsonSchemaType),
					pollIntervalMs: spec.pollIntervalMs,
					ttlMs: spec.ttlMs,
					metered: spec.metered.includes(t.name),
				}));
			const missing = spec.allow.filter(
				(n) => !tools.some((t) => t.name === n),
			);
			if (missing.length)
				log(
					"warn",
					`upstream ${spec.id} lacks allowed tools: ${missing.join(", ")}`,
				);
		},

		async stop() {
			stopping = true;
			const c = conn;
			conn = undefined;
			if (c) await (await c).close();
		},

		tools: () => defs,

		prepare(tool, args) {
			const roots = allowedRoots();
			const out: Record<string, unknown> = { ...args };
			const check = (v: unknown) =>
				typeof v === "string" ? resolveAllowed(v, roots) : v;
			for (const key of spec.inputPathArgs) {
				const v = out[key];
				if (v === undefined) continue;
				out[key] = Array.isArray(v) ? v.map(check) : check(v);
			}
			for (const key of spec.outputPathArgs[upstreamName(spec, tool)] ?? []) {
				if (typeof out[key] !== "string") {
					throw new PathError(
						`${tool} requires "${key}": an output path under an allowed root.`,
					);
				}
				out[key] = check(out[key]);
			}
			return out;
		},

		async call(tool, args, ctx) {
			const name = upstreamName(spec, tool);
			if (spec.idempotent.includes(name)) ctx.setProviderRef({ args });
			return forward(name, args, ctx);
		},

		/** Only idempotent (read-only) calls are re-issued; paid creates never are. */
		async resume(tool, ref, ctx) {
			const name = upstreamName(spec, tool);
			const args = (ref as { args?: Record<string, unknown> }).args;
			if (!spec.idempotent.includes(name) || !args) {
				throw new Error(
					"Job was interrupted by a gateway restart and cannot be resumed.",
				);
			}
			return forward(name, args, ctx);
		},
	};
}

function upstreamName(spec: ProxySpec, tool: string): string {
	// Gateway names equal upstream names when upstream already uses the provider prefix.
	return spec.allow.includes(tool) ? tool : tool.slice(spec.id.length + 1);
}
