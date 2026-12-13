// Fixture rows for the /infra/vercel lab frames: four projects (one erroring, one with no traces,
// one forwarded but silent), AI Gateway usage across three models, team builds, one project's
// detail, functions and dependencies, and Speed Insights and Web Analytics readings.

import {
	VercelAiGatewayResponse,
	VercelDeploymentSummary,
	VercelSpeedInsightsResponse,
	VercelWebAnalyticsResponse,
	VercelDrainStatus,
	VercelInfraBreakdownResponse,
	VercelInfraProjectDetailResponse,
	VercelIntegrationStatus,
	VercelProjectStatus,
	VercelTeam,
	type VercelAiGatewayBucket,
	type VercelInfraDependency,
	type VercelInfraFunction,
	type VercelInfraFunctionBucket,
	type VercelInfraLatencyBucket,
	type VercelInfraProject,
	type VercelInfraRequestBucket,
} from "@maple/domain/http"
import { DateTime, Number as Num, Option, Array as Arr, String as Str } from "effect"

const NOW = DateTime.nowUnsafe().epochMilliseconds
const MINUTE = 60_000
const HOUR = Num.multiply(60, MINUTE)
const BUCKET_MS = Num.multiply(15, MINUTE)
const BUCKETS = 96

const deployment = (
	id: string,
	state: string,
	branch: string,
	commitMessage: string,
	ageMs: number,
	target: string | null = "production",
) =>
	new VercelDeploymentSummary({
		id,
		projectId: `prj_${Str.split(id, "-")[0]}`,
		url: `${id}.vercel.app`,
		target,
		state,
		branch,
		commitSha: `${Str.replace(/\W/g, "")(id)}9f3c2a1b7d`,
		commitMessage,
		creator: "rmoreau",
		createdAt: Num.subtract(NOW, ageMs),
		buildingAt: state === "QUEUED" ? null : Num.sum(Num.subtract(NOW, ageMs), 4_000),
		// A failed build is ready when it stopped.
		readyAt:
			state === "READY"
				? Num.sum(Num.subtract(NOW, ageMs), 94_000)
				: state === "ERROR"
					? Num.sum(Num.subtract(NOW, ageMs), 41_000)
					: null,
		errorCode: state === "ERROR" ? "BUILD_FAILED" : null,
		errorMessage: state === "ERROR" ? 'Command "vite build" exited with 1' : null,
		inspectorUrl: `https://vercel.com/acme/${id}`,
	})

const project = (
	id: string,
	name: string,
	framework: string | null,
	production: VercelDeploymentSummary | null,
	forwarded = true,
) =>
	new VercelProjectStatus({
		id,
		name,
		framework,
		forwarded,
		productionDeployment: production,
		latestDeployment: production,
	})

export const VERCEL_STATUS = new VercelIntegrationStatus({
	connected: true,
	team: new VercelTeam({ id: "team_acme", slug: "acme", name: "Acme" }),
	projectScope: "all",
	projectIds: [],
	samplingRate: 1,
	logsEnabled: true,
	tracesEnabled: true,
	aiGatewayEnabled: true,
	speedInsightsEnabled: false,
	webAnalyticsEnabled: false,
	auditLogEnabled: false,
	drains: {
		logs: new VercelDrainStatus({ id: "drn_logs", status: "enabled", lastError: null }),
		traces: new VercelDrainStatus({ id: "drn_traces", status: "enabled", lastError: null }),
		aiGateway: new VercelDrainStatus({ id: "drn_ai_gateway", status: "enabled", lastError: null }),
		speedInsights: null,
		webAnalytics: null,
		auditLog: null,
	},
	projects: [
		project(
			"prj_storefront",
			"storefront",
			"nextjs",
			deployment(
				"storefront-k2",
				"READY",
				"main",
				"Checkout: retry card tokenization",
				Num.multiply(3, HOUR),
			),
		),
		project(
			"prj_api",
			"api",
			"hono",
			deployment(
				"api-x8",
				"READY",
				"main",
				"Move rate limits to the edge config",
				Num.multiply(26, HOUR),
			),
		),
		project(
			"prj_docs",
			"docs",
			"astro",
			deployment(
				"docs-p1",
				"READY",
				"main",
				"Docs: AI Gateway setup page",
				Num.multiply(Num.multiply(4, 24), HOUR),
			),
		),
		project(
			"prj_admin",
			"admin",
			"vite",
			deployment("admin-q4", "ERROR", "feat/audit-log", "Audit log table", Num.multiply(40, MINUTE)),
		),
		project("prj_marketing", "marketing-legacy", "gatsby", null, false),
	],
	authFailed: false,
	connectedAt: Num.subtract(NOW, Num.multiply(Num.multiply(30, 24), HOUR)),
	lastSuccessAt: Num.subtract(NOW, Num.multiply(2, MINUTE)),
	lastError: null,
})

