import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { type ProxySpec, proxyAdapter } from "../src/providers/proxy.ts";
import { setSecret } from "../src/secrets.ts";
import { type Harness, harness, testConfig, textOf, tmp } from "./helpers.ts";

let h: Harness | undefined;
afterEach(async () => {
	await h?.close();
	h = undefined;
});

const SECRET = "fake-upstream-secret-9876";

async function setup() {
	const cfg = testConfig();
	const root = tmp("root");
	mkdirSync(cfg.stateDir, { recursive: true });
	setSecret(cfg.stateDir, "fake", SECRET);
	const spec: ProxySpec = {
		id: "fake",
		command: process.execPath,
		args: [
			"--disable-warning=ExperimentalWarning",
			join(import.meta.dirname, "fixtures", "upstream.ts"),
		],
		cwd: join(cfg.stateDir, "upstream", "fake"),
		secretEnv: { fake: "FAKE_API_KEY" },
		allow: ["fake_echo", "fake_key", "fake_image", "fake_crash"],
		inputPathArgs: ["file_path"],
		outputPathArgs: {},
		idempotent: ["fake_echo"],
		metered: [],
		pollIntervalMs: 100,
		ttlMs: 60_000,
		callTimeoutMs: 10_000,
	};
	const { SecretResolver } = await import("../src/secrets.ts");
	const secrets = new SecretResolver(cfg.stateDir);
	const adapter = proxyAdapter(
		spec,
		() => [root],
		(n) => secrets.get(n),
	);
	h = await harness({ ...cfg, promoteAfterMs: 5000 }, [adapter]);
	return { root, harness: h };
}

describe("proxy adapter", () => {
	it("lists only allow-listed upstream tools", async () => {
		const { harness } = await setup();
		const names = (await harness.client.listTools()).tools.map((t) => t.name);
		expect(names).toContain("fake_echo");
		expect(names).not.toContain("fake_hidden");
	});

	it("passes the secret to the upstream env but never back to the caller", async () => {
		const { harness } = await setup();
		const r = await harness.client.callTool({
			name: "fake_key",
			arguments: {},
		});
		expect(textOf(r)).toBe("key is [REDACTED]");
	});

	it("drops inline binary content from upstream results", async () => {
		const { harness } = await setup();
		const r = await harness.client.callTool({
			name: "fake_image",
			arguments: {},
		});
		expect(JSON.stringify(r)).not.toContain("iVBORw0KGgo");
		expect(JSON.stringify(r)).toContain("saved to /x.png");
		expect(r.structuredContent).toBeUndefined();
		expect(JSON.stringify(r.content)).toContain("example.invalid/x.png");
	});

	it("refuses input paths outside the allowed roots before the upstream is called", async () => {
		const { harness } = await setup();
		const r = await harness.client.callTool({
			name: "fake_echo",
			arguments: { file_path: "/etc/passwd" },
		});
		expect(r.isError).toBe(true);
		expect(textOf(r)).toMatch(/outside the allowed roots/);
		expect(harness.daemon.engine.list()).toHaveLength(0);
	});

	it("restarts a crashed upstream on the next call", async () => {
		const { harness, root } = await setup();
		const before = JSON.parse(
			textOf(
				await harness.client.callTool({ name: "fake_echo", arguments: {} }),
			),
		);
		const crashed = await harness.client.callTool({
			name: "fake_crash",
			arguments: {},
		});
		expect(crashed.isError).toBe(true);
		expect(textOf(crashed)).toMatch(/Upstream fake failed during fake_crash/);
		const after = await harness.client.callTool({
			name: "fake_echo",
			arguments: { file_path: join(root, "in.png") },
		});
		const parsed = JSON.parse(textOf(after));
		expect(parsed.pid).not.toBe(before.pid);
		expect(parsed.args.file_path).toBe(join(root, "in.png"));
	});
});
