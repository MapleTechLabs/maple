/**
 * Deterministic API answers for the bench: every list, series and trace is generated from a fixed
 * seed and the request, so both builds receive byte-identical input for the same request. Rows use
 * the wire shapes the web data layer reads (`@maple/query-engine` `route-rows.ts`,
 * `@maple/web-data/warehouse/*`), not the decoded ones.
 */
import { allPermissions } from "@maple/domain/policy"
import { Option, Schema } from "effect"
import type { BoardDocument } from "./boards"

export interface FixtureProfile {
	/** Services in lists and the service map (nodes). */
	services: number
	/** Edges in the service map. */
	edges: number
	/** Rows in the logs list (whatever limit the request asks for). */
	logRows: number
	/** Rows in the traces list. */
	traceRows: number
	/** Spans in a trace (`/span-hierarchy`). */
	spansPerTrace: number
	/** Metrics in the metrics catalog. */
	metrics: number
	/** Series per grouped timeseries answer. */
	seriesCount: number
	/** Points per series; 0 means one point per requested bucket (at most 200). */
	pointsPerSeries: number
	/** Rows in list / breakdown answers that feed dashboard tables. */
	tableRows: number
}

export const DEFAULT_PROFILE: FixtureProfile = {
	services: 40,
	edges: 90,
	logRows: 500,
	traceRows: 500,
	spansPerTrace: 2000,
	metrics: 400,
	seriesCount: 8,
	pointsPerSeries: 0,
	tableRows: 50,
}

export interface ApiRequest {
	readonly method: string
	readonly path: string
	readonly search: URLSearchParams
	readonly body: string | undefined
}

export interface ApiAnswer {
	readonly status: number
	readonly body: string
	readonly contentType?: string
	readonly headers?: Record<string, string>
}

export const ORG_ID = "org_bench"
export const USER_ID = "user_bench"
/** A fixed clock for generated timestamps; windows come from the request. */
const BASE_MS = Date.UTC(2026, 11, 1, 12, 0, 0)

// ---------------------------------------------------------------- helpers

/** mulberry32: small, fast, and the same sequence on every machine. */
const rng = (seed: number) => {
	let state = seed >>> 0
	return () => {
		state = (state + 0x6d2b79f5) >>> 0
		let t = state
		t = Math.imul(t ^ (t >>> 15), t | 1)
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296
	}
}

const hashString = (value: string): number => {
	let hash = 2166136261
	for (let i = 0; i < value.length; i++) hash = Math.imul(hash ^ value.charCodeAt(i), 16777619)
	return hash >>> 0
}

const hex = (random: () => number, length: number): string => {
	let out = ""
	for (let i = 0; i < length; i++) out += Math.floor(random() * 16).toString(16)
	return out
}

const pick = <A>(random: () => number, items: ReadonlyArray<A>): A =>
	items[Math.floor(random() * items.length)] as A

const json = (value: unknown, status = 200): ApiAnswer => ({ status, body: JSON.stringify(value) })
const notFound = (): ApiAnswer => json({ _tag: "NotFound", message: "bench stub has no fixture" }, 404)

const decodeBody = Schema.decodeUnknownOption(
	Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
)

/** A JSON request body as a record; anything else reads as empty. */
const parseBody = (request: ApiRequest): Record<string, unknown> =>
	request.body === undefined ? {} : Option.getOrElse(decodeBody(request.body), () => ({}))

const isString = Schema.is(Schema.String)

/** `2026-12-02 07:25:00` (warehouse) or ISO, to epoch ms; BASE_MS when absent. */
const toMs = (value: unknown, fallback: number): number => {
	if (typeof value !== "string" || value.length === 0) return fallback
	const iso = value.includes("T") ? value : `${value.replace(" ", "T")}Z`
	const ms = Date.parse(iso)
	return Number.isNaN(ms) ? fallback : ms
}

const windowOf = (body: Record<string, unknown>) => {
	const end = toMs(body.endTime, BASE_MS)
	const start = toMs(body.startTime, end - 3_600_000)
	return { start, end: Math.max(end, start + 60_000) }
}