const infraProject = (
	projectId: string,
	projectName: string,
	requests: number,
	share5xx: number,
	cacheHits: number,
	cacheLookups: number,
	errorLogs: number,
	p95DurationMs: number | null,
	invocations = 0,
	coldStarts = 0,
): VercelInfraProject => ({
	projectId,
	projectName,
	serviceName: projectName,
	requests,
	requests4xx: Num.round(Num.multiply(requests, 0.02), 0),
	requests5xx: Num.round(Num.multiply(requests, share5xx), 0),
	cacheHits,
	cacheLookups,
	errorLogs,
	lastSeen: DateTime.formatIso(DateTime.makeUnsafe(Num.subtract(NOW, MINUTE))),
	p50DurationMs: p95DurationMs === null ? null : Num.divideUnsafe(p95DurationMs, 4),
	p95DurationMs,
	invocations,
	coldStarts,
})

/** `admin` is forwarded and silent: it has no row. */
export const VERCEL_PROJECTS: ReadonlyArray<VercelInfraProject> = [
	infraProject(
		"prj_storefront",
		"storefront",
		1_284_000,
		0.002,
		702_000,
		980_000,
		214,
		182,
		412_000,
		2_900,
	),
	infraProject("prj_api", "api", 642_000, 0.064, 0, 0, 3_120, 412, 640_000, 38_400),
	infraProject("prj_docs", "docs", 211_000, 0, 198_000, 205_000, 0, null),
]

/** A traces-only connection: projects arrive with latency and no request counts. */
export const VERCEL_TRACES_ONLY_STATUS = new VercelIntegrationStatus({
	...VERCEL_STATUS,
	logsEnabled: false,
	drains: { ...VERCEL_STATUS.drains, logs: null },
})
export const VERCEL_TRACES_ONLY_PROJECTS: ReadonlyArray<VercelInfraProject> = [
	infraProject("prj_storefront", "", 0, 0, 0, 0, 0, 182),
	infraProject("prj_api", "", 0, 0, 0, 0, 0, 412),
]

const wave = (i: number, base: number) =>
	Num.round(
		Num.multiply(
			base,
			Num.sum(
				1,
				Num.multiply(
					0.6,
					Math.sin(
						Num.subtract(
							Num.multiply(Num.multiply(Num.divideUnsafe(i, BUCKETS), Math.PI), 2),
							1.2,
						),
					),
				),
			),
		),
		0,
	)
const bucketAt = (i: number) =>
	DateTime.formatIso(
		DateTime.makeUnsafe(
			Num.multiply(
				Math.floor(
					Num.divideUnsafe(
						Num.subtract(NOW, Num.multiply(Num.subtract(BUCKETS, i), BUCKET_MS)),
						BUCKET_MS,
					),
				),
				BUCKET_MS,
			),
		),
	)

export const VERCEL_BUCKETS: ReadonlyArray<VercelInfraRequestBucket> = Array.from(
	{ length: BUCKETS },
	(_, i) => {
		const requests = wave(i, 22_000)
		const spike = i > 70 && i < 76 ? 0.08 : 0.004
		const requests5xx = Num.round(Num.multiply(requests, spike), 0)
		const requests4xx = Num.round(Num.multiply(requests, 0.02), 0)
		const requests3xx = Num.round(Num.multiply(requests, 0.05), 0)
		return {
			bucket: bucketAt(i),
			requests,
			requests2xx: Num.subtract(
				Num.subtract(Num.subtract(Num.subtract(requests, requests5xx), requests4xx), requests3xx),
				12,
			),
			requests3xx,
			requests4xx,
			requests5xx,
			cacheHits: Num.round(Num.multiply(requests, i > 70 && i < 76 ? 0.42 : 0.74), 0),
			cacheLookups: Num.round(Num.multiply(requests, 0.85), 0),
			errorLogs: Num.sum(Num.round(Num.multiply(requests5xx, 0.7), 0), 2),
		}
	},
)

