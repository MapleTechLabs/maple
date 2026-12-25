/**
 * Pure mapping from decoded Cloudflare GraphQL analytics groups to Tinybird metric rows
 * (`metrics_sum` / `metrics_gauge`, collector-exporter shape, the same row layout
 * `services/org/demo/fixtures.ts` writes).
 *
 * Conventions:
 * - ServiceName `cloudflare/{zoneName}` for edge HTTP metrics (matches the Logpush ingest path)
 *   and `cloudflare-worker/{scriptName}` for Workers metrics.
 * - Counters are DELTA sums (`aggregation_temporality: 1`): each 5-minute bucket is an
 *   independent increment, which is exactly what the GraphQL API returns. Chart with sum/rate.
 * - Pre-computed percentiles are gauges with a `quantile` attribute ("0.5" | "0.95" | "0.99")
 *   so one query grouped by `attr.quantile` renders all lines.
 * - ABR sampling: true request count = `count × avg.sampleInterval`; `sum.*` fields are already
 *   sampling-adjusted by Cloudflare, so they pass through untouched.
 */
import {
	fmtMetricTs,
	type MetricGaugeRow,
	type MetricSumRow,
} from "@maple/backend-core/warehouse/metric-rows"
import type {
	DnsGroupDefinition,
	DurableObjectsGroupDefinition,
	FirewallGroupDefinition,
	HttpClientGroupDefinition,
	HttpCountryGroupDefinition,
	HttpGroupDefinition,
	HttpLatencyGroupDefinition,
	HttpPathGroupDefinition,
	QueueBacklogGroupDefinition,
	QueueConsumersGroupDefinition,
	WorkersGroupDefinition,
} from "./queries"
import { parseWarehouseDateTime } from "@maple/query-engine"
import { CF_ATTR, CF_METRIC } from "@maple/query-engine-integrations/cloudflare"
import { Number as Num, Array as Arr, Option, Order, Record as Rec, String as Str } from "effect"

type Attrs = Record<string, string>

export const SCOPE_NAME = "@maple/cloudflare-analytics"

// Metric names come from CF_METRIC, owned by the warehouse reader. The `*.by_*` families each carry
// one dimension (see `httpPathsSelection`): slices, not a cube, so they cannot be joined.

export type { MetricGaugeRow, MetricSumRow }

export interface CloudflareMetricRows {
	sumRows: MetricSumRow[]
	gaugeRows: MetricGaugeRow[]
}

/** GraphQL buckets arrive as RFC 3339 datetimes ("2026-07-03T10:05:00Z"). */
const bucketToTs = (bucket: string): string => fmtMetricTs(parseWarehouseDateTime(bucket))

const DELTA_TEMPORALITY = 1

const baseRow = (options: {
	readonly bucket: string
	readonly metricName: string
	readonly description: string
	readonly unit: string
	readonly attributes: Attrs
	readonly serviceName: string
	readonly resourceAttributes: Attrs
	readonly value: number
}): MetricGaugeRow => {
	const ts = bucketToTs(options.bucket)
	return {
		timestamp: ts,
		start_timestamp: ts,
		metric_name: options.metricName,
		metric_description: options.description,
		metric_unit: options.unit,
		metric_attributes: options.attributes,
		service_name: options.serviceName,
		resource_schema_url: "",
		resource_attributes: options.resourceAttributes,
		scope_schema_url: "",
		scope_name: SCOPE_NAME,
		scope_version: "",
		scope_attributes: {},
		value: options.value,
		flags: 0,
		exemplars_trace_id: [],
		exemplars_span_id: [],
		exemplars_timestamp: [],
		exemplars_value: [],
		exemplars_filtered_attributes: [],
	}
}

const sumRow = (options: Parameters<typeof baseRow>[0]): MetricSumRow => ({
	...baseRow(options),
	aggregation_temporality: DELTA_TEMPORALITY,
	is_monotonic: true,
})

const byAttributeName = Order.mapInput(Order.String, ([name]: readonly [string, string]) => name)