/** `2026-12-02 07:25:00.123456789`: the stored DateTime64 literal. */
const chTime = (ms: number): string =>
	`${new Date(ms).toISOString().replace("T", " ").replace("Z", "")}000000`

const SERVICE_WORDS = [
	"checkout",
	"cart",
	"payments",
	"auth",
	"search",
	"catalog",
	"orders",
	"shipping",
	"inventory",
	"pricing",
	"users",
	"notifications",
	"gateway",
	"recommendations",
	"reviews",
	"billing",
	"ledger",
	"media",
	"profile",
	"sessions",
]
const serviceName = (index: number): string =>
	`${SERVICE_WORDS[index % SERVICE_WORDS.length]}${index >= SERVICE_WORDS.length ? `-${Math.floor(index / SERVICE_WORDS.length)}` : ""}`
const services = (profile: FixtureProfile): ReadonlyArray<string> =>
	Array.from({ length: profile.services }, (_, index) => serviceName(index))

const ROUTES = [
	"GET /api/cart",
	"POST /api/checkout",
	"GET /api/products/:id",
	"GET /api/search",
	"POST /api/orders",
	"GET /health",
	"PUT /api/users/:id",
	"DELETE /api/sessions/:id",
]
const SEVERITIES = [
	["TRACE", 1],
	["DEBUG", 5],
	["INFO", 9],
	["INFO", 9],
	["INFO", 9],
	["WARN", 13],
	["ERROR", 17],
] as const
const ENVIRONMENTS = ["production", "staging"]

// ---------------------------------------------------------------- warehouse rows

const logRows = (profile: FixtureProfile, body: Record<string, unknown>) => {
	const { start, end } = windowOf(body)
	// The page asks for 100; the bench answers `logRows` regardless, to load the list with many rows.
	const count = profile.logRows
	const random = rng(hashString(`logs:${start}`))
	const names = services(profile)
	return Array.from({ length: count }, (_, index) => {
		const ms = end - Math.floor(((end - start) * index) / Math.max(count, 1))
		const [severityText, severityNumber] = pick(random, SEVERITIES)
		const service = pick(random, names)
		return {
			timestamp: new Date(ms).toISOString(),
			exactTimestamp: chTime(ms),
			recordIdentity: hex(random, 16),
			severityText,
			severityNumber,
			serviceName: service,
			body: `${pick(random, ROUTES)} completed in ${Math.floor(random() * 900)}ms user_id=${hex(random, 8)} request_id=${hex(random, 12)} region=eu-west-1 cache=${random() > 0.5 ? "hit" : "miss"}`,
			traceId: hex(random, 32),
			spanId: hex(random, 16),
			logAttributes: JSON.stringify({
				"http.route": pick(random, ROUTES),
				"user.id": hex(random, 8),
				"code.function": `handle_${index % 17}`,
			}),
			resourceAttributes: JSON.stringify({
				"service.name": service,
				"deployment.environment.name": pick(random, ENVIRONMENTS),
				"cloud.region": "eu-west-1",
				"host.name": `node-${index % 12}`,
			}),
		}
	})
}

const traceListRows = (profile: FixtureProfile, body: Record<string, unknown>, grouped: boolean) => {
	const { start, end } = windowOf(body)
	const random = rng(hashString(`traces:${start}:${grouped}`))
	const names = services(profile)
	return Array.from({ length: profile.traceRows }, (_, index) => {
		const ms = end - Math.floor(((end - start) * index) / profile.traceRows)
		const duration = Math.round(random() * 2000 * 100) / 100
		const route = pick(random, ROUTES)
		const traceServices = [pick(random, names), pick(random, names), pick(random, names)]
		const hasError = random() < 0.08
		const attributes = {
			"http.request.method": route.split(" ")[0] ?? "GET",
			"http.route": route.split(" ")[1] ?? "/",
			"http.response.status_code": hasError ? "500" : "200",
		}
		return grouped
			? {
					traceId: hex(random, 32),
					startTime: new Date(ms).toISOString(),
					endTime: new Date(ms + duration).toISOString(),
					durationMs: duration,
					spanCount: 3 + Math.floor(random() * 300),
					services: traceServices,
					rootSpanName: route,
					rootSpanKind: "Server",
					rootSpanStatusCode: hasError ? "Error" : "Ok",
					rootSpanAttributes: attributes,
					hasError,
				}
			: {
					traceId: hex(random, 32),
					timestamp: new Date(ms).toISOString(),
					spanId: hex(random, 16),
					parentSpanId: "",
					serviceName: traceServices[0],
					spanName: route,
					durationMs: duration,
					statusCode: hasError ? "Error" : "Ok",
					spanKind: "Server",
					hasError,
					services: traceServices,
					spanAttributes: attributes,
				}
	})
}

