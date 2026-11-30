/**
 * Read-only Google reporting per named project: GA4, Search Console, AdMob,
 * Google Ads. A tool takes a project name and can only query the property that
 * project lists. GA4 and Search Console use a service account
 * (google_service_account); AdMob and Ads use one OAuth login (keygate google auth).
 * API facts checked against Google's docs on 2026-11-30 (Ads API v26; developer
 * tokens were sunset 2026-09-09, so none is sent).
 */
import { z } from "zod";
import { InputError } from "../engine.ts";
import { refreshAccessToken, serviceAccountToken } from "../google-auth.ts";
import { getProject, type Project } from "../projects.ts";
import type { Adapter, CallContext, ToolDef } from "./types.ts";

export const REPORT_OAUTH_SCOPES = [
	"https://www.googleapis.com/auth/admob.report",
	"https://www.googleapis.com/auth/adwords",
];
const SA_SCOPES = [
	"https://www.googleapis.com/auth/analytics.readonly",
	"https://www.googleapis.com/auth/webmasters.readonly",
];

export interface GoogleReportsConfig {
	enabled: boolean;
	ga4Url: string;
	searchConsoleUrl: string;
	urlInspectionUrl: string;
	admobUrl: string;
	adsUrl: string;
	tokenUrl: string;
}

const DATE = z
	.string()
	.regex(
		/^(\d{4}-\d{2}-\d{2}|today|yesterday|\d+daysAgo)$/,
		"YYYY-MM-DD, today, yesterday or NdaysAgo",
	);
const ISO = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "YYYY-MM-DD");

const def = (
	name: string,
	description: string,
	inputSchema: z.ZodObject,
): ToolDef => ({
	name,
	description,
	inputSchema,
	pollIntervalMs: 2000,
	ttlMs: 24 * 3_600_000,
});

const table = (
	columns: string[],
	rows: unknown[][],
	extra: Record<string, unknown> = {},
) => ({
	content: [
		{
			type: "text" as const,
			text: JSON.stringify({ columns, rows, row_count: rows.length, ...extra }),
		},
	],
});

/** Flattens a Google Ads row ({campaign:{id}, metrics:{clicks}}) to dotted keys. */
function flatten(
	o: unknown,
	prefix = "",
	out: Record<string, unknown> = {},
): Record<string, unknown> {
	if (o && typeof o === "object" && !Array.isArray(o)) {
		for (const [k, v] of Object.entries(o))
			flatten(v, prefix ? `${prefix}.${k}` : k, out);
	} else out[prefix] = o;
	return out;
}