/** Length first, so a value that contains a separator cannot run into the next part. */
const keyPart = (text: string): string => `${text.length}:${text}`

/** Same bucket, metric, service and attributes in any order: same key. Any difference: another key. */
export const seriesKey = (
	row: Pick<MetricSumRow, "timestamp" | "metric_name" | "service_name" | "metric_attributes">,
): string => {
	const attributes = Arr.map(
		Arr.sort(Rec.toEntries(row.metric_attributes), byAttributeName),
		([name, value]) => `${keyPart(name)}${keyPart(value)}`,
	)
	return `${keyPart(row.timestamp)}${keyPart(row.metric_name)}${keyPart(row.service_name)}${Arr.join(attributes, "")}`
}

/**
 * One row per series and bucket: groups that fold to the same attributes ("other", a status class)
 * add up. Only for these delta sums; a gauge or quantile cannot be added.
 */
const mergeSumRows = (rows: ReadonlyArray<MetricSumRow>): MetricSumRow[] => {
	const merged = new Map<string, MetricSumRow>()
	for (const row of rows) {
		const key = seriesKey(row)
		const seen = merged.get(key)
		merged.set(key, seen === undefined ? row : { ...seen, value: Num.sum(seen.value, row.value) })
	}
	return [...merged.values()]
}

/** Collapse a raw edge status (e.g. 503) into its class ("5xx"); out-of-range → "unknown". */
export const statusClass = (status: number | null | undefined): string => {
	if (status == null || status < 100 || status > 599) return "unknown"
	return `${Math.floor(Num.divideUnsafe(status, 100))}xx`
}

/** ABR sampling: true event count = `count × avg.sampleInterval` (guarding a missing/zero interval). */
export const abrCount = (count: number, sampleInterval: number | null | undefined): number =>
	Num.round(Num.multiply(count, sampleInterval != null && sampleInterval > 0 ? sampleInterval : 1), 0)

/**
 * Attribute-cardinality cap for unbounded GraphQL dimensions (hostnames, WAF rule ids, DNS query
 * names): keep the N heaviest values per zone/window, fold the tail into {@link OTHER_BUCKET}.
 */
export const MAX_HTTP_HOSTS = 20
export const MAX_FIREWALL_RULES = 20
export const MAX_DNS_QUERY_NAMES = 20
/**
 * Higher than the host cap because path is *the* drill-down dimension, and because it matches the
 * live top-traffic proxy's hard max — so the stored list and the live list agree at the boundary.
 */
export const MAX_HTTP_PATHS = 50
/** Countries are naturally bounded (~250); the cap is a safety net, not a design constraint. */
export const MAX_COUNTRIES = 50
export const OTHER_BUCKET = "other"

/** Top-N keys by weight; ties break lexicographically so folding is deterministic across runs. */
export const topNKeys = (weights: ReadonlyMap<string, number>, n: number): ReadonlySet<string> =>
	new Set(
		Arr.map(
			[...weights.entries()]
				.sort((a, b) => (b[1] !== a[1] ? Num.subtract(b[1], a[1]) : Str.localeCompare(b[0])(a[0])))
				.slice(0, n),
			([key]) => key,
		),
	)

const httpResourceAttrs = (orgId: string, zoneId: string, zoneName: string): Attrs => ({
	maple_org_id: orgId,
	"service.name": `cloudflare/${zoneName}`,
	"cloud.provider": "cloudflare",
	"cloudflare.zone.id": zoneId,
})

export interface MapHttpGroupsInput {
	readonly orgId: string
	readonly zoneId: string
	readonly zoneName: string
	readonly groups: ReadonlyArray<HttpGroupDefinition>
	readonly latency: ReadonlyArray<HttpLatencyGroupDefinition>
}

