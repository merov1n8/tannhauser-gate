import { createVerify, generateKeyPairSync } from "node:crypto";
import { mkdirSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { setProject } from "../src/projects.ts";
import { googleReportsAdapter } from "../src/providers/google-reports.ts";
import { setSecret } from "../src/secrets.ts";
import { type Harness, harness, testConfig, textOf } from "./helpers.ts";

let h: Harness | undefined;
let server: Server | undefined;
afterEach(async () => {
	await h?.close();
	h = undefined;
	await new Promise<void>((r) => (server ? server.close(() => r()) : r()));
	server = undefined;
});

const { privateKey, publicKey } = generateKeyPairSync("rsa", {
	modulusLength: 2048,
});

/** A local stand-in for Google's token endpoint and the four reporting APIs. */
async function fakeGoogle() {
	const seen: {
		url: string;
		headers: Record<string, unknown>;
		body: string;
	}[] = [];
	const s = createServer(async (req, res) => {
		let body = "";
		for await (const c of req) body += c;
		seen.push({ url: req.url ?? "", headers: req.headers, body });
		const json = (o: unknown) =>
			res
				.writeHead(200, { "content-type": "application/json" })
				.end(JSON.stringify(o));
		if (req.url === "/token") {
			const p = new URLSearchParams(body);
			if (p.get("grant_type") === "refresh_token")
				return json({ access_token: "user-token", expires_in: 3600 });
			const [hdr, claims, sig] = (p.get("assertion") ?? "").split(".");
			const ok = createVerify("RSA-SHA256")
				.update(`${hdr}.${claims}`)
				.verify(publicKey, Buffer.from(sig, "base64url"));
			const c = JSON.parse(Buffer.from(claims, "base64url").toString());
			if (!ok || !c.scope.includes("analytics.readonly"))
				return res
					.writeHead(400)
					.end(JSON.stringify({ error: "invalid_grant" }));
			return json({ access_token: "sa-token", expires_in: 3600 });
		}
		if (req.url === "/ga4/properties/123456789:runReport")
			return json({
				dimensionHeaders: [{ name: "country" }],
				metricHeaders: [{ name: "activeUsers", type: "TYPE_INTEGER" }],
				rows: [
					{
						dimensionValues: [{ value: "Hungary" }],
						metricValues: [{ value: "42" }],
					},
				],
				rowCount: 1,
			});
		if (req.url === "/gsc/sites/sc-domain%3Aexample.com/searchAnalytics/query")
			return json({
				rows: [
					{
						keys: ["keygate"],
						clicks: 3,
						impressions: 40,
						ctr: 0.075,
						position: 4.2,
					},
				],
			});
		if (
			req.url === "/admob/accounts/pub-1234567890123456/networkReport:generate"
		)
			return json([
				{ header: {} },
				{
					row: {
						dimensionValues: { DATE: { value: "20261129" } },
						metricValues: {
							ESTIMATED_EARNINGS: { microsValue: "1250000" },
							IMPRESSIONS: { integerValue: "900" },
						},
					},
				},
				{ footer: { matchingRowCount: "1" } },
			]);
		if (req.url === "/ads/customers/1234567890/googleAds:searchStream")
			return json([
				{
					results: [
						{ campaign: { name: "Launch" }, metrics: { clicks: "17" } },
					],
				},
			]);
		res
			.writeHead(404)
			.end(
				JSON.stringify({ error: { status: "NOT_FOUND", message: req.url } }),
			);
	});
	server = s;
	await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
	return {
		base: `http://127.0.0.1:${(s.address() as AddressInfo).port}`,
		seen,
	};
}

async function setup() {
	const g = await fakeGoogle();
	const cfg = testConfig();
	mkdirSync(cfg.stateDir, { recursive: true });
	setSecret(
		cfg.stateDir,
		"google_service_account",
		JSON.stringify({
			client_email: "kg@p.iam.gserviceaccount.com",
			private_key: privateKey.export({ type: "pkcs8", format: "pem" }),
		}),
	);
	for (const [k, v] of [
		["google_client_id", "cid"],
		["google_client_secret", "csecret"],
		["google_refresh_token", "1//refresh-token-value-0123456789"],
	])
		setSecret(cfg.stateDir, k, v);
	setProject(cfg.stateDir, "site", {
		ga4: "123456789",
		searchConsole: "sc-domain:example.com",
		admob: "pub-1234567890123456",
		ads: { customerId: "1234567890", loginCustomerId: "9876543210" },
	});
	setProject(cfg.stateDir, "other", { ga4: "555555555" });
	const adapter = googleReportsAdapter(
		{
			enabled: true,
			ga4Url: `${g.base}/ga4`,
			searchConsoleUrl: `${g.base}/gsc`,
			urlInspectionUrl: `${g.base}/inspect`,
			admobUrl: `${g.base}/admob`,
			adsUrl: `${g.base}/ads`,
			tokenUrl: `${g.base}/token`,
		},
		cfg.stateDir,
	);
	h = await harness(cfg, [adapter]);
	const call = async (name: string, args: Record<string, unknown>) => {
		const r = await h?.client.callTool({ name, arguments: args });
		return { r, text: textOf(r) };
	};
	return { ...g, call };
}

describe("google reports adapter", () => {
	it("GA4 via a signed service-account JWT, returned as a table", async () => {
		const g = await setup();
		const { text } = await g.call("ga4_report", {
			project: "site",
			start_date: "7daysAgo",
			end_date: "yesterday",
			dimensions: ["country"],
			metrics: ["activeUsers"],
		});
		expect(JSON.parse(text)).toMatchObject({
			columns: ["country", "activeUsers"],
			rows: [["Hungary", 42]],
		});
		expect(
			g.seen.find((s) => s.url.endsWith(":runReport"))?.headers.authorization,
		).toBe("Bearer sa-token");
	});

	it("Search Console with an encoded domain property", async () => {
		const g = await setup();
		const { text } = await g.call("search_console_query", {
			project: "site",
			start_date: "2026-11-01",
			end_date: "2026-11-28",
			dimensions: ["query"],
		});
		expect(JSON.parse(text).rows).toEqual([["keygate", 3, 40, 0.075, 4.2]]);
	});

	it("AdMob earnings converted from micros", async () => {
		const g = await setup();
		const { text } = await g.call("admob_report", {
			project: "site",
			start_date: "2026-11-29",
			end_date: "2026-11-29",
			dimensions: ["DATE"],
			metrics: ["ESTIMATED_EARNINGS", "IMPRESSIONS"],
		});
		expect(JSON.parse(text).rows).toEqual([["20261129", 1.25, 900]]);
		const body = JSON.parse(
			g.seen.find((s) => s.url.includes("networkReport"))?.body ?? "{}",
		);
		expect(body.reportSpec.dateRange.startDate).toEqual({
			year: 2026,
			month: 11,
			day: 29,
		});
	});

	it("Google Ads GAQL with the manager header and no developer token", async () => {
		const g = await setup();
		const { text } = await g.call("google_ads_query", {
			project: "site",
			query: "SELECT campaign.name, metrics.clicks FROM campaign",
		});
		expect(JSON.parse(text)).toMatchObject({
			columns: ["campaign.name", "metrics.clicks"],
			rows: [["Launch", "17"]],
		});
		const req = g.seen.find((s) => s.url.includes("searchStream"));
		expect(req?.headers["login-customer-id"]).toBe("9876543210");
		expect(req?.headers["developer-token"]).toBeUndefined();
	});

	it("refuses unknown projects, missing properties and non-SELECT queries before calling Google", async () => {
		const g = await setup();
		expect(
			(
				await g.call("ga4_report", {
					project: "nope",
					start_date: "today",
					end_date: "today",
					metrics: ["activeUsers"],
				})
			).text,
		).toMatch(/Unknown project/);
		expect(
			(await g.call("search_console_sitemaps", { project: "other" })).text,
		).toMatch(/no searchConsole/);
		expect(
			(
				await g.call("google_ads_query", {
					project: "site",
					query: "mutate campaign set status",
				})
			).text,
		).toMatch(/SELECT/);
		expect(g.seen).toHaveLength(0);
	});
});