/** A trace as a tree: fan-out 1-6 per span, depth-first start times, `spansPerTrace` spans. */
const spanHierarchy = (profile: FixtureProfile, traceId: string) => {
	const random = rng(hashString(`trace:${traceId}`))
	const names = services(profile).slice(0, Math.min(profile.services, 24))
	type Span = {
		spanId: string
		parentSpanId: string
		startMs: number
		durationMs: number
		depth: number
		service: string
	}
	const spans: Array<Span> = []
	const rootStart = BASE_MS
	const rootDuration = 4000
	spans.push({
		spanId: hex(random, 16),
		parentSpanId: "",
		startMs: rootStart,
		durationMs: rootDuration,
		depth: 0,
		service: names[0] ?? "gateway",
	})
	let cursor = 0
	while (spans.length < profile.spansPerTrace && cursor < spans.length) {
		const parent = spans[cursor] as Span
		cursor++
		const children = parent.depth >= 12 ? 0 : 1 + Math.floor(random() * 6)
		let offset = parent.startMs + parent.durationMs * 0.02
		for (let i = 0; i < children && spans.length < profile.spansPerTrace; i++) {
			const duration = Math.max(0.05, (parent.durationMs / (children + 1)) * (0.3 + random() * 0.7))
			spans.push({
				spanId: hex(random, 16),
				parentSpanId: parent.spanId,
				startMs: offset,
				durationMs: duration,
				depth: parent.depth + 1,
				service: random() < 0.3 ? pick(random, names) : parent.service,
			})
			offset += duration * (0.6 + random() * 0.5)
		}
	}
	return spans.map((span, index) => ({
		traceId,
		spanId: span.spanId,
		parentSpanId: span.parentSpanId,
		spanName:
			index === 0
				? "POST /api/checkout"
				: `${pick(random, ["SELECT orders", "redis GET", "grpc Charge", "HTTP GET", "render", "publish event"])} ${index % 50}`,
		serviceName: span.service,
		spanKind: index === 0 ? "Server" : pick(random, ["Internal", "Client", "Server"]),
		durationMs: Math.round(span.durationMs * 1000) / 1000,
		startTime: new Date(span.startMs).toISOString(),
		statusCode: random() < 0.03 ? "Error" : "Ok",
		statusMessage: "",
		spanAttributes: JSON.stringify({ "db.system": "postgresql", "code.function": `fn_${index % 31}` }),
		resourceAttributes: JSON.stringify({
			"service.name": span.service,
			"deployment.environment.name": "production",
		}),
	}))
}

const overviewRows = (profile: FixtureProfile) => {
	const random = rng(hashString("overview"))
	return services(profile).map((service) => {
		const spanCount = 1000 + Math.floor(random() * 500_000)
		return {
			serviceName: service,
			serviceNamespace: "shop",
			environment: "production",
			commits: [
				[
					hex(random, 40),
					spanCount,
					Math.floor(spanCount * 0.01),
					new Date(BASE_MS - 86_400_000).toISOString(),
				],
			],
			p50LatencyMs: Math.round(random() * 80 * 100) / 100,
			p95LatencyMs: Math.round(random() * 600 * 100) / 100,
			p99LatencyMs: Math.round(random() * 1500 * 100) / 100,
			spanCount,
			errorCount: Math.floor(spanCount * random() * 0.05),
			estimatedSpanCount: spanCount,
			estimatedErrorCount: null,
		}
	})
}