export const mapHttpGroups = (input: MapHttpGroupsInput): CloudflareMetricRows => {
	const serviceName = `cloudflare/${input.zoneName}`
	const resourceAttributes = httpResourceAttrs(input.orgId, input.zoneId, input.zoneName)
	const sumRows: MetricSumRow[] = []
	const gaugeRows: MetricGaugeRow[] = []

	// Hostnames are user-controlled and effectively unbounded — rank them by ABR-adjusted request
	// weight across the whole window and fold everything past the top N into "other" so metric
	// attribute cardinality stays bounded no matter what GraphQL returns.
	const hostWeights = new Map<string, number>()
	for (const group of input.groups) {
		const host = group.dimensions.clientRequestHTTPHost ?? "unknown"
		hostWeights.set(
			host,
			Num.sum(hostWeights.get(host) ?? 0, abrCount(group.count, group.avg?.sampleInterval)),
		)
	}
	const topHosts = topNKeys(hostWeights, MAX_HTTP_HOSTS)

	for (const group of input.groups) {
		const bucket = group.dimensions.datetimeFiveMinutes
		const host = group.dimensions.clientRequestHTTPHost ?? "unknown"
		const attributes: Attrs = {
			[CF_ATTR.cacheStatus]: group.dimensions.cacheStatus ?? "unknown",
			[CF_ATTR.statusClass]: statusClass(group.dimensions.edgeResponseStatus),
			[CF_ATTR.host]: topHosts.has(host) ? host : OTHER_BUCKET,
		} satisfies Attrs
		const counters: ReadonlyArray<readonly [string, string, string, number]> = [
			[
				CF_METRIC.requests,
				"Edge HTTP requests (ABR-adjusted estimate)",
				"{requests}",
				abrCount(group.count, group.avg?.sampleInterval),
			],
			[CF_METRIC.bytes, "Edge response bytes served", "By", group.sum?.edgeResponseBytes ?? 0],
			[CF_METRIC.visits, "Edge visits (initial page loads)", "{visits}", group.sum?.visits ?? 0],
		]
		for (const [metricName, description, unit, value] of counters) {
			if (value <= 0) continue
			sumRows.push(
				sumRow({
					bucket,
					metricName,
					description,
					unit,
					attributes,
					serviceName,
					resourceAttributes,
					value,
				}),
			)
		}
	}

	for (const group of input.latency) {
		const bucket = group.dimensions.datetimeFiveMinutes
		const quantiles = group.quantiles
		if (!quantiles) continue
		const ttfb: ReadonlyArray<readonly [string, number | null | undefined]> = [
			["0.5", quantiles.edgeTimeToFirstByteMsP50],
			["0.95", quantiles.edgeTimeToFirstByteMsP95],
			["0.99", quantiles.edgeTimeToFirstByteMsP99],
		]
		for (const [quantile, value] of ttfb) {
			if (value == null) continue
			gaugeRows.push(
				baseRow({
					bucket,
					metricName: CF_METRIC.edgeTtfb,
					description: "Edge time to first byte",
					unit: "ms",
					attributes: { quantile },
					serviceName,
					resourceAttributes,
					value,
				}),
			)
		}
		const origin: ReadonlyArray<readonly [string, number | null | undefined]> = [
			["0.5", quantiles.originResponseDurationMsP50],
			["0.95", quantiles.originResponseDurationMsP95],
			["0.99", quantiles.originResponseDurationMsP99],
		]
		for (const [quantile, value] of origin) {
			if (value == null) continue
			gaugeRows.push(
				baseRow({
					bucket,
					metricName: CF_METRIC.originDuration,
					description: "Origin response duration (uncached requests)",
					unit: "ms",
					attributes: { quantile },
					serviceName,
					resourceAttributes,
					value,
				}),
			)
		}
	}

	return { sumRows: mergeSumRows(sumRows), gaugeRows }
}

/** Weight-rank an unbounded dimension across a window and fold the tail into {@link OTHER_BUCKET}. */
const foldTail = (weights: ReadonlyMap<string, number>, n: number): ((key: string) => string) => {
	const top = topNKeys(weights, n)
	return (key) => (top.has(key) ? key : OTHER_BUCKET)
}