/** Edge and function latency for the same buckets; invocations slow and cold-start during the 5xx spike. */
export const VERCEL_LATENCY_BUCKETS: ReadonlyArray<VercelInfraLatencyBucket> = Array.from(
	{ length: BUCKETS },
	(_, i) => {
		const incident = i > 70 && i < 76
		const invocations = Num.round(Num.multiply(wave(i, 22_000), 0.38), 0)
		return {
			bucket: bucketAt(i),
			edgeP50Ms: Num.sum(42, Num.remainder(i, 7)),
			edgeP95Ms: incident ? 1_840 : Num.sum(260, Num.remainder(Num.multiply(i, 37), 90)),
			invocations,
			coldStarts: Num.round(Num.multiply(invocations, incident ? 0.16 : 0.04), 0),
			invokeP50Ms: incident ? 620 : Num.sum(96, Num.remainder(i, 11)),
			invokeP95Ms: incident ? 2_310 : Num.sum(380, Num.remainder(Num.multiply(i, 53), 120)),
		}
	},
)

/** One project's requests by path, the traffic tab's default breakdown. */
export const VERCEL_BREAKDOWN = new VercelInfraBreakdownResponse({
	rows: Arr.map(
		[
			["/api/checkout", 212_000, 0.004, 0.21, 1.9e9],
			["/api/cart", 164_000, 0.002, 0.08, 6.1e8],
			["/api/products/[id]", 121_000, 0.11, 0, 2.4e9],
			["/api/search", 88_000, 0.001, 0.62, 9.8e8],
			["/api/webhooks/stripe", 31_000, 0.024, 0, 4.2e7],
			["", 26_000, 0, 0.99, 1.1e7],
		],
		([key, requests, share5xx, cached, bytes]) => ({
			key: String(key),
			requests: Number(requests),
			requests4xx: Num.round(Num.multiply(Number(requests), 0.015), 0),
			requests5xx: Num.round(Num.multiply(Number(requests), Number(share5xx)), 0),
			cacheHits: Num.round(Num.multiply(Num.multiply(Number(requests), 0.9), Number(cached)), 0),
			cacheLookups: Number(cached) === 0 ? 0 : Num.round(Num.multiply(Number(requests), 0.9), 0),
			bytes: Number(bytes),
		}),
	),
})

const MODELS = [
	["anthropic/claude-sonnet-4.5", "anthropic", 18_400, 61.42, 0.004, 3_900],
	["openai/gpt-5-mini", "openai", 52_100, 18.07, 0.012, 1_450],
	["google/gemini-2.5-flash", "vertex", 9_800, 2.31, 0.031, 980],
] as const

export const VERCEL_AI_TIMESERIES: ReadonlyArray<VercelAiGatewayBucket> = Array.from(
	{ length: BUCKETS },
	(_, i) => {
		const requests = wave(i, 840)
		return {
			bucket: bucketAt(i),
			requests,
			costUsd: Num.multiply(requests, 0.00098),
			inputTokens: Num.multiply(requests, 1_900),
			outputTokens: Num.multiply(requests, 420),
			errors: Num.round(Num.multiply(requests, i > 70 && i < 76 ? 0.06 : 0.008), 0),
		}
	},
)

const sum = (pick: (row: VercelAiGatewayBucket) => number) =>
	Arr.reduce(VERCEL_AI_TIMESERIES, 0, (total, row) => Num.sum(total, pick(row)))