const edgeRows = (profile: FixtureProfile) => {
	const random = rng(hashString("edges"))
	const names = services(profile)
	const seen = new Set<string>()
	const rows: Array<Record<string, unknown>> = []
	// A spanning chain first so every node is connected, then random extra edges.
	for (let i = 1; i < names.length && rows.length < profile.edges; i++) {
		const source = names[Math.floor(random() * i)] as string
		const target = names[i] as string
		seen.add(`${source}>${target}`)
		rows.push({ sourceService: source, targetService: target })
	}
	let guard = 0
	while (rows.length < profile.edges && guard++ < profile.edges * 20) {
		const source = pick(random, names)
		const target = pick(random, names)
		if (source === target || seen.has(`${source}>${target}`)) continue
		seen.add(`${source}>${target}`)
		rows.push({ sourceService: source, targetService: target })
	}
	return rows.map((row) => {
		const callCount = 100 + Math.floor(random() * 100_000)
		return {
			...row,
			callCount,
			errorCount: Math.floor(callCount * random() * 0.03),
			estimatedSpanCount: callCount,
			avgDurationMs: random() * 120,
			maxDurationMs: random() * 2000,
		}
	})
}

const metricRows = (profile: FixtureProfile) => {
	const random = rng(hashString("metrics"))
	const names = services(profile)
	const types = ["sum", "gauge", "histogram", "exponential_histogram"]
	return Array.from({ length: profile.metrics }, (_, index) => ({
		metricName: `${pick(random, ["http.server", "db.client", "process.runtime", "rpc.server", "system.cpu", "messaging"])}.metric_${index}`,
		metricType: types[index % types.length],
		serviceName: pick(random, names),
		metricDescription: "Synthetic bench metric",
		metricUnit: pick(random, ["ms", "By", "1", "{request}"]),
		dataPointCount: Math.floor(random() * 1_000_000),
		firstSeen: new Date(BASE_MS - 7 * 86_400_000).toISOString(),
		lastSeen: new Date(BASE_MS).toISOString(),
		isMonotonic: index % 4 === 0,
	}))
}

// ---------------------------------------------------------------- query engine (execute-batch)

const bucketTimeline = (
	profile: FixtureProfile,
	query: Record<string, unknown>,
	start: number,
	end: number,
): ReadonlyArray<string> => {
	const requested =
		typeof query.bucketSeconds === "number" ? query.bucketSeconds * 1000 : (end - start) / 60
	const natural = Math.min(200, Math.max(2, Math.ceil((end - start) / Math.max(requested, 1000))))
	const points = profile.pointsPerSeries > 0 ? profile.pointsPerSeries : natural
	const step = (end - start) / points
	return Array.from({ length: points }, (_, index) =>
		new Date(start + Math.floor(index * step)).toISOString(),
	)
}

const groupNames = (profile: FixtureProfile, query: Record<string, unknown>): ReadonlyArray<string> => {
	const groupBy = Array.isArray(query.groupBy) ? query.groupBy : []
	const grouped = groupBy.length > 0 && !(groupBy.length === 1 && groupBy[0] === "none")
	if (!grouped) return ["all"]
	if (groupBy.includes("severity"))
		return ["TRACE", "DEBUG", "INFO", "WARN", "ERROR", "FATAL"].slice(
			0,
			Math.max(1, Math.min(6, profile.seriesCount)),
		)
	return Array.from({ length: profile.seriesCount }, (_, index) => serviceName(index))
}

const ALL_METRICS = [
	"count",
	"avg_duration",
	"p50_duration",
	"p95_duration",
	"p99_duration",
	"error_rate",
	"apdex",
	"estimated_span_count",
]