/** Cap stored path length so one pathological URL can't bloat the attribute map. */
const MAX_PATH_LEN = 200

/**
 * Cloudflare documents `clientRequestPath` as path-only, but strip a query string defensively —
 * one leaked `?token=` would blow the top-N fold apart and store a credential as a metric label.
 */
export const normalizePath = (raw: string | null | undefined): string => {
	if (raw == null || raw === "") return "unknown"
	const path = Option.match(Str.indexOf("?")(raw), {
		onNone: () => raw,
		onSome: (query) => Str.slice(0, query)(raw),
	})
	if (path === "") return "unknown"
	return path.length > MAX_PATH_LEN ? `${Str.slice(0, MAX_PATH_LEN)(path)}…` : path
}

/** `"HTTP/1.1"` → `"1.1"`: semconv's `network.protocol.version` is the bare version. */
export const normalizeProtocol = (raw: string | null | undefined): string => {
	if (raw == null || raw === "") return "unknown"
	return Str.startsWith("HTTP/")(Str.toUpperCase(raw)) ? Str.slice(5)(raw) : raw
}

export interface MapHttpPathGroupsInput {
	readonly orgId: string
	readonly zoneId: string
	readonly zoneName: string
	readonly groups: ReadonlyArray<HttpPathGroupDefinition>
	readonly errors: ReadonlyArray<HttpPathGroupDefinition>
}

export const mapHttpPathGroups = (input: MapHttpPathGroupsInput): CloudflareMetricRows => {
	const serviceName = `cloudflare/${input.zoneName}`
	const resourceAttributes = httpResourceAttrs(input.orgId, input.zoneId, input.zoneName)
	const sumRows: MetricSumRow[] = []

	// Rank across BOTH selections so a path that only surfaces in the 5xx slice folds to the same
	// key in every metric — otherwise its error count would land on "other" while its request
	// count kept its own name, and the two would stop reconciling.
	const weights = new Map<string, number>()
	for (const group of [...input.groups, ...input.errors]) {
		const path = normalizePath(group.dimensions.clientRequestPath)
		weights.set(path, Num.sum(weights.get(path) ?? 0, abrCount(group.count, group.avg?.sampleInterval)))
	}
	const foldPath = foldTail(weights, MAX_HTTP_PATHS)

	const push = (
		group: HttpPathGroupDefinition,
		metricName: string,
		description: string,
		unit: string,
		value: number,
	) => {
		if (value <= 0) return
		sumRows.push(
			sumRow({
				bucket: group.dimensions.datetimeFiveMinutes,
				metricName,
				description,
				unit,
				attributes: { [CF_ATTR.path]: foldPath(normalizePath(group.dimensions.clientRequestPath)) },
				serviceName,
				resourceAttributes,
				value,
			}),
		)
	}

	for (const group of input.groups) {
		push(
			group,
			CF_METRIC.requestsByPath,
			"Edge HTTP requests by request path (top-N, ABR-adjusted estimate)",
			"{requests}",
			abrCount(group.count, group.avg?.sampleInterval),
		)
		push(
			group,
			CF_METRIC.bytesByPath,
			"Edge response bytes by request path (top-N)",
			"By",
			group.sum?.edgeResponseBytes ?? 0,
		)
	}
	for (const group of input.errors) {
		push(
			group,
			CF_METRIC.errorsByPath,
			"Edge 5xx responses by request path (top-N, ABR-adjusted estimate)",
			"{requests}",
			abrCount(group.count, group.avg?.sampleInterval),
		)
	}

	return { sumRows: mergeSumRows(sumRows), gaugeRows: [] }
}

export interface MapHttpDimensionGroupsInput {
	readonly orgId: string
	readonly zoneId: string
	readonly zoneName: string
	readonly countries: ReadonlyArray<HttpCountryGroupDefinition>
	readonly clients: ReadonlyArray<HttpClientGroupDefinition>
}

