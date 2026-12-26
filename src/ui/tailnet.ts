/**
 * Login without a link for the owner's own devices.
 *
 * A second HTTPS listener, bound only to this machine's Tailscale addresses,
 * where every connection has the device's real address as its peer (behind
 * `tailscale serve` that address would only be a header, which any local
 * program can send). Tailscale is asked whose device it is; a listed login gets
 * a session cookie for the same host name, so the UI address stays fixed.
 * Connections from this machine itself are refused: any program here could
 * make one. The listener serves nothing else.
 */
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createServer, type Server } from "node:https";
import type { AddressInfo } from "node:net";
import { BlockList, isIPv6 } from "node:net";
import { networkInterfaces } from "node:os";
import { createSecureContext } from "node:tls";
import { promisify } from "node:util";
import { log } from "../log.ts";

const APP_CLI = "/Applications/Tailscale.app/Contents/MacOS/Tailscale";
const RETRY_MS = 30_000;
const CERT_MS = 12 * 3_600_000;
const MAX_ASKING = 4;

const run = promisify(execFile);
const command = async (file: string, ...args: string[]) =>
	(
		await run(file, args, {
			timeout: 20_000,
			killSignal: "SIGKILL",
			// Without this the app's binary is no command line under launchd.
			env: { ...process.env, TAILSCALE_BE_CLI: "1" },
		})
	).stdout;
const tailscale = (...args: string[]) =>
	command(existsSync(APP_CLI) ? APP_CLI : "tailscale", ...args);

/** The ranges Tailscale assigns device addresses from. */
const range = new BlockList();
range.addSubnet("100.64.0.0", 10, "ipv4");
range.addSubnet("fd7a:115c:a1e0::", 48, "ipv6");
export const isTailnetAddress = (ip: string) =>
	range.check(ip, isIPv6(ip) ? "ipv6" : "ipv4");

const ownAddresses = (only: (name: string) => boolean = () => true) =>
	Object.entries(networkInterfaces()).flatMap(([name, l]) =>
		only(name) ? (l ?? []).map((a) => a.address) : [],
	);
const isTunnel = (name: string) => name.startsWith("utun");

export interface Peer {
	login: string;
	/** DNS name of the device, without the trailing dot. */
	device: string;
	tagged: boolean;
}

/** What the listener needs from the system; replaced in tests. */
export interface TailnetDeps {
	/** Addresses to listen on; empty while Tailscale is down. */
	listenOn(): string[];
	isOwn(ip: string): boolean;
	/** Whose device has this address; rejects when it is not a tailnet peer. */
	whois(ip: string): Promise<Peer>;
	/** Certificate and key of the host name, as one PEM text. */
	cert(host: string): Promise<string>;
}

const system: TailnetDeps = {
	// Only on the tunnel, where WireGuard vouches for the peer's address. A LAN
	// can hand out addresses of the same ranges, and there anyone can claim one.
	listenOn: () => ownAddresses(isTunnel).filter(isTailnetAddress),
	isOwn: (ip) => ownAddresses().includes(ip),
	async whois(ip) {
		if (!isTailnetAddress(ip)) throw new Error("not a Tailscale address");
		const route = await command(
			"/sbin/route",
			...["-n", "get", isIPv6(ip) ? "-inet6" : "-inet", ip],
		);
		if (!isTunnel(/interface: (\S+)/.exec(route)?.[1] ?? ""))
			throw new Error("not reached through the tunnel");
		const r = JSON.parse(await tailscale("whois", "--json", ip)) as {
			Node: { Name: string; Tags?: string[] | null };
			UserProfile: { LoginName: string };
		};
		return {
			login: r.UserProfile.LoginName,
			device: r.Node.Name.replace(/\.$/, ""),
			tagged: (r.Node.Tags ?? []).length > 0,
		};
	},
	cert: (host) =>
		tailscale("cert", "--cert-file", "-", "--key-file", "-", host),
};

export interface TailnetLogin {
	/** Settles after the first attempt to listen. */
	ready: Promise<void>;
	/** Where to send a browser that has no session; undefined while not listening. */
	url(): string | undefined;
	close(): void;
}