const timeseries = (profile: FixtureProfile, query: Record<string, unknown>, start: number, end: number) => {
	const buckets = bucketTimeline(profile, query, start, end)
	const groups = groupNames(profile, query)
	const keys =
		query.allMetrics === true
			? groups[0] === "all"
				? ALL_METRICS
				: groups.flatMap((group) => ALL_METRICS.map((metric) => `${metric}::${group}`))
			: groups
	const random = rng(hashString(`ts:${String(query.source)}:${keys.length}:${buckets.length}`))
	const phases = keys.map(() => random() * Math.PI * 2)
	return buckets.map((bucket, index) => {
		const series: Record<string, number> = {}
		keys.forEach((key, keyIndex) => {
			const wave = Math.sin(index / 9 + (phases[keyIndex] ?? 0))
			series[key] = Math.max(0, Math.round((100 + 60 * wave + 25 * random()) * 100) / 100)
		})
		return { bucket, series }
	})
}

const queryResult = (profile: FixtureProfile, request: Record<string, unknown>) => {
	const query = (request.query ?? {}) as Record<string, unknown>
	const { start, end } = windowOf(request)
	const source = query.source
	const random = rng(hashString(`q:${String(source)}:${String(query.kind)}`))
	switch (query.kind) {
		case "timeseries":
			return { kind: "timeseries", source, data: timeseries(profile, query, start, end) }
		case "breakdown":
			return {
				kind: "breakdown",
				source,
				data: Array.from({ length: profile.tableRows }, (_, index) => ({
					name: serviceName(index),
					value: Math.round(random() * 100_000),
				})),
			}
		case "list": {
			if (source === "logs")
				return {
					kind: "list",
					source,
					data: logRows(
						{ ...profile, logRows: profile.tableRows },
						{ ...request, limit: profile.tableRows },
					),
				}
			const grouped = query.groupByTrace === true
			const rows = traceListRows(
				grouped ? profile : { ...profile, traceRows: Math.min(profile.traceRows, profile.tableRows) },
				request,
				grouped,
			)
			return { kind: "list", source, data: rows }
		}
		case "facets":
			return {
				kind: "facets",
				source,
				data: services(profile).map((name, index) => ({
					facetType: source === "logs" ? "service" : "service",
					name,
					count: 1000 - index,
				})),
			}
		case "stats":
			return {
				kind: "stats",
				source: "traces",
				data: { minDurationMs: 0.4, maxDurationMs: 9800, p50DurationMs: 42, p95DurationMs: 610 },
			}
		case "count":
			return { kind: "count", source: "logs", data: { total: 1_284_221 } }
		case "attributeKeys":
			return {
				kind: "attributeKeys",
				source,
				data: ["http.route", "http.request.method", "user.id", "cloud.region", "db.system"].map(
					(key, index) => ({ key, count: 900 - index }),
				),
			}
		case "attributeValues":
			return {
				kind: "attributeValues",
				source,
				data: Array.from({ length: 20 }, (_, index) => ({
					value: `value-${index}`,
					count: 400 - index,
				})),
			}
		case "sparklines":
			return { kind: "sparklines", source: "metrics", data: [] }
		default:
			return { kind: "breakdown", source: source ?? "traces", data: [] }
	}
}

// ---------------------------------------------------------------- Electric shapes

/** Dashboards served on the `dashboards` shape, by id. Set per scenario. */
export const dashboardDocuments = new Map<string, BoardDocument>()

const ELECTRIC_HEADERS_EXPOSED =
	"electric-handle, electric-offset, electric-schema, electric-up-to-date, electric-cursor"

const DASHBOARD_COLUMNS = {
	org_id: { type: "text" },
	id: { type: "text" },
	name: { type: "text" },
	payload_json: { type: "jsonb" },
	created_at: { type: "timestamptz" },
	updated_at: { type: "timestamptz" },
	created_by: { type: "text" },
	updated_by: { type: "text" },
	version: { type: "int4" },
}

/**
 * Seconds a live poll is told to wait. Not a held long poll: an intercepted request held open keeps
 * one of HTTP/1.1's six connections to the host even after its document unloads, which stalled the
 * next document's shapes. After the first live poll, a 429 with Retry-After makes the Electric client back off and retry
 * without holding anything, and the synced rows stay.
 */