export const mapHttpDimensionGroups = (input: MapHttpDimensionGroupsInput): CloudflareMetricRows => {
	const serviceName = `cloudflare/${input.zoneName}`
	const resourceAttributes = httpResourceAttrs(input.orgId, input.zoneId, input.zoneName)
	const sumRows: MetricSumRow[] = []

	const countryWeights = new Map<string, number>()
	for (const group of input.countries) {
		// `clientCountryName` is misleadingly named — it returns an ISO-3166 alpha-2 code.
		const country = group.dimensions.clientCountryName ?? "unknown"
		countryWeights.set(
			country,
			Num.sum(countryWeights.get(country) ?? 0, abrCount(group.count, group.avg?.sampleInterval)),
		)
	}
	const foldCountry = foldTail(countryWeights, MAX_COUNTRIES)

	for (const group of input.countries) {
		const attributes: Attrs = {
			[CF_ATTR.country]: foldCountry(group.dimensions.clientCountryName ?? "unknown"),
		} satisfies Attrs
		const counters: ReadonlyArray<readonly [string, string, string, number]> = [
			[
				CF_METRIC.requestsByCountry,
				"Edge HTTP requests by client country (ABR-adjusted estimate)",
				"{requests}",
				abrCount(group.count, group.avg?.sampleInterval),
			],
			[
				CF_METRIC.bytesByCountry,
				"Edge response bytes by client country",
				"By",
				group.sum?.edgeResponseBytes ?? 0,
			],
		]
		for (const [metricName, description, unit, value] of counters) {
			if (value <= 0) continue
			sumRows.push(
				sumRow({
					bucket: group.dimensions.datetimeFiveMinutes,
					metricName,
					description,
					unit,
					attributes,
					serviceName,
					resourceAttributes,
					value,
				}),
			)
		}
	}

	// Method, protocol and device are all naturally bounded, so they share one series with no fold.
	for (const group of input.clients) {
		const value = abrCount(group.count, group.avg?.sampleInterval)
		if (value <= 0) continue
		sumRows.push(
			sumRow({
				bucket: group.dimensions.datetimeFiveMinutes,
				metricName: CF_METRIC.requestsByClient,
				description: "Edge HTTP requests by method, protocol and device (ABR-adjusted estimate)",
				unit: "{requests}",
				attributes: {
					[CF_ATTR.method]: group.dimensions.clientRequestHTTPMethodName ?? "unknown",
					[CF_ATTR.protocol]: normalizeProtocol(group.dimensions.clientRequestHTTPProtocol),
					[CF_ATTR.deviceType]: group.dimensions.clientDeviceType ?? "unknown",
				},
				serviceName,
				resourceAttributes,
				value,
			}),
		)
	}

	return { sumRows: mergeSumRows(sumRows), gaugeRows: [] }
}

export interface MapFirewallGroupsInput {
	readonly orgId: string
	readonly zoneId: string
	readonly zoneName: string
	readonly groups: ReadonlyArray<FirewallGroupDefinition>
}

export const mapFirewallGroups = (input: MapFirewallGroupsInput): CloudflareMetricRows => {
	const serviceName = `cloudflare/${input.zoneName}`
	const resourceAttributes = httpResourceAttrs(input.orgId, input.zoneId, input.zoneName)
	const sumRows: MetricSumRow[] = []

	// Rule ids and hostnames are unbounded — cap both to their per-window top N by event weight.
	const ruleWeights = new Map<string, number>()
	const hostWeights = new Map<string, number>()
	for (const group of input.groups) {
		const weight = abrCount(group.count, group.avg?.sampleInterval)
		const rule = group.dimensions.ruleId ?? "unknown"
		const host = group.dimensions.clientRequestHTTPHost ?? "unknown"
		ruleWeights.set(rule, Num.sum(ruleWeights.get(rule) ?? 0, weight))
		hostWeights.set(host, Num.sum(hostWeights.get(host) ?? 0, weight))
	}
	const foldRule = foldTail(ruleWeights, MAX_FIREWALL_RULES)
	const foldHost = foldTail(hostWeights, MAX_HTTP_HOSTS)

	for (const group of input.groups) {
		const value = abrCount(group.count, group.avg?.sampleInterval)
		if (value <= 0) continue
		sumRows.push(
			sumRow({
				bucket: group.dimensions.datetimeFiveMinutes,
				metricName: CF_METRIC.firewallEvents,
				description: "Firewall/WAF security events (ABR-adjusted estimate)",
				unit: "{events}",
				attributes: {
					[CF_ATTR.firewallAction]: group.dimensions.action ?? "unknown",
					[CF_ATTR.firewallSource]: group.dimensions.source ?? "unknown",
					[CF_ATTR.firewallRuleId]: foldRule(group.dimensions.ruleId ?? "unknown"),
					[CF_ATTR.host]: foldHost(group.dimensions.clientRequestHTTPHost ?? "unknown"),
				},
				serviceName,
				resourceAttributes,
				value,
			}),
		)
	}

	return { sumRows: mergeSumRows(sumRows), gaugeRows: [] }
}

