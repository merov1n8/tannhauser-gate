import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { get as httpGet } from "node:http";
import { request } from "node:https";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { type Daemon, startDaemon } from "../src/daemon.ts";
import { startUi } from "../src/ui/server.ts";
import {
	isTailnetAddress,
	type Peer,
	startTailnetLogin,
	type TailnetDeps,
	type TailnetLogin,
} from "../src/ui/tailnet.ts";
import { testConfig, tmp } from "./helpers.ts";

const HOST = "mini.tail1234.ts.net";
const dir = tmp("cert");
execFileSync(
	"openssl",
	[
		...["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "2"],
		...["-subj", `/CN=${HOST}`],
		...["-keyout", join(dir, "k.pem"), "-out", join(dir, "c.pem")],
	],
	{ stdio: "ignore" },
);
const pem = ["c.pem", "k.pem"]
	.map((f) => readFileSync(join(dir, f), "utf8"))
	.join("");

let login: TailnetLogin | undefined;
afterEach(() => login?.close());

const laptop: Peer = {
	login: "Owner@GitHub",
	device: "laptop.tail1234.ts.net",
	tagged: false,
};

async function start(peer: Peer | undefined, over: Partial<TailnetDeps> = {}) {
	let sessions = 0;
	login = startTailnetLogin(
		{
			host: HOST,
			port: 0,
			logins: ["owner@github"],
			newSession: () => `kg_session=s${++sessions}; Secure`,
		},
		{
			listenOn: () => ["127.0.0.1"],
			isOwn: () => false,
			whois: async () => {
				if (!peer) throw new Error("peer not found");
				return peer;
			},
			cert: async () => pem,
			...over,
		},
	);
	await login.ready;
	const port = Number(new URL(login.url() ?? "https://x:1").port);
	const get = (
		path = "/",
		headers: Record<string, string> = {},
		method = "GET",
	) =>
		new Promise<{ status?: number; cookie?: string[]; body: string }>(
			(resolve, reject) => {
				const req = request(
					{
						host: "127.0.0.1",
						port,
						path,
						method,
						rejectUnauthorized: false,
						headers: { host: `${HOST}:${port}`, ...headers },
					},
					(res) => {
						let body = "";
						res.on("data", (c) => (body += c));
						res.on("end", () =>
							resolve({
								status: res.statusCode,
								cookie: res.headers["set-cookie"],
								body,
							}),
						);
					},
				);
				req.on("error", reject);
				req.end();
			},
		);
	return { get, sessions: () => sessions };
}

describe("tailnet login", () => {
	it("gives a listed account's device a session and sends it to the fixed address", async () => {
		const t = await start(laptop);
		const r = await t.get();
		expect(r.status).toBe(200);
		expect(r.cookie).toEqual(["kg_session=s1; Secure"]);
		expect(r.body).toContain(`url=https://${HOST}/?in"`);
	});

	it("refuses this machine, other accounts, tagged devices and unknown peers", async () => {
		const cases: [Peer | undefined, Partial<TailnetDeps>][] = [
			[laptop, { isOwn: () => true }],
			[{ ...laptop, device: HOST }, {}],
			[{ ...laptop, login: "someone@github" }, {}],
			[{ ...laptop, tagged: true }, {}],
			[undefined, {}],
		];
		for (const [peer, over] of cases) {
			const t = await start(peer, over);
			// No header can stand in for the connecting address.
			const r = await t.get("/", {
				"x-forwarded-for": "100.64.0.9",
				"tailscale-user-login": "owner@github",
			});
			expect([r.status, r.cookie, t.sessions()]).toEqual([403, undefined, 0]);
			login?.close();
		}
	});

	it("answers only GET / for its own host name", async () => {
		const t = await start(laptop);
		expect((await t.get("/", { host: "evil.example" })).status).toBe(403);
		expect((await t.get("/api/status")).status).toBe(404);
		expect((await t.get("//")).status).toBe(404);
		expect((await t.get("/", {}, "POST")).status).toBe(404);
		expect(t.sessions()).toBe(0);
	});

	it("is simply absent while Tailscale is down or gives no certificate", async () => {
		await start(laptop, { listenOn: () => [] });
		expect(login?.url()).toBeUndefined();
		await start(laptop, {
			cert: async () => {
				throw new Error("no cert");
			},
		});
		expect(login?.url()).toBeUndefined();
	});

	it("recovers from a wrong certificate answer and from one taken address", async () => {
		const bad = await start(laptop, {
			cert: async () => "GUI failed to start",
		});
		expect(login?.url()).toBeUndefined();
		expect(bad.sessions()).toBe(0);
		await start(laptop, { listenOn: () => ["203.0.113.1", "127.0.0.1"] });
		expect(login?.url()).toBeDefined();
	});

	it("is not loaded in the background and asks once per device at a time", async () => {
		let asked = 0;
		const t = await start(laptop, {
			whois: async () => {
				asked++;
				await new Promise((r) => setTimeout(r, 100));
				return laptop;
			},
		});
		const image = await t.get("/", { "sec-fetch-dest": "image" });
		expect([image.status, asked]).toEqual([403, 0]);
		const all = await Promise.all([1, 2, 3, 4, 5].map(() => t.get()));
		expect(all.map((r) => r.status)).toEqual([200, 200, 200, 200, 200]);
		expect(asked).toBe(1);
	});

	it("knows Tailscale's address ranges", () => {
		for (const ip of ["100.64.0.1", "100.127.255.254", "fd7a:115c:a1e0::1"])
			expect(isTailnetAddress(ip)).toBe(true);
		for (const ip of ["100.63.0.1", "100.128.0.1", "192.168.0.2", "::1", ""])
			expect(isTailnetAddress(ip)).toBe(false);
	});

	it("is where the UI sends a browser without a session, and nothing else", async () => {
		const cfg = testConfig();
		const daemon: Daemon = await startDaemon(cfg, []);
		const ui = await startUi({
			engine: daemon.engine,
			stateDir: cfg.stateDir,
			port: 0,
			allowedHosts: [HOST],
			tailscaleLogins: ["owner@github"],
			loginPort: 0,
			tailnet: {
				listenOn: () => ["127.0.0.1"],
				isOwn: () => false,
				whois: async () => laptop,
				cert: async () => pem,
			},
			allowedRoots: () => [],
			outputDir: () => "",
		});
		login = ui.login;
		await login?.ready;
		const get = (path: string, headers: Record<string, string>) =>
			new Promise<[number | undefined, string | undefined]>((resolve) => {
				httpGet({ host: "127.0.0.1", port: ui.port, path, headers }, (res) => {
					res.resume();
					resolve([res.statusCode, res.headers.location]);
				});
			});
		const proxied = { host: HOST, "tailscale-user-login": "owner@github" };
		expect(await get("/", proxied)).toEqual([303, ui.login?.url()]);
		// A browser that drops cookies comes back with the mark and stops here.
		expect(await get("/?in", proxied)).toEqual([401, undefined]);
		expect(await get("/api/status", proxied)).toEqual([401, undefined]);
		expect(await get("/", { host: `127.0.0.1:${ui.port}` })).toEqual([
			401,
			undefined,
		]);
		ui.server.closeAllConnections();
		ui.server.close();
		await daemon.close();
	});
});