const LIVE_POLL_RETRY_AFTER_S = 60

/** One Electric shape request: the whole shape at once, then "up to date"; live polls get nothing new. */
export const answerSync = (search: URLSearchParams): ApiAnswer => {
	const subscription = search.get("shape") ?? "unknown"
	const live = search.get("live") === "true"
	const headers = {
		"electric-handle": `bench-${subscription}`,
		"electric-offset": "0_0",
		"electric-schema": JSON.stringify(subscription === "dashboards" ? DASHBOARD_COLUMNS : {}),
		"electric-up-to-date": "",
		"electric-cursor": "1",
		"access-control-expose-headers": `${ELECTRIC_HEADERS_EXPOSED}, retry-after`,
	}
	const upToDate = { headers: { control: "up-to-date" } }
	// The first live poll is answered at once with "up to date" (a collection is ready only after
	// one); it moves the cursor to 2, and every poll after that backs off.
	if (live && search.get("cursor") !== "2")
		return {
			status: 200,
			body: JSON.stringify([upToDate]),
			headers: { ...headers, "electric-cursor": "2" },
		}
	if (live)
		return {
			status: 429,
			body: "[]",
			headers: { ...headers, "retry-after": String(LIVE_POLL_RETRY_AFTER_S) },
		}
	const rows =
		subscription === "dashboards"
			? [...dashboardDocuments.entries()].map(([id, document]) => ({
					headers: { operation: "insert" },
					key: `"public"."dashboards"/"${id}"`,
					value: {
						org_id: ORG_ID,
						id,
						name: document.name,
						payload_json: JSON.stringify(document),
						created_at: "2026-11-01 00:00:00+00",
						updated_at: "2026-11-01 00:00:00+00",
						created_by: USER_ID,
						updated_by: USER_ID,
						version: "1",
					},
				}))
			: []
	return { status: 200, body: JSON.stringify([...rows, upToDate]), headers }
}

// ---------------------------------------------------------------- routes

type Handler = (request: ApiRequest, profile: FixtureProfile, match: RegExpMatchArray) => ApiAnswer