export interface MapDnsGroupsInput {
	readonly orgId: string
	readonly zoneId: string
	readonly zoneName: string
	readonly groups: ReadonlyArray<DnsGroupDefinition>
}

export const mapDnsGroups = (input: MapDnsGroupsInput): CloudflareMetricRows => {
	const serviceName = `cloudflare/${input.zoneName}`
	const resourceAttributes = httpResourceAttrs(input.orgId, input.zoneId, input.zoneName)
	const sumRows: MetricSumRow[] = []

	// Query names are user-controlled and unbounded (subdomain-per-user patterns, NXDOMAIN
	// scanning) — the top-N cap here is mandatory, not a safety net.
	const nameWeights = new Map<string, number>()
	for (const group of input.groups) {
		const name = group.dimensions.queryName ?? "unknown"
		nameWeights.set(
			name,
			Num.sum(nameWeights.get(name) ?? 0, abrCount(group.count, group.avg?.sampleInterval)),
		)
	}
	const foldName = foldTail(nameWeights, MAX_DNS_QUERY_NAMES)

	for (const group of input.groups) {
		const value = abrCount(group.count, group.avg?.sampleInterval)
		if (value <= 0) continue
		sumRows.push(
			sumRow({
				bucket: group.dimensions.datetimeFiveMinutes,
				metricName: CF_METRIC.dnsQueries,
				description: "Authoritative DNS queries (ABR-adjusted estimate)",
				unit: "{queries}",
				attributes: {
					[CF_ATTR.dnsQueryName]: foldName(group.dimensions.queryName ?? "unknown"),
					[CF_ATTR.dnsResponseCode]: group.dimensions.responseCode ?? "unknown",
				},
				serviceName,
				resourceAttributes,
				value,
			}),
		)
	}

	return { sumRows: mergeSumRows(sumRows), gaugeRows: [] }
}

const queueResourceAttrs = (orgId: string, accountId: string, queueId: string): Attrs => ({
	maple_org_id: orgId,
	"service.name": `cloudflare-queue/${queueId}`,
	"cloud.provider": "cloudflare",
	"cloudflare.account.id": accountId,
	"cloudflare.queue.id": queueId,
})

export interface MapQueueBacklogGroupsInput {
	readonly orgId: string
	readonly accountId: string
	readonly groups: ReadonlyArray<QueueBacklogGroupDefinition>
}