export const VERCEL_AI_GATEWAY = new VercelAiGatewayResponse({
	summary: {
		requests: sum((row) => row.requests),
		costUsd: sum((row) => row.costUsd),
		inputTokens: sum((row) => row.inputTokens),
		outputTokens: sum((row) => row.outputTokens),
		errors: sum((row) => row.errors),
		p50DurationMs: 620,
		p95DurationMs: 3_100,
	},
	models: Arr.map(MODELS, ([model, provider, requests, costUsd, errorShare, p95DurationMs]) => ({
		model,
		provider,
		requests,
		costUsd,
		inputTokens: Num.multiply(requests, 1_900),
		outputTokens: Num.multiply(requests, 420),
		errors: Num.round(Num.multiply(requests, errorShare), 0),
		p95DurationMs,
	})),
	projects: [
		{
			projectId: "prj_storefront",
			requests: 61_200,
			costUsd: 58.9,
			inputTokens: 116e6,
			outputTokens: 25e6,
			errors: 410,
		},
		{
			projectId: "prj_api",
			requests: 14_900,
			costUsd: 19.6,
			inputTokens: 28e6,
			outputTokens: 6e6,
			errors: 220,
		},
		{ projectId: "", requests: 4_200, costUsd: 3.3, inputTokens: 8e6, outputTokens: 1.7e6, errors: 31 },
	],
	timeseries: VERCEL_AI_TIMESERIES,
})

/** One project's read: the API leaves the by-project breakdown empty. */
export const VERCEL_API_AI_GATEWAY = new VercelAiGatewayResponse({
	summary: VERCEL_AI_GATEWAY.summary,
	models: VERCEL_AI_GATEWAY.models.slice(0, 2),
	projects: [],
	timeseries: VERCEL_AI_TIMESERIES,
})

export const VERCEL_EMPTY_AI_GATEWAY = new VercelAiGatewayResponse({
	summary: {
		requests: 0,
		costUsd: 0,
		inputTokens: 0,
		outputTokens: 0,
		errors: 0,
		p50DurationMs: null,
		p95DurationMs: null,
	},
	models: [],
	projects: [],
	timeseries: [],
})

export const VERCEL_API_DETAIL = new VercelInfraProjectDetailResponse({
	paths: Arr.map(
		[
			["/api/checkout", 212_000, 0.004, 0.21],
			["/api/cart", 164_000, 0.002, 0.08],
			["/api/products/[id]", 121_000, 0.11, 0.0],
			["/api/search", 88_000, 0.001, 0.62],
			["/api/webhooks/stripe", 31_000, 0.024, 0],
			["/api/health", 26_000, 0, 0.99],
		],
		([path, requests, share5xx, cached]) => ({
			path: String(path),
			requests: Number(requests),
			requests4xx: Num.round(Num.multiply(Number(requests), 0.015), 0),
			requests5xx: Num.round(Num.multiply(Number(requests), Number(share5xx)), 0),
			// `cached` is the hit rate over cache lookups; a path Vercel never caches reports no lookups.
			cacheHits: Num.round(Num.multiply(Num.multiply(Number(requests), 0.9), Number(cached)), 0),
			cacheLookups: Number(cached) === 0 ? 0 : Num.round(Num.multiply(Number(requests), 0.9), 0),
		}),
	),
	errors: [
		{
			pattern: "Error: connect ETIMEDOUT <ip>:5432 at TCPConnectWrap.afterConnect",
			sample: "Error: connect ETIMEDOUT 10.0.4.12:5432 at TCPConnectWrap.afterConnect [as oncomplete] (node:net:1606:16)",
			occurrences: 1_840,
			source: "lambda",
			lastSeen: DateTime.formatIso(DateTime.makeUnsafe(Num.subtract(NOW, Num.multiply(4, MINUTE)))),
			traceId: "4bf92f3577b34da6a3ce929d0e0e4736",
			spanId: "00f067aa0ba902b7",
			search: "at TCPConnectWrap.afterConnect",
		},
		{
			pattern: "START RequestId: <uuid> [GET] /api/quote?page=<*> status=500 END RequestId: <uuid>",
			sample: "START RequestId: 9610b6ff-ae05-4e9a-b8c8-061ed8fe0787 [GET] /api/quote?page=pricing status=500 END RequestId: 9610b6ff-ae05-4e9a-b8c8-061ed8fe0787 REPORT RequestId: 9610b6ff-ae05-4e9a-b8c8-061ed8fe0787 Duration: 412.11 ms",
			occurrences: 612,
			source: "lambda",
			lastSeen: DateTime.formatIso(DateTime.makeUnsafe(Num.subtract(NOW, Num.multiply(18, MINUTE)))),
			traceId: null,
			spanId: null,
			search: "[GET] /api/quote?page=",
		},
		{
			pattern: "TypeError: Cannot read properties of undefined (reading 'sku')",
			sample: "TypeError: Cannot read properties of undefined (reading 'sku')\n    at priceOf (/var/task/api/cart.js:41:22)",
			occurrences: 344,
			source: "edge",
			lastSeen: DateTime.formatIso(DateTime.makeUnsafe(Num.subtract(NOW, Num.multiply(2, HOUR)))),
			traceId: "0af7651916cd43dd8448eb211c80319c",
			spanId: "b7ad6b7169203331",
			search: "TypeError: Cannot read properties of undefined (reading 'sku')",
		},
	],
	errorLogsSampled: 2_000,
	errorLogsCapped: true,
})