export function startTailnetLogin(
	o: {
		/** The UI's host name on the tailnet, as served by `tailscale serve`. */
		host: string;
		port: number;
		logins: string[];
		/** Starts a session and returns its Set-Cookie value. */
		newSession(): string;
	},
	deps: TailnetDeps = system,
): TailnetLogin {
	const logins = new Set(o.logins.map((l) => l.toLowerCase()));
	const servers = new Map<string, Server>();
	let pem: string | undefined;
	let pemAt = 0;
	let lastError = "";
	let closed = false;

	// Each question to Tailscale is a process: one per device, few in all.
	const asking = new Map<string, Promise<Peer | undefined>>();
	const whois = (ip: string) => {
		const known = asking.get(ip);
		if (known) return known;
		if (asking.size >= MAX_ASKING) return Promise.resolve(undefined);
		const answer = deps
			.whois(ip)
			.catch(() => undefined)
			.finally(() => asking.delete(ip));
		asking.set(ip, answer);
		return answer;
	};

	const refusal = async (req: IncomingMessage): Promise<string | undefined> => {
		const ip = req.socket.remoteAddress ?? "";
		if (!ip || deps.isOwn(ip))
			return "This is the gateway machine itself. Run `keygate ui` here and open the printed link.";
		const peer = await whois(ip);
		if (
			!peer ||
			peer.tagged ||
			peer.device.toLowerCase() === o.host.toLowerCase() ||
			!logins.has(peer.login.toLowerCase())
		)
			return "This device is not on the login list. Run `keygate ui` on the gateway machine and open the printed link.";
		return undefined;
	};

	const handle = async (req: IncomingMessage, res: ServerResponse) => {
		const port = req.socket.localPort;
		res.setHeader(
			"content-security-policy",
			"default-src 'none'; frame-ancestors 'none'",
		);
		res.setHeader("x-content-type-options", "nosniff");
		res.setHeader("referrer-policy", "no-referrer");
		res.setHeader("cache-control", "no-store");
		if (req.headers.host !== `${o.host}:${port}`)
			return res.writeHead(403).end("Forbidden");
		if (req.method !== "GET" || req.url !== "/")
			return res.writeHead(404).end();
		// Other sites may link here, but not load this in the background.
		if ((req.headers["sec-fetch-dest"] ?? "document") !== "document")
			return res.writeHead(403).end("Forbidden");
		const why = await refusal(req);
		if (why)
			return res.writeHead(403, { "content-type": "text/plain" }).end(why);
		// A page, not a redirect: after a link from another site the browser would
		// withhold the SameSite=Strict cookie for the whole redirect chain.
		// `?in` tells the UI not to send a browser that drops cookies back here.
		const home = `https://${o.host}/?in`;
		return res
			.writeHead(200, {
				"content-type": "text/html; charset=utf-8",
				"set-cookie": o.newSession(),
			})
			.end(
				`<!doctype html><title>keygate</title><meta http-equiv="refresh" content="0;url=${home}"><a href="${home}">keygate</a>`,
			);
	};

	const listen = (address: string, cert: string) =>
		new Promise<void>((resolve, reject) => {
			const server = createServer({ cert, key: cert }, (req, res) => {
				handle(req, res).catch(() => res.destroy());
			});
			server.maxConnections = 50;
			server.once("error", reject);
			server.listen(o.port, address, () => {
				server.off("error", reject);
				server.on("error", () => servers.delete(address));
				if (closed) server.close();
				else servers.set(address, server);
				resolve();
			});
		});

	/** Follows Tailscale coming up, going down or changing address, and renews the certificate. */
	const sync = async () => {
		const wanted = deps.listenOn();
		for (const [address, server] of servers) {
			if (wanted.includes(address)) continue;
			server.close();
			server.closeAllConnections();
			servers.delete(address);
		}
		if (!wanted.length) return;
		if (!pem || Date.now() - pemAt > CERT_MS) {
			const fresh = await deps.cert(o.host);
			createSecureContext({ cert: fresh, key: fresh }); // throws if it is not one
			pem = fresh;
			pemAt = Date.now();
			for (const s of servers.values())
				s.setSecureContext({ cert: pem, key: pem });
		}
		let failed: unknown;
		for (const address of wanted) {
			if (servers.has(address) || closed) continue;
			try {
				await listen(address, pem);
				log("info", `keygate ui login for tailnet devices on ${address}`);
			} catch (err) {
				failed = err;
			}
		}
		if (failed) throw failed;
	};

	let busy = false;
	const tick = async () => {
		if (busy || closed) return;
		busy = true;
		try {
			await sync();
			lastError = "";
		} catch (err) {
			// The command line in the message is noise; the first line says what failed.
			const message = (err instanceof Error ? err.message : String(err)).split(
				"\n",
			)[0];
			if (message !== lastError) log("warn", `tailnet login: ${message}`);
			lastError = message;
		} finally {
			busy = false;
		}
	};
	const ready = tick();
	const timer = setInterval(() => void tick(), RETRY_MS);
	timer.unref();

	return {
		ready,
		url() {
			const first = servers.values().next().value;
			return first
				? `https://${o.host}:${(first.address() as AddressInfo).port}/`
				: undefined;
		},
		close() {
			closed = true;
			clearInterval(timer);
			for (const s of servers.values()) {
				s.close();
				s.closeAllConnections();
			}
			servers.clear();
		},
	};
}