export const mapQueueBacklogGroups = (input: MapQueueBacklogGroupsInput): CloudflareMetricRows => {
	const gaugeRows: MetricGaugeRow[] = []
	for (const group of input.groups) {
		const queueId = group.dimensions.queueId
		const serviceName = `cloudflare-queue/${queueId}`
		const resourceAttributes = queueResourceAttrs(input.orgId, input.accountId, queueId)
		// Backlog depth is a point-in-time sample (avg over the bucket) — a gauge, and zero is a
		// meaningful reading (drained queue), so unlike counters it is NOT skipped.
		const gauges: ReadonlyArray<readonly [string, string, string, number | null | undefined]> = [
			[
				CF_METRIC.queueBacklogMessages,
				"Queue backlog depth (messages awaiting delivery)",
				"{messages}",
				group.avg?.messages,
			],
			[CF_METRIC.queueBacklogBytes, "Queue backlog size", "By", group.avg?.bytes],
		]
		for (const [metricName, description, unit, value] of gauges) {
			if (value == null) continue
			gaugeRows.push(
				baseRow({
					bucket: group.dimensions.datetimeFiveMinutes,
					metricName,
					description,
					unit,
					attributes: {},
					serviceName,
					resourceAttributes,
					value,
				}),
			)
		}
	}
	return { sumRows: [], gaugeRows }
}

export interface MapQueueConsumersGroupsInput {
	readonly orgId: string
	readonly accountId: string
	readonly groups: ReadonlyArray<QueueConsumersGroupDefinition>
}

export const mapQueueConsumersGroups = (input: MapQueueConsumersGroupsInput): CloudflareMetricRows => {
	const gaugeRows: MetricGaugeRow[] = []
	for (const group of input.groups) {
		const concurrency = group.avg?.concurrency
		if (concurrency == null) continue
		const queueId = group.dimensions.queueId
		gaugeRows.push(
			baseRow({
				bucket: group.dimensions.datetimeFiveMinutes,
				metricName: CF_METRIC.queueConsumerConcurrency,
				description: "Queue consumer concurrency",
				unit: "{consumers}",
				attributes: {},
				serviceName: `cloudflare-queue/${queueId}`,
				resourceAttributes: queueResourceAttrs(input.orgId, input.accountId, queueId),
				value: concurrency,
			}),
		)
	}
	return { sumRows: [], gaugeRows }
}

export interface MapDurableObjectsGroupsInput {
	readonly orgId: string
	readonly accountId: string
	readonly groups: ReadonlyArray<DurableObjectsGroupDefinition>
	/** Same live-script filter as Workers invocations — DOs belong to their implementing Worker. */
	readonly liveScripts?: ReadonlySet<string> | null
}

export const mapDurableObjectsGroups = (input: MapDurableObjectsGroupsInput): CloudflareMetricRows => {
	const sumRows: MetricSumRow[] = []
	const gaugeRows: MetricGaugeRow[] = []
	for (const group of input.groups) {
		const scriptName = group.dimensions.scriptName
		if (input.liveScripts != null && !input.liveScripts.has(scriptName)) continue
		const bucket = group.dimensions.datetimeFiveMinutes
		// DOs live on the implementing Worker's service so the service map stays sane.
		const serviceName = `cloudflare-worker/${scriptName}`
		const resourceAttributes: Attrs = {
			maple_org_id: input.orgId,
			"service.name": serviceName,
			"cloud.provider": "cloudflare",
			"cloudflare.account.id": input.accountId,
		} satisfies Attrs

		const counters: ReadonlyArray<readonly [string, string, string, number]> = [
			[
				CF_METRIC.durableObjectRequests,
				"Durable Object requests",
				"{requests}",
				group.sum?.requests ?? 0,
			],
			[CF_METRIC.durableObjectErrors, "Durable Object errors", "{errors}", group.sum?.errors ?? 0],
		]
		for (const [metricName, description, unit, value] of counters) {
			if (value <= 0) continue
			sumRows.push(
				sumRow({
					bucket,
					metricName,
					description,
					unit,
					attributes: {},
					serviceName,
					resourceAttributes,
					value,
				}),
			)
		}

		const quantiles = group.quantiles
		if (!quantiles) continue
		// wallTime arrives in microseconds — normalize to ms like Worker cpuTime.
		const gauges: ReadonlyArray<readonly [string, number | null | undefined]> = [
			["0.5", scale(quantiles.wallTimeP50, Num.divideUnsafe(1, 1000))],
			["0.99", scale(quantiles.wallTimeP99, Num.divideUnsafe(1, 1000))],
		]
		for (const [quantile, value] of gauges) {
			if (value == null) continue
			gaugeRows.push(
				baseRow({
					bucket,
					metricName: CF_METRIC.durableObjectWallTime,
					description: "Durable Object wall time",
					unit: "ms",
					attributes: { quantile },
					serviceName,
					resourceAttributes,
					value,
				}),
			)
		}
	}
	return { sumRows, gaugeRows }
}