/** The age that makes a READY deployment go live `offsetMs` into bucket `i` (it is ready 94s after creation). */
const liveIn = (i: number, offsetMs: number) =>
	Num.sum(
		Num.subtract(
			NOW,
			Num.sum(
				Option.getOrUndefined(DateTime.make(bucketAt(i)))?.epochMilliseconds ?? Number.NaN,
				offsetMs,
			),
		),
		94_000,
	)

export const VERCEL_API_DEPLOYMENTS: ReadonlyArray<VercelDeploymentSummary> = [
	deployment(
		"api-y2",
		"BUILDING",
		"feat/batch-writes",
		"Batch the order writes",
		Num.multiply(6, MINUTE),
		null,
	),
	// The spike's buckets run 71–75: the bad deploy goes live in its first bucket, the revert in its last.
	deployment(
		"api-z4",
		"READY",
		"main",
		"Revert: cache product prices at the edge",
		liveIn(75, Num.multiply(10, MINUTE)),
	),
	deployment(
		"api-z3",
		"READY",
		"main",
		"Cache product prices at the edge",
		liveIn(71, Num.multiply(3, MINUTE)),
	),
	deployment("api-x8", "READY", "main", "Move rate limits to the edge config", Num.multiply(26, HOUR)),
	deployment(
		"api-w5",
		"ERROR",
		"fix/cold-start",
		"Lazy-load the PDF renderer",
		Num.multiply(30, HOUR),
		null,
	),
	deployment(
		"api-v1",
		"READY",
		"main",
		"Products: cache the price table for 60s",
		Num.multiply(Num.multiply(3, 24), HOUR),
	),
]

/** Every drain on: the Speed Insights and Web Analytics sections read, the rail points at the audit log. */
export const VERCEL_ALL_DRAINS_STATUS = new VercelIntegrationStatus({
	...VERCEL_STATUS,
	speedInsightsEnabled: true,
	webAnalyticsEnabled: true,
	auditLogEnabled: true,
	drains: {
		...VERCEL_STATUS.drains,
		speedInsights: new VercelDrainStatus({ id: "drn_speed", status: "enabled", lastError: null }),
		webAnalytics: new VercelDrainStatus({ id: "drn_web", status: "enabled", lastError: null }),
		auditLog: new VercelDrainStatus({ id: "drn_audit", status: "enabled", lastError: null }),
	},
})

/** The team's newest builds across projects, one failed. */
export const VERCEL_TEAM_DEPLOYMENTS: ReadonlyArray<VercelDeploymentSummary> = [
	deployment("admin-q4", "ERROR", "feat/audit-log", "Audit log table", Num.multiply(40, MINUTE), null),
	deployment("storefront-k2", "READY", "main", "Checkout: retry card tokenization", Num.multiply(3, HOUR)),
	...VERCEL_API_DEPLOYMENTS,
]

/** One project's functions per bucket: the latency fixture's invocations, with init time on cold starts. */
export const VERCEL_FUNCTION_BUCKETS: ReadonlyArray<VercelInfraFunctionBucket> = Arr.map(
	VERCEL_LATENCY_BUCKETS,
	(b, i) => ({
		bucket: b.bucket,
		invocations: b.invocations,
		coldStarts: b.coldStarts,
		p50DurationMs: b.invokeP50Ms ?? 0,
		p95DurationMs: b.invokeP95Ms ?? 0,
		initP50Ms: b.coldStarts === 0 ? 0 : Num.sum(780, Num.multiply(Num.remainder(i, 9), 12)),
		initP95Ms: b.coldStarts === 0 ? 0 : Num.sum(1_420, Num.remainder(Num.multiply(i, 31), 160)),
	}),
)