const routes: Array<readonly [string, RegExp, Handler]> = [
	[
		"GET",
		/^\/api\/auth\/session$/,
		() =>
			json({
				orgId: ORG_ID,
				userId: USER_ID,
				roles: ["root"],
				permissions: allPermissions,
				authMode: "self_hosted",
			}),
	],
	[
		"POST",
		/^\/api\/auth\/session\/refresh$/,
		() =>
			json({
				token: "bench-token",
				orgId: ORG_ID,
				userId: USER_ID,
				expiresAt: Date.now() + 3_600_000,
				sessionExpiresAt: Date.now() + 86_400_000,
			}),
	],
	["POST", /^\/ingest\//, () => json({})],
	[
		"POST",
		/^\/internal\/query-engine\/execute-batch$/,
		(request, profile) => {
			const body = parseBody(request)
			const requests = Array.isArray(body.requests)
				? (body.requests as Array<Record<string, unknown>>)
				: []
			return json({
				results: requests.map((item) => ({ outcome: "success", result: queryResult(profile, item) })),
			})
		},
	],
	[
		"POST",
		/^\/internal\/query-engine\/execute$/,
		(request, profile) => json({ result: queryResult(profile, parseBody(request)) }),
	],
	[
		"POST",
		/^\/internal\/query-engine\/list-logs$/,
		(request, profile) => json({ data: logRows(profile, parseBody(request)) }),
	],
	[
		"POST",
		/^\/internal\/query-engine\/span-hierarchy$/,
		(request, profile) => {
			const traceId = parseBody(request).traceId
			return json({ data: spanHierarchy(profile, isString(traceId) ? traceId : "0".repeat(32)) })
		},
	],
	[
		"POST",
		/^\/internal\/query-engine\/service-overview$/,
		(_request, profile) => json({ data: overviewRows(profile) }),
	],
	[
		"POST",
		/^\/internal\/query-engine\/service-health-snapshot$/,
		(_request, profile) =>
			json({
				data: overviewRows(profile).map((row) => ({
					serviceName: row.serviceName,
					environment: row.environment,
					requestCount: row.spanCount,
					errorCount: row.errorCount,
					p95LatencyMs: row.p95LatencyMs,
				})),
			}),
	],
	[
		"POST",
		/^\/internal\/query-engine\/service-health-baseline$/,
		(_request, profile) =>
			json({
				data: overviewRows(profile).map((row) => ({
					serviceName: row.serviceName,
					serviceNamespace: row.serviceNamespace,
					environment: row.environment,
					baselineP95LatencyMs: row.p95LatencyMs * 0.9,
					baselineSpanCount: row.spanCount,
				})),
			}),
	],
	[
		"POST",
		/^\/internal\/query-engine\/service-usage$/,
		(_request, profile) =>
			json({
				data: services(profile).map((name, index) => ({
					serviceName: name,
					totalLogCount: 10_000 * (index + 1),
					totalTraceCount: 5_000 * (index + 1),
					totalSumMetricCount: 100,
					totalSizeBytes: 1_000_000 * (index + 1),
					totalLogSizeBytes: 600_000,
					totalTraceSizeBytes: 400_000,
				})),
			}),
	],
	[
		"POST",
		/^\/internal\/query-engine\/service-map-bundle$/,
		(_request, profile) =>
			json({
				dependencies: edgeRows(profile),
				dbEdges: [],
				overview: overviewRows(profile),
				platforms: [],
				workloads: [],
				runtimes: [],
			}),
	],
	["POST", /^\/internal\/query-engine\/service-(cloudflare|planetscale)-stats$/, () => json({ data: [] })],
	[
		"POST",
		/^\/internal\/query-engine\/list-metrics$/,
		(_request, profile) => json({ data: metricRows(profile) }),
	],
	[
		"POST",
		/^\/internal\/query-engine\/metrics-summary$/,
		() =>
			json({
				data: ["sum", "gauge", "histogram", "exponential_histogram"].map((metricType, index) => ({
					metricType,
					metricCount: 100 - index * 10,
					dataPointCount: 1_000_000 / (index + 1),
				})),
			}),
	],
	[
		"POST",
		/^\/internal\/query-engine\/errors-summary$/,
		() =>
			json({
				data: {
					totalErrors: 4211,
					totalSpans: 1_902_334,
					errorRate: 0.0022,
					affectedServicesCount: 12,
					affectedTracesCount: 3110,
				},
			}),
	],
]

/**
 * A dashboard update (a tile dropped or resized in edit mode): the saved dashboard is the request
 * echoed back with what the server adds, so the page keeps editing. The Electric row is not changed.
 */
const updateDashboard = (request: ApiRequest, id: string): ApiAnswer => {
	const body = parseBody(request)
	const version = Schema.is(Schema.Number)(body.expected_version) ? body.expected_version : 1
	// `import_report` is absent, never null, on a saved dashboard.
	const { expected_version: _expected, import_report: report, ...fields } = body
	const importReport = report === null || report === undefined ? {} : { import_report: report }
	return json({
		sections: [],
		variables: [],
		tags: [],
		description: null,
		refresh_interval_seconds: null,
		...fields,
		...importReport,
		id,
		object: "dashboard",
		created_at: "2026-11-01T00:00:00.000Z",
		updated_at: new Date(BASE_MS).toISOString(),
		version: version + 1,
	})
}

routes.push([
	"PATCH",
	/^\/v2\/dashboards\/([^/]+)$/,
	(request, _profile, match) => updateDashboard(request, match[1] ?? ""),
])

export const answerApi = (request: ApiRequest, profile: FixtureProfile): ApiAnswer => {
	for (const [method, pattern, handler] of routes) {
		if (method !== request.method) continue
		const match = request.path.match(pattern)
		if (match !== null) return handler(request, profile, match)
	}
	return notFound()
}