export interface MapWorkersGroupsInput {
	readonly orgId: string
	readonly accountId: string
	readonly groups: ReadonlyArray<WorkersGroupDefinition>
	/**
	 * Live script names (REST enumeration). GraphQL returns groups for whatever produced
	 * invocations in the window — including deleted scripts (torn-down PR previews with lingering
	 * crons) — so groups outside this set are dropped. Null/undefined → enumeration unavailable
	 * (missing scope) → emit everything.
	 */
	readonly liveScripts?: ReadonlySet<string> | null
}

export const mapWorkersGroups = (input: MapWorkersGroupsInput): CloudflareMetricRows => {
	const sumRows: MetricSumRow[] = []
	const gaugeRows: MetricGaugeRow[] = []

	for (const group of input.groups) {
		const bucket = group.dimensions.datetimeFiveMinutes
		const scriptName = group.dimensions.scriptName
		if (input.liveScripts != null && !input.liveScripts.has(scriptName)) continue
		const serviceName = `cloudflare-worker/${scriptName}`
		const resourceAttributes: Attrs = {
			maple_org_id: input.orgId,
			"service.name": serviceName,
			"cloud.provider": "cloudflare",
			"cloudflare.account.id": input.accountId,
		} satisfies Attrs
		const attributes: Attrs = { "worker.status": group.dimensions.status ?? "unknown" } satisfies Attrs

		const counters: ReadonlyArray<readonly [string, string, string, number]> = [
			[CF_METRIC.workerRequests, "Worker invocations", "{requests}", group.sum?.requests ?? 0],
			[CF_METRIC.workerErrors, "Worker invocation errors", "{errors}", group.sum?.errors ?? 0],
			[CF_METRIC.workerSubrequests, "Worker subrequests", "{requests}", group.sum?.subrequests ?? 0],
		]
		for (const [metricName, description, unit, value] of counters) {
			if (value <= 0) continue
			sumRows.push(
				sumRow({
					bucket,
					metricName,
					description,
					unit,
					attributes,
					serviceName,
					resourceAttributes,
					value,
				}),
			)
		}

		const quantiles = group.quantiles
		if (!quantiles) continue
		// cpuTime arrives in microseconds, duration in seconds — normalize both to ms.
		const gauges: ReadonlyArray<readonly [string, string, string, number | null | undefined]> = [
			[
				CF_METRIC.workerCpuTime,
				"Worker CPU time",
				"0.5",
				scale(quantiles.cpuTimeP50, Num.divideUnsafe(1, 1000)),
			],
			[
				CF_METRIC.workerCpuTime,
				"Worker CPU time",
				"0.99",
				scale(quantiles.cpuTimeP99, Num.divideUnsafe(1, 1000)),
			],
			[
				CF_METRIC.workerDuration,
				"Worker duration (wall time billed)",
				"0.5",
				scale(quantiles.durationP50, 1000),
			],
			[
				CF_METRIC.workerDuration,
				"Worker duration (wall time billed)",
				"0.99",
				scale(quantiles.durationP99, 1000),
			],
		]
		for (const [metricName, description, quantile, value] of gauges) {
			if (value == null) continue
			gaugeRows.push(
				baseRow({
					bucket,
					metricName,
					description,
					unit: "ms",
					attributes: { ...attributes, quantile },
					serviceName,
					resourceAttributes,
					value,
				}),
			)
		}
	}

	return { sumRows, gaugeRows }
}

const scale = (value: number | null | undefined, factor: number): number | null =>
	value == null ? null : Num.multiply(value, factor)