export function googleReportsAdapter(
	config: GoogleReportsConfig,
	stateDir: string,
): Adapter {
	const project = (name: unknown, need: keyof Project): Project => {
		const p = getProject(stateDir, String(name));
		if (!p)
			throw new InputError(
				`Unknown project "${name}". Add it with: keygate project set ${name} ...`,
			);
		if (!p[need])
			throw new InputError(
				`Project "${name}" has no ${need} property configured.`,
			);
		return p;
	};

	const saToken = (ctx: CallContext) => {
		const json = ctx.secret("google_service_account");
		if (!json)
			throw new Error(
				'Secret "google_service_account" is not set (paste the service account key JSON).',
			);
		return serviceAccountToken(json, SA_SCOPES, ctx.signal, config.tokenUrl);
	};

	const userToken = (ctx: CallContext) => {
		const [id, secret, refresh] = [
			"google_client_id",
			"google_client_secret",
			"google_refresh_token",
		].map((n) => ctx.secret(n));
		if (!id || !secret || !refresh) {
			throw new Error(
				"Google login missing. Set google_client_id and google_client_secret, then run: keygate google auth",
			);
		}
		return refreshAccessToken(id, secret, refresh, ctx.signal, config.tokenUrl);
	};

	const post = async (
		ctx: CallContext,
		url: string,
		token: string,
		body: unknown,
		headers: Record<string, string> = {},
	) => {
		const res = await fetch(url, {
			method: body === undefined ? "GET" : "POST",
			headers: {
				authorization: `Bearer ${token}`,
				"content-type": "application/json",
				...headers,
			},
			body: body === undefined ? undefined : JSON.stringify(body),
			signal: ctx.signal,
		});
		const text = await res.text();
		let json: unknown;
		try {
			json = JSON.parse(text);
		} catch {
			json = text;
		}
		if (!res.ok) {
			const e = Array.isArray(json) ? json[0] : json;
			const err = (e as { error?: { status?: string; message?: string } })
				?.error;
			throw new Error(
				`Google API ${res.status}${err?.status ? ` ${err.status}` : ""}: ${err?.message ?? text.slice(0, 300)}`,
			);
		}
		return json;
	};

	const tools: ToolDef[] = [
		def(
			"ga4_report",
			"GA4 report for a project (Data API runReport). Dimensions/metrics use GA4 API names (see ga4_metadata), e.g. date, country, pagePath / activeUsers, sessions, screenPageViews, conversions.",
			z.object({
				project: z.string(),
				start_date: DATE,
				end_date: DATE,
				dimensions: z.array(z.string()).max(9).default([]),
				metrics: z.array(z.string()).min(1).max(10),
				limit: z.number().int().min(1).max(10_000).optional(),
				order_by_metric: z.string().optional(),
				ascending: z.boolean().optional(),
			}),
		),
		def(
			"ga4_metadata",
			"List the GA4 dimension and metric API names available for a project's property.",
			z.object({ project: z.string() }),
		),
		def(
			"search_console_query",
			"Search Console performance for a project: clicks, impressions, ctr, position by date/query/page/country/device/searchAppearance. Data lags 2-3 days.",
			z.object({
				project: z.string(),
				start_date: ISO,
				end_date: ISO,
				dimensions: z
					.array(
						z.enum([
							"date",
							"hour",
							"query",
							"page",
							"country",
							"device",
							"searchAppearance",
						]),
					)
					.max(5)
					.default([]),
				type: z
					.enum(["web", "image", "video", "news", "discover", "googleNews"])
					.optional(),
				row_limit: z.number().int().min(1).max(25_000).optional(),
				start_row: z.number().int().min(0).optional(),
				data_state: z.enum(["final", "all"]).optional(),
				filters: z
					.array(
						z.object({
							dimension: z.string(),
							operator: z.enum([
								"equals",
								"notEquals",
								"contains",
								"notContains",
								"includingRegex",
								"excludingRegex",
							]),
							expression: z.string(),
						}),
					)
					.max(10)
					.optional(),
			}),
		),
		def(
			"search_console_sitemaps",
			"List the sitemaps submitted for a project's Search Console property.",
			z.object({ project: z.string() }),
		),
		def(
			"search_console_inspect_url",
			"Index status of one URL in a project's Search Console property (URL Inspection API; 2,000 per day per site).",
			z.object({ project: z.string(), url: z.string().url() }),
		),
		def(
			"admob_report",
			"AdMob network or mediation report for a project's publisher account. Earnings are returned in currency units (converted from micros).",
			z.object({
				project: z.string(),
				report: z.enum(["network", "mediation"]).default("network"),
				start_date: ISO,
				end_date: ISO,
				dimensions: z.array(z.string()).max(10).default(["DATE"]),
				metrics: z.array(z.string()).min(1).max(15),
				max_rows: z.number().int().min(1).max(100_000).optional(),
			}),
		),
		def(
			"google_ads_query",
			"Read-only Google Ads report for a project: one GAQL SELECT query (e.g. SELECT campaign.name, metrics.clicks, metrics.cost_micros FROM campaign WHERE segments.date DURING LAST_30_DAYS).",
			z.object({ project: z.string(), query: z.string().min(10).max(10_000) }),
		),
	];

	return {
		id: "google-reports",
		kind: "native",
		tools: () => tools,

		prepare(tool, args) {
			const need: Record<string, keyof Project> = {
				ga4_report: "ga4",
				ga4_metadata: "ga4",
				search_console_query: "searchConsole",
				search_console_sitemaps: "searchConsole",
				search_console_inspect_url: "searchConsole",
				admob_report: "admob",
				google_ads_query: "ads",
			};
			project(args.project, need[tool]);
			if (
				tool === "google_ads_query" &&
				!/^\s*select\s/i.test(args.query as string)
			) {
				throw new InputError(
					"google_ads_query accepts a single GAQL SELECT query.",
				);
			}
			return args;
		},

		async call(tool, args, ctx) {
			const p = getProject(stateDir, String(args.project)) as Project;
			switch (tool) {
				case "ga4_report": {
					const body = {
						dateRanges: [
							{ startDate: args.start_date, endDate: args.end_date },
						],
						dimensions: (args.dimensions as string[]).map((name) => ({ name })),
						metrics: (args.metrics as string[]).map((name) => ({ name })),
						limit: args.limit ?? 1000,
						...(args.order_by_metric
							? {
									orderBys: [
										{
											metric: { metricName: args.order_by_metric },
											desc: !args.ascending,
										},
									],
								}
							: {}),
					};
					const r = (await post(
						ctx,
						`${config.ga4Url}/properties/${p.ga4}:runReport`,
						await saToken(ctx),
						body,
					)) as {
						dimensionHeaders?: { name: string }[];
						metricHeaders?: { name: string }[];
						rows?: {
							dimensionValues?: { value: string }[];
							metricValues?: { value: string }[];
						}[];
						rowCount?: number;
					};
					const columns = [
						...(r.dimensionHeaders ?? []),
						...(r.metricHeaders ?? []),
					].map((h) => h.name);
					const rows = (r.rows ?? []).map((row) => [
						...(row.dimensionValues ?? []).map((v) => v.value),
						...(row.metricValues ?? []).map((v) => Number(v.value)),
					]);
					return table(columns, rows, {
						total_rows: r.rowCount ?? rows.length,
					});
				}
				case "ga4_metadata": {
					const r = (await post(
						ctx,
						`${config.ga4Url}/properties/${p.ga4}/metadata`,
						await saToken(ctx),
						undefined,
					)) as {
						dimensions?: { apiName: string }[];
						metrics?: { apiName: string }[];
					};
					const out = {
						dimensions: (r.dimensions ?? []).map((d) => d.apiName),
						metrics: (r.metrics ?? []).map((m) => m.apiName),
					};
					return { content: [{ type: "text", text: JSON.stringify(out) }] };
				}
				case "search_console_query": {
					const site = encodeURIComponent(p.searchConsole as string);
					const body = {
						startDate: args.start_date,
						endDate: args.end_date,
						dimensions: args.dimensions,
						...(args.type ? { type: args.type } : {}),
						rowLimit: args.row_limit ?? 1000,
						...(args.start_row ? { startRow: args.start_row } : {}),
						...(args.data_state ? { dataState: args.data_state } : {}),
						...(args.filters
							? {
									dimensionFilterGroups: [
										{ groupType: "and", filters: args.filters },
									],
								}
							: {}),
					};
					const r = (await post(
						ctx,
						`${config.searchConsoleUrl}/sites/${site}/searchAnalytics/query`,
						await saToken(ctx),
						body,
					)) as {
						rows?: {
							keys?: string[];
							clicks: number;
							impressions: number;
							ctr: number;
							position: number;
						}[];
					};
					const columns = [
						...(args.dimensions as string[]),
						"clicks",
						"impressions",
						"ctr",
						"position",
					];
					const rows = (r.rows ?? []).map((row) => [
						...(row.keys ?? []),
						row.clicks,
						row.impressions,
						row.ctr,
						row.position,
					]);
					return table(columns, rows);
				}
				case "search_console_sitemaps": {
					const site = encodeURIComponent(p.searchConsole as string);
					const r = await post(
						ctx,
						`${config.searchConsoleUrl}/sites/${site}/sitemaps`,
						await saToken(ctx),
						undefined,
					);
					return { content: [{ type: "text", text: JSON.stringify(r) }] };
				}
				case "search_console_inspect_url": {
					const r = (await post(
						ctx,
						config.urlInspectionUrl,
						await saToken(ctx),
						{ siteUrl: p.searchConsole, inspectionUrl: args.url },
					)) as {
						inspectionResult?: unknown;
					};
					return {
						content: [
							{ type: "text", text: JSON.stringify(r.inspectionResult ?? r) },
						],
					};
				}
				case "admob_report": {
					const d = (s: string) => {
						const [year, month, day] = s.split("-").map(Number);
						return { year, month, day };
					};
					const body = {
						reportSpec: {
							dateRange: {
								startDate: d(args.start_date as string),
								endDate: d(args.end_date as string),
							},
							dimensions: args.dimensions,
							metrics: args.metrics,
							...(args.max_rows ? { maxReportRows: args.max_rows } : {}),
						},
					};
					const kind =
						args.report === "mediation" ? "mediationReport" : "networkReport";
					const r = (await post(
						ctx,
						`${config.admobUrl}/accounts/${p.admob}/${kind}:generate`,
						await userToken(ctx),
						body,
					)) as {
						row?: {
							dimensionValues?: Record<
								string,
								{ value?: string; displayLabel?: string }
							>;
							metricValues?: Record<
								string,
								{
									integerValue?: string;
									doubleValue?: number;
									microsValue?: string;
								}
							>;
						};
						footer?: { matchingRowCount?: string };
					}[];
					const dims = args.dimensions as string[];
					const mets = args.metrics as string[];
					const rows = r
						.filter((x) => x.row)
						.map((x) => [
							...dims.map(
								(k) =>
									x.row?.dimensionValues?.[k]?.displayLabel ??
									x.row?.dimensionValues?.[k]?.value ??
									null,
							),
							...mets.map((k) => {
								const v = x.row?.metricValues?.[k];
								if (!v) return null;
								if (v.microsValue !== undefined)
									return Number(v.microsValue) / 1e6;
								return v.integerValue !== undefined
									? Number(v.integerValue)
									: (v.doubleValue ?? null);
							}),
						]);
					const footer = r.find((x) => x.footer)?.footer;
					return table([...dims, ...mets], rows, {
						matching_rows: Number(footer?.matchingRowCount ?? rows.length),
					});
				}
				case "google_ads_query": {
					const ads = p.ads as NonNullable<Project["ads"]>;
					const r = (await post(
						ctx,
						`${config.adsUrl}/customers/${ads.customerId}/googleAds:searchStream`,
						await userToken(ctx),
						{ query: args.query },
						ads.loginCustomerId
							? { "login-customer-id": ads.loginCustomerId }
							: {},
					)) as { results?: unknown[] }[];
					const flat = r
						.flatMap((chunk) => chunk.results ?? [])
						.map((row) => flatten(row));
					const columns = [...new Set(flat.flatMap((row) => Object.keys(row)))];
					return table(
						columns,
						flat.map((row) => columns.map((c) => row[c] ?? null)),
					);
				}
				default:
					throw new Error(`Unknown tool: ${tool}`);
			}
		},
	};
}