export const VERCEL_FUNCTIONS: ReadonlyArray<VercelInfraFunction> = [
	{
		route: "/api/checkout",
		invocations: 212_000,
		coldStarts: 4_100,
		p95DurationMs: 640,
		initP50Ms: 820,
		initP95Ms: 1_480,
	},
	{
		route: "/api/products/[id]",
		invocations: 121_000,
		coldStarts: 18_200,
		p95DurationMs: 1_900,
		initP50Ms: 1_240,
		initP95Ms: 2_960,
	},
	{
		route: "/api/search",
		invocations: 88_000,
		coldStarts: 900,
		p95DurationMs: 310,
		initP50Ms: 610,
		initP95Ms: 990,
	},
	{
		route: "/api/health",
		invocations: 26_000,
		coldStarts: 0,
		p95DurationMs: 12,
		initP50Ms: null,
		initP95Ms: null,
	},
]

export const VERCEL_DEPENDENCIES: ReadonlyArray<VercelInfraDependency> = [
	{ host: "api.stripe.com", calls: 214_000, errors: 860, p50DurationMs: 182, p95DurationMs: 640 },
	{ host: "ai-gateway.vercel.sh", calls: 14_900, errors: 220, p50DurationMs: 920, p95DurationMs: 3_100 },
	{ host: "db.acme.internal", calls: 512_000, errors: 0, p50DurationMs: 4, p95DurationMs: 22 },
]

const reading = (key: string, metric: string, p75: number, samples: number) => ({ key, metric, p75, samples })

/** The team's p75s: LCP needs improvement, CLS is poor. */
export const VERCEL_SPEED_INSIGHTS = new VercelSpeedInsightsResponse({
	metrics: [
		reading("", "LCP", 2_840, 18_200),
		reading("", "INP", 160, 9_400),
		reading("", "CLS", 0.31, 17_900),
		reading("", "FCP", 1_420, 18_200),
		reading("", "TTFB", 610, 18_200),
	],
	routes: [],
	devices: [],
})

/** One project's read adds routes and devices. */
export const VERCEL_PROJECT_SPEED_INSIGHTS = new VercelSpeedInsightsResponse({
	metrics: VERCEL_SPEED_INSIGHTS.metrics,
	routes: [
		reading("/", "LCP", 2_210, 9_800),
		reading("/", "INP", 140, 5_100),
		reading("/", "CLS", 0.04, 9_600),
		reading("/products/[slug]", "LCP", 4_420, 6_100),
		reading("/products/[slug]", "CLS", 0.38, 6_000),
		reading("/checkout", "INP", 540, 1_200),
		reading("/checkout", "TTFB", 1_920, 1_300),
	],
	devices: [
		reading("desktop", "LCP", 1_980, 7_400),
		reading("desktop", "INP", 110, 3_900),
		reading("mobile", "LCP", 3_610, 10_800),
		reading("mobile", "INP", 230, 5_500),
	],
})

export const VERCEL_EMPTY_SPEED_INSIGHTS = new VercelSpeedInsightsResponse({
	metrics: [],
	routes: [],
	devices: [],
})

const top = (value: string, count: number, devices: number) => ({ value, count, devices })

export const VERCEL_WEB_ANALYTICS = new VercelWebAnalyticsResponse({
	summary: { pageViews: 184_200, uniqueDevices: 41_800, customEvents: 3_120 },
	pages: [
		top("/", 61_400, 22_100),
		top("/pricing", 18_900, 9_400),
		top("/docs/getting-started", 12_300, 6_800),
	],
	referrers: [top("https://google.com", 42_100, 14_900), top("https://news.ycombinator.com", 6_200, 4_900)],
	countries: [top("US", 71_000, 15_200), top("DE", 22_400, 5_100), top("GB", 14_900, 3_900)],
	events: [top("Signup", 1_840, 1_790), top("Checkout started", 1_280, 1_010)],
})

export const VERCEL_EMPTY_WEB_ANALYTICS = new VercelWebAnalyticsResponse({
	summary: { pageViews: 0, uniqueDevices: 0, customEvents: 0 },
	pages: [],
	referrers: [],
	countries: [],
	events: [],
})
