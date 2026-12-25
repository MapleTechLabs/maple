// Org isolation on a real ClickHouse engine (chDB): for every query spec the query engine runs,
// a tenant's answer is the same whether or not other orgs' rows are in the warehouse, and every
// statement it sends filters each table it reads on the tenant's OrgId.
//
// Each history gets fresh org ids, so histories never share rows. One store receives only the
// tenant's rows, the other every org's rows (drawn from the same names and ids); the query runs as
// the tenant on both, and the two answers must agree.
import { assert, describe, layer } from "@effect/vitest"
import { FetchHttpClient } from "effect/http"
import {
	Array as Arr,
	Context,
	Effect,
	Layer,
	Number,
	Option,
	Record as Rec,
	Schema,
	String as Str,
} from "effect"
import { OrgId } from "@maple/domain"
import { QueryEngineExecuteRequest, QueryEngineResult, QuerySpec } from "@maple/domain/query-engine"
import { Diff, Gen, Oracle } from "@maple/oracle"
import {
	ChdbEngine,
	chdbEnabled,
	chdbEngineLayer,
	chdbWarehouse,
	chDateTime,
	makeChdbEngine,
	canonical,
	jsonText,
	type Answer,
	type ChdbEngineApi,
	type SentStatement,
} from "./chdb-oracle-test-support"
import {
	COUNTER,
	ENVIRONMENTS,
	EVENT_NAMES,
	filterWorld,
	GAUGE,
	insertWorld,
	onlyTables,
	SERVICES,
	SPAN_NAMES,
	WINDOW_SECONDS,
	WINDOW_START_MS,
	world,
	type Table,
	type World,
} from "./query-oracle-world-test-support"
import { makeQueryEngineExecute } from "./query-engine"

// ---------------------------------------------------------------------------------------------
// Specs: plain JSON drawn from small vocabularies, decoded through the domain's QuerySpec schema
// ---------------------------------------------------------------------------------------------

type Json = Readonly<Record<string, unknown>>

/** Up to `max` of the given single-field filters, merged into one filters object. */
const someOf = (entries: Arr.NonEmptyReadonlyArray<Gen.Arbitrary<Json>>, max = 2) =>
	Gen.map(Gen.array(Gen.oneOf(...entries), { maxLength: max }), (parts) =>
		Arr.reduce(parts, {}, (acc: Json, part) => ({ ...acc, ...part })),
	)

const field = <A>(key: string, value: Gen.Arbitrary<A>) => Gen.map(value, (v): Json => ({ [key]: v }))
const service = Gen.pick(SERVICES)
const attributeFilter = (key: string, values: ReadonlyArray<string>) =>
	Gen.map(
		Gen.all({
			value: Gen.pick(values),
			negated: Gen.boolean,
			mode: Gen.pick(["equals", "exists"] as const),
		}),
		(f) => [{ key, ...f }],
	)

const tracesFilters = someOf([
	field("serviceName", service),
	field("serviceNames", Gen.uniqueArray(service, { minLength: 1, maxLength: 2 })),
	field("spanName", Gen.pick(SPAN_NAMES)),
	field("statusCode", Gen.pick(["Ok", "Error"] as const)),
	field("rootSpansOnly", Gen.boolean),
	field("errorsOnly", Gen.boolean),
	field(
		"environments",
		Gen.map(Gen.pick(ENVIRONMENTS), (e) => [e]),
	),
	field("minDurationMs", Gen.int(0, 1_000)),
	field("attributeFilters", attributeFilter("http.method", ["GET", "POST"])),
	field("resourceAttributeFilters", attributeFilter("deployment.environment", ENVIRONMENTS)),
	field(
		"excludedServiceNames",
		Gen.map(service, (s) => [s]),
	),
])

const logsFilters = someOf([
	field("serviceName", service),
	field(
		"severities",
		Gen.map(Gen.pick(["INFO", "WARN", "ERROR"] as const), (s) => [s]),
	),
	field("minSeverity", Gen.pick([9, 13, 17])),
	field("search", Gen.pick(["fail", "login"])),
	field("traceId", Gen.pick(["t1", "t2"])),
	field(
		"environments",
		Gen.map(Gen.pick(ENVIRONMENTS), (e) => [e]),
	),
	field("attributeFilters", attributeFilter("user.tier", ["free", "pro"])),
	field(
		"excludedServiceNames",
		Gen.map(service, (s) => [s]),
	),
])

const eventsFilters = someOf([
	field(
		"eventNames",
		Gen.map(Gen.pick(EVENT_NAMES), (e) => [e]),
	),
	field(
		"kinds",
		Gen.map(Gen.pick(["custom", "navigation"] as const), (k) => [k]),
	),
	field(
		"sources",
		Gen.map(Gen.pick(["browser", "server"] as const), (s) => [s]),
	),
	field(
		"hosts",
		Gen.map(Gen.pick(["a.example", "b.example"]), (h) => [h]),
	),
	field(
		"userIds",
		Gen.map(Gen.pick(["u1", "u2"]), (u) => [u]),
	),
	field("attributeFilters", attributeFilter("plan", ["free", "pro"])),
	field(
		"excludedEventNames",
		Gen.map(Gen.pick(EVENT_NAMES), (e) => [e]),
	),
])

const metricFilters = Gen.map(
	Gen.all({
		kind: Gen.pick(["gauge", "sum"] as const),
		extra: someOf([
			field("serviceName", service),
			field("attributeFilters", attributeFilter("route", ["/a", "/b"])),
			field("resourceAttributeFilters", attributeFilter("host.name", ["h1", "h2"])),
		]),
	}),
	({ kind, extra }): Json => ({
		metricName: kind === "gauge" ? GAUGE : COUNTER,
		metricType: kind,
		...extra,
	}),
)

const bucketSeconds = Gen.pick([300, 900, 3_600])

/** A traces group-by; `attribute` reads its key from the filters. */
const tracesGroupBy = Gen.pick(["service", "span_name", "status_code", "http_method", "attribute"] as const)
const withTracesKey = (groupBy: string, filters: Json): Json =>
	groupBy === "attribute" ? { ...filters, groupByAttributeKeys: ["user.tier"] } : filters

const logsGroupBy = Gen.pick(["service", "severity", "attribute", "resource_attribute"] as const)
const withLogsKey = (groupBy: string, filters: Json): Json =>
	groupBy === "attribute"
		? { ...filters, groupByAttributeKey: "user.tier" }
		: groupBy === "resource_attribute"
			? { ...filters, groupByResourceAttributeKey: "deployment.environment" }
			: filters

const metricsGroupBy = Gen.pick(["service", "attribute", "resource_attribute"] as const)
const withMetricsKey = (groupBy: string, filters: Json): Json =>
	groupBy === "attribute"
		? { ...filters, groupByAttributeKey: "route" }
		: groupBy === "resource_attribute"
			? { ...filters, groupByResourceAttributeKey: "host.name" }
			: filters

const eventsGroupBy = Gen.pick(["event_name", "kind", "source", "host", "page_path", "attribute"] as const)
const eventsMetric = Gen.pick(["count", "sessions", "persons", "users", "visitors", "sum", "p95"] as const)
const withEventsKeys = (groupBy: string, metric: string, filters: Json): Json => ({
	...filters,
	...(groupBy === "attribute" ? { groupByAttributeKey: "plan" } : undefined),
	...(metric === "sum" || metric === "p95" ? { valueAttributeKey: "amount" } : undefined),
})

const metricsMetric = Gen.pick([
	"avg",
	"sum",
	"min",
	"max",
	"count",
	"latest",
	"rate",
	"increase",
	"p95",
] as const)
const tracesMetric = Gen.pick(["count", "avg_duration", "p95_duration", "error_rate", "apdex"] as const)

/** Every arm of the QuerySpec union the engine executes, keyed by `source:kind`. */
const arms = {
	"traces:timeseries": Gen.map(
		Gen.all({ metric: tracesMetric, groupBy: tracesGroupBy, filters: tracesFilters, bucketSeconds }),
		(q): Json => ({
			kind: "timeseries",
			source: "traces",
			metric: q.metric,
			groupBy: [q.groupBy],
			filters: withTracesKey(q.groupBy, q.filters),
			bucketSeconds: q.bucketSeconds,
		}),
	),
	"traces:breakdown": Gen.map(
		Gen.all({ metric: tracesMetric, groupBy: tracesGroupBy, filters: tracesFilters }),
		(q): Json => ({
			kind: "breakdown",
			source: "traces",
			metric: q.metric,
			groupBy: q.groupBy,
			filters: withTracesKey(q.groupBy, q.filters),
		}),
	),
	"traces:list": Gen.map(
		Gen.all({
			filters: tracesFilters,
			groupByTrace: Gen.boolean,
			sortBy: Gen.pick(["timestamp", "durationMs"] as const),
		}),
		(q): Json => ({ kind: "list", source: "traces", ...q }),
	),
	"traces:stats": Gen.map(tracesFilters, (filters): Json => ({ kind: "stats", source: "traces", filters })),
	"traces:facets": Gen.map(
		Gen.all({
			filters: tracesFilters,
			facet: Gen.pick(["service", "spanName", "httpMethod", "deploymentEnv"]),
		}),
		(q): Json => ({ kind: "facets", source: "traces", ...q }),
	),
	"logs:timeseries": Gen.map(
		Gen.all({ groupBy: logsGroupBy, filters: logsFilters, bucketSeconds }),
		(q): Json => ({
			kind: "timeseries",
			source: "logs",
			metric: "count",
			groupBy: [q.groupBy],
			filters: withLogsKey(q.groupBy, q.filters),
			bucketSeconds: q.bucketSeconds,
		}),
	),
	"logs:breakdown": Gen.map(Gen.all({ groupBy: logsGroupBy, filters: logsFilters }), (q): Json => ({
		kind: "breakdown",
		source: "logs",
		metric: "count",
		groupBy: q.groupBy,
		filters: withLogsKey(q.groupBy, q.filters),
	})),
	"logs:count": Gen.map(logsFilters, (filters): Json => ({ kind: "count", source: "logs", filters })),
	"logs:facets": Gen.map(
		Gen.all({ filters: logsFilters, facet: Gen.pick(["severity", "service", "deploymentEnv"]) }),
		(q): Json => ({ kind: "facets", source: "logs", ...q }),
	),
	"metrics:timeseries": Gen.map(
		Gen.all({ metric: metricsMetric, groupBy: metricsGroupBy, filters: metricFilters, bucketSeconds }),
		(q): Json => ({
			kind: "timeseries",
			source: "metrics",
			metric: q.metric,
			groupBy: [q.groupBy],
			filters: withMetricsKey(q.groupBy, q.filters),
			bucketSeconds: q.bucketSeconds,
		}),
	),
	"metrics:breakdown": Gen.map(
		Gen.all({ metric: metricsMetric, groupBy: metricsGroupBy, filters: metricFilters }),
		(q): Json => ({
			kind: "breakdown",
			source: "metrics",
			metric: q.metric,
			groupBy: q.groupBy,
			filters: withMetricsKey(q.groupBy, q.filters),
		}),
	),
	"metrics:sparklines": Gen.map(
		Gen.all({ metricType: Gen.pick(["gauge", "sum"] as const), bucketSeconds }),
		(q): Json => ({
			kind: "sparklines",
			source: "metrics",
			metricType: q.metricType,
			metricNames: [q.metricType === "gauge" ? GAUGE : COUNTER],
			bucketSeconds: q.bucketSeconds,
		}),
	),
	"metrics:metricScopes": Gen.map(Gen.pick(["gauge", "sum"] as const), (metricType): Json => ({
		kind: "metricScopes",
		source: "metrics",
		metricType,
		metricName: metricType === "gauge" ? GAUGE : COUNTER,
	})),
	"product_events:timeseries": Gen.map(
		Gen.all({ metric: eventsMetric, groupBy: eventsGroupBy, filters: eventsFilters, bucketSeconds }),
		(q): Json => ({
			kind: "timeseries",
			source: "product_events",
			metric: q.metric,
			groupBy: [q.groupBy],
			filters: withEventsKeys(q.groupBy, q.metric, q.filters),
			bucketSeconds: q.bucketSeconds,
		}),
	),
	"product_events:breakdown": Gen.map(
		Gen.all({ metric: eventsMetric, groupBy: eventsGroupBy, filters: eventsFilters }),
		(q): Json => ({
			kind: "breakdown",
			source: "product_events",
			metric: q.metric,
			groupBy: q.groupBy,
			filters: withEventsKeys(q.groupBy, q.metric, q.filters),
		}),
	),
	"product_events:list": Gen.map(eventsFilters, (filters): Json => ({
		kind: "list",
		source: "product_events",
		filters,
	})),
	attributeKeys: Gen.map(
		Gen.pick([
			{ source: "traces", scope: "span" },
			{ source: "traces", scope: "resource" },
			{ source: "logs" },
			{ source: "logs", scope: "resource" },
			{ source: "metrics", metricName: GAUGE, metricType: "gauge" },
			{ source: "metrics" },
			{ source: "metrics", scope: "resource" },
			{ source: "product_events" },
		]),
		(q): Json => ({ kind: "attributeKeys", ...q }),
	),
	attributeValues: Gen.map(
		Gen.pick([
			{ source: "traces", scope: "span", attributeKey: "http.method" },
			{ source: "traces", scope: "resource", attributeKey: "deployment.environment" },
			{ source: "logs", scope: "log", attributeKey: "user.tier" },
			{ source: "logs", scope: "resource", attributeKey: "deployment.environment" },
			{ source: "metrics", scope: "metric", attributeKey: "route" },
			{ source: "metrics", scope: "resource", attributeKey: "host.name" },
			{
				source: "metrics",
				scope: "resource",
				attributeKey: "host.name",
				metricName: COUNTER,
				metricType: "sum",
			},
			{ source: "product_events", scope: "event", attributeKey: "plan" },
		]),
		(q): Json => ({ kind: "attributeValues", ...q }),
	),
	"errors:facets": Gen.map(
		Gen.partial({ rootOnly: Gen.boolean, services: Gen.map(service, (s) => [s]) }),
		(filters): Json => ({ kind: "facets", source: "errors", filters }),
	),
	"services:facets": Gen.Constant<Json>({ kind: "facets", source: "services" }),
} satisfies Record<string, Gen.Arbitrary<Json>>

type Arm = keyof typeof arms
const ARMS = Rec.keys(arms)
const decodeSpec = Schema.decodeUnknownSync(QuerySpec)

// ---------------------------------------------------------------------------------------------
// Histories
// ---------------------------------------------------------------------------------------------

interface History {
	readonly arm: Arm
	readonly spec: QuerySpec
	/** Which of the three orgs reads. */
	readonly tenant: number
	/** The request window, in seconds from the window start. */
	readonly from: number
	readonly to: number
	readonly world: World
}

const ORGS = 3

const windowOf = Gen.map(
	Gen.all({
		from: Gen.oneOf(Gen.pick([0, 3_600, 7_200]), Gen.int(0, WINDOW_SECONDS - 60)),
		length: Gen.oneOf(Gen.pick([3_600, 7_200, WINDOW_SECONDS]), Gen.int(60, WINDOW_SECONDS)),
	}),
	({ from, length }) => ({ from, to: Number.min(WINDOW_SECONDS, from + length) }),
)

const history: Gen.Arbitrary<History> = Gen.flatMap(Gen.pick(ARMS), (arm) =>
	Gen.map(
		Gen.all({ spec: arms[arm], tenant: Gen.int(0, ORGS - 1), window: windowOf, world: world(ORGS) }),
		(h): History => ({ arm, spec: decodeSpec(h.spec), tenant: h.tenant, ...h.window, world: h.world }),
	),
)

const GROUP_KEYS = [
	"groupByAttributeKeys",
	"groupByAttributeKey",
	"groupByResourceAttributeKey",
	"valueAttributeKey",
	"metricName",
	"metricType",
]

/** A spec that reads every row its arm can: narrowing filters dropped, counts and sums charted. */
const broaden = (spec: Json): Json => {
	const filters = spec.filters
	const metric =
		spec.source === "metrics"
			? "sum"
			: spec.source === "traces" || spec.source === "product_events"
				? "count"
				: spec.metric
	return {
		...spec,
		...(typeof filters === "object" && filters !== null
			? { filters: Rec.filter({ ...filters }, (_value, key) => GROUP_KEYS.includes(key)) }
			: undefined),
		...(typeof spec.metric === "string" ? { metric } : undefined),
	}
}

/** One broad sample of an arm's specs, for the constructed histories. */
const firstSpec = (arm: Arm): QuerySpec =>
	decodeSpec(broaden(Option.getOrThrow(Arr.head(Gen.sample(arms[arm], { count: 1, seed: 7 })))))

const sampleWorld = (seed: number): World =>
	Option.getOrThrow(Arr.head(Gen.sample(world(1, 8, 4), { count: 1, seed })))

/** Every tenant row has an exact twin in each other org, and the other orgs hold rows of their own. */
const twinWorld = (w: World, own: World): World => {
	const twins = <A extends { readonly org: number }>(rows: ReadonlyArray<A>, mine: ReadonlyArray<A>) => [
		...Arr.flatMap(rows, (row) => Arr.map([0, 1, 2], (org) => ({ ...row, org }))),
		...Arr.map(mine, (row, i) => ({ ...row, org: i % 2 === 0 ? 0 : 2 })),
	]
	return {
		spans: twins(w.spans, own.spans),
		logs: twins(w.logs, own.logs),
		points: twins(w.points, own.points),
		events: twins(w.events, own.events),
	}
}

const baseWorld = twinWorld(sampleWorld(11), sampleWorld(12))

const constructedFor = (arm: Arm): Oracle.Constructed<History> => ({
	name: `${arm} over twin rows`,
	enters: [arm],
	history: { arm, spec: firstSpec(arm), tenant: 1, from: 0, to: WINDOW_SECONDS, world: baseWorld },
})

// ---------------------------------------------------------------------------------------------
// The law
// ---------------------------------------------------------------------------------------------

interface Observed {
	readonly tenantOrg: string
	readonly otherOrgs: ReadonlyArray<string>
	/** The answer with only the tenant's rows in. */
	readonly alone: Answer
	/** The answer once the other orgs' rows are in too. */
	readonly mixed: Answer
	readonly statements: ReadonlyArray<SentStatement>
}

/** A result as the JSON the API sends. */
const encodeResult = Schema.encodeEffect(Schema.toCodecJson(QueryEngineResult))

/** Whether an answer names a value only rows carry: the query read some of the tenant's rows. */
const namesARow = (answer: Answer) =>
	"result" in answer &&
	/"(api|web|worker|GET|POST|INFO|WARN|ERROR|signup|purchase|page_view|free|pro|h1|h2|prod|staging)"/.test(
		jsonText(answer.result),
	)

const decodeListResult = Schema.decodeUnknownOption(
	Schema.StructWithRest(Schema.Struct({ data: Schema.Array(Schema.Json) }), [
		Schema.Record(Schema.String, Schema.Json),
	]),
)

/** The answer with one more row, as if another org's row had leaked into it. */
const withLeakedRow = (answer: Answer): Answer =>
	Option.match("result" in answer ? decodeListResult(answer.result) : Option.none(), {
		onNone: () => ({ result: { leaked: "result" in answer ? answer.result : null } }),
		onSome: (list) => ({ result: { ...list, data: [...list.data, { name: "leaked", value: 1 }] } }),
	})

const orgIdsFor = (namespace: number) => (index: number) => `org_iso${namespace}_${index}`

/** The SQL with string literal contents blanked, so keywords and parentheses in values are not read. */
const maskStrings = (sql: string): string => {
	let quoted = false
	let escaped = false
	return Arr.join(
		Arr.map(Str.split("")(sql), (c) => {
			if (!quoted) {
				quoted = c === "'"
				return c
			}
			if (escaped || c === "\\") {
				escaped = !escaped
				return "_"
			}
			quoted = c !== "'"
			return quoted ? "_" : c
		}),
		"",
	)
}

/** Each character's parenthesis depth; a parenthesis counts at its outer depth. */
const depthsOf = (masked: string): ReadonlyArray<number> => {
	let depth = 0
	return Arr.map(Str.split("")(masked), (c) => {
		if (c === "(") depth = depth + 1
		if (c === ")") depth = depth - 1
		return c === "(" ? depth - 1 : depth
	})
}

const CLAUSE_END = /^(?:GROUP\s+BY|ORDER\s+BY|LIMIT|UNION|HAVING|SETTINGS|FORMAT|WINDOW|QUALIFY)\b/i

/** One table read (after FROM or JOIN) and the rest of its own SELECT, nested parentheses blanked. */
interface Read {
	readonly table: string
	readonly scope: string
	readonly maskedScope: string
}

/** Every table read of a statement, each with its own scope; CTE names and table functions are skipped. */
const readsOf = (sql: string): ReadonlyArray<Read> => {
	const masked = maskStrings(sql)
	const depth = depthsOf(masked)
	const ctes = new Set(Arr.map(Array.from(Str.matchAll(masked, /\b(\w+)\s+AS\s*\(/gi)), (m) => m[1] ?? ""))
	return Arr.flatMap(
		Array.from(Str.matchAll(masked, /\b(?:FROM|JOIN)\s+([A-Za-z_]\w*)\b(?!\s*\()/gi)),
		(m): ReadonlyArray<Read> => {
			const table = m[1] ?? ""
			if (ctes.has(table) || /^(numbers|system)$/i.test(table)) return []
			const at = m.index ?? 0
			const from = at + m[0].length
			const level = depth[at] ?? 0
			const stop = Arr.findFirstIndex(
				depth,
				(d, j) =>
					j >= from &&
					(d < level ||
						(d === level &&
							!/\w/.test(masked[j - 1] ?? "") &&
							CLAUSE_END.test(Str.slice(j, j + 16)(masked)))),
			)
			const end = Option.getOrElse(stop, () => sql.length)
			const span = end > from ? Arr.range(from, end - 1) : []
			const own = (text: string) =>
				Arr.join(
					Arr.map(span, (j) => (depth[j] === level ? (text[j] ?? "") : " ")),
					"",
				)
			return [{ table, scope: own(sql), maskedScope: own(masked) }]
		},
	)
}

/** Whether a read's own WHERE carries the tenant predicate, with no OR at its level to bypass it. */
const readScoped = (read: Read, tenantOrg: string) =>
	/\b(?:PRE)?WHERE\b/i.test(read.maskedScope) &&
	!/\bOR\b/i.test(read.maskedScope) &&
	new RegExp(`(?<![\\w.])(?:${read.table}\\.)?OrgId\\s*=\\s*'${tenantOrg}'`).test(read.scope)

/** The first statement with a read that misses the tenant filter in its own scope, or names another org. */
const unscopedStatement = (observed: Observed): Option.Option<Oracle.Violation> =>
	Arr.findFirst(observed.statements, (statement) => {
		const sql = statement.sql
		const missing = Arr.flatMap(readsOf(sql), (read, i) =>
			readScoped(read, observed.tenantOrg) ? [] : [`${read.table} (read ${i + 1})`],
		)
		const foreign = Arr.filter(observed.otherOrgs, (org) => Str.includes(`'${org}'`)(sql))
		return Arr.isReadonlyArrayNonEmpty(missing) ||
			Arr.isReadonlyArrayNonEmpty(foreign) ||
			statement.orgId !== observed.tenantOrg
			? Option.some(
					new Oracle.Violation({
						label: "tenant filter",
						path: "",
						actual: { missing, foreign, sentAs: statement.orgId, sql: Str.slice(0, 1_500)(sql) },
						expected: `every read filtered on OrgId = '${observed.tenantOrg}' in its own WHERE, no other org named`,
					}),
				)
			: Option.none()
	})

/** The statement with the last tenant predicate of its first twice-filtered table loosened. */
const dropLastRepeatedPredicate = (sql: string, tenantOrg: string): string => {
	const predicates = Arr.map(Array.from(Str.matchAll(sql, /\b(\w+)\.OrgId = '/g)), (m) => m[1] ?? "")
	const repeated = Arr.findFirst(
		predicates,
		(table) => Arr.filter(predicates, (t) => t === table).length > 1,
	)
	return Option.getOrElse(
		Option.flatMap(repeated, (table) => {
			const predicate = `${table}.OrgId = '${tenantOrg}'`
			return Option.map(
				Str.lastIndexOf(predicate)(sql),
				(at) =>
					`${Str.slice(0, at)(sql)}${table}.OrgId != ''${Str.slice(at + predicate.length)(sql)}`,
			)
		}),
		() => sql,
	)
}

interface Plan {
	readonly history: History
	readonly request: QueryEngineExecuteRequest
}

const sourceTables = {
	traces: ["spans"],
	errors: ["spans"],
	logs: ["logs"],
	metrics: ["points"],
	product_events: ["events"],
	services: ["spans", "logs", "points", "events"],
} satisfies Record<QuerySpec["source"], ReadonlyArray<Table>>

/** The history with only the tables its spec's source reads: other tables cost inserts, not coverage. */
const relevant = (h: History): History => ({
	...h,
	world: onlyTables(h.world, sourceTables[h.spec.source]),
})

/** What the law owes: how many rows belong to the tenant and to the other orgs. */
interface Expected {
	readonly tenantRows: number
	readonly otherRows: number
}

const rowCount = (w: World) => w.spans.length + w.logs.length + w.points.length + w.events.length

const requestOf = (h: History) =>
	new QueryEngineExecuteRequest({
		startTime: chDateTime(WINDOW_START_MS + h.from * 1_000),
		endTime: chDateTime(WINDOW_START_MS + h.to * 1_000),
		query: h.spec,
	})

/** Rewrites a compiled statement, given the tenant's org and the other orgs of the history. */
type Rewrite = (sql: string, tenantOrg: string, otherOrgs: ReadonlyArray<string>) => string

/** Every so many histories both stores are emptied, so leftover rows never slow the inserts. */
const RESET_EVERY = 20

/** A second store that only ever receives tenants' rows: where the "alone" answers are read. */
class AloneStore extends Context.Service<AloneStore, ChdbEngineApi>()("OrgIsolationAloneStore") {}

const storesLayer = Layer.mergeAll(
	chdbEngineLayer,
	Layer.effect(AloneStore, makeChdbEngine).pipe(Layer.provide(FetchHttpClient.layer)),
)

/** Both executions of one history, one per store; `rewrite` plants a broken compile. */
const observe = (plan: Plan, rewrite: Rewrite = (sql) => sql) =>
	Effect.gen(function* () {
		const mixedStore = yield* ChdbEngine
		const aloneStore = yield* AloneStore
		const namespace = mixedStore.fresh()
		if (namespace % RESET_EVERY === 0) {
			yield* Effect.all([mixedStore.reset, aloneStore.reset], { concurrency: 2 })
		}
		const orgIdOf = orgIdsFor(namespace)
		const { history: h } = plan
		const tenantOrg = orgIdOf(h.tenant)
		const tenant = { orgId: Schema.decodeSync(OrgId)(tenantOrg) }
		const otherOrgs = Arr.filter(Arr.map(Arr.range(0, ORGS - 1), orgIdOf), (org) => org !== tenantOrg)
		const statements: Array<SentStatement> = []
		const answerOn = (store: ChdbEngineApi, rows: World) =>
			Effect.flatMap(insertWorld(store, rows, orgIdOf), () =>
				makeQueryEngineExecute(
					chdbWarehouse(store, statements, (sql) => rewrite(sql, tenantOrg, otherOrgs)),
				)(tenant, plan.request).pipe(
					Effect.flatMap((response) => encodeResult(response.result)),
					Effect.map((result): Answer => ({ result: canonical(result) })),
					Effect.catch((error) =>
						Effect.succeed<Answer>({ error: `${error._tag}: ${error.message}` }),
					),
				),
			)
		const [alone, mixed] = yield* Effect.all(
			[
				answerOn(
					aloneStore,
					filterWorld(h.world, (row) => row.org === h.tenant),
				),
				answerOn(mixedStore, h.world),
			],
			{ concurrency: 2 },
		)
		return { tenantOrg, otherOrgs, alone, mixed, statements } satisfies Observed
	})

// Two failures would compare equal, so a history must answer on both stores to count.
const check = (_plan: Plan, observed: Observed, _expected: Expected) =>
	Oracle.first(
		"error" in observed.alone || "error" in observed.mixed
			? Oracle.differs("answered", { alone: observed.alone, mixed: observed.mixed }, "two answers")
			: Oracle.pass,
		Oracle.differs("noninterference", observed.mixed, observed.alone, Diff.near(1e-9)),
		unscopedStatement(observed),
	)

const isolation = Oracle.law({
	id: "query-engine org isolation",
	statement:
		"For every query spec the query engine executes and every tenant, adding other orgs' rows to the warehouse never changes the tenant's answer, and every statement it sends filters each table it reads on the tenant's OrgId and names no other org.",
	authority:
		"Org-scoped reads are mandatory (every tenant read is scoped to its org); the query engine's QueryTenant port carries only the org scope (packages/query-engine/src/runtime/ports.ts).",
	limits: "Three orgs, up to 24 rows per table, one six-hour window yesterday. Specs come from small vocabularies so they select rows; raw SQL (isolated by per-org credentials, not by the compiler), PromQL label values and the session-side product filters are out of scope. Answers compare as multisets (row order among ties is free) with floats within 1e-9. The static check scans text, not a parsed tree: each table named after FROM/JOIN must carry the tenant predicate at its own parenthesis level up to the end of its SELECT, with no OR at that level. It does not tell the WHERE from an ON or HAVING of the same SELECT, nor a JOIN's table from the FROM table when the predicate is unqualified, and a table read through a function is not seen by it; the differential check still covers those.",
	owns: ["packages/query-engine/src/runtime/query-engine.ts#makeQueryEngineExecute"],
	histories: {
		arbitrary: history,
		constructed: [
			...Arr.map(ARMS, constructedFor),
			{
				name: "a breakdown by service, the other orgs alone holding errors",
				history: {
					arm: "traces:breakdown",
					spec: decodeSpec({
						kind: "breakdown",
						source: "traces",
						metric: "error_rate",
						groupBy: "service",
					}),
					tenant: 0,
					from: 0,
					to: WINDOW_SECONDS,
					world: {
						...baseWorld,
						spans: Arr.map(baseWorld.spans, (s) => ({
							...s,
							status: s.org === 0 ? ("Ok" as const) : ("Error" as const),
						})),
					},
				},
			},
		],
		// 20 arms, not drawn uniformly (int draws lean to the range's edges), the rarest in about 3% of
		// histories. About 1 seed in 700 misses one at 250 runs; the random seed then draws extra rounds.
		runs: 250,
		states: [...ARMS, "non-empty answer", "other orgs' rows"],
	},
	resolve: (h: History): Plan => ({ history: relevant(h), request: requestOf(h) }),
	model: (plan): Expected => ({
		tenantRows: rowCount(filterWorld(plan.history.world, (row) => row.org === plan.history.tenant)),
		otherRows: rowCount(filterWorld(plan.history.world, (row) => row.org !== plan.history.tenant)),
	}),
	run: (plan) => observe(plan),
	check,
	reached: (plan, observed, expected) => [
		plan.history.arm,
		...(namesARow(observed.alone) ? ["non-empty answer"] : []),
		...(expected.otherRows > 0 ? ["other orgs' rows"] : []),
	],
	calibrations: [
		{
			name: "another org's row in the answer",
			history: "traces:breakdown over twin rows",
			label: "noninterference",
			corrupt: (observed) => ({ ...observed, mixed: withLeakedRow(observed.mixed) }),
		},
		{
			name: "a statement without the tenant filter",
			history: "logs:count over twin rows",
			label: "tenant filter",
			corrupt: (observed) => ({
				...observed,
				statements: Arr.map(observed.statements, (s) => ({
					...s,
					sql: Str.replaceAll(`.OrgId = '${observed.tenantOrg}'`, ".OrgId != ''")(s.sql),
				})),
			}),
		},
		{
			// The same table read in several branches: one branch losing its filter must still fail.
			name: "one of two reads of a table without the tenant filter",
			history: "errors:facets over twin rows",
			label: "tenant filter",
			corrupt: (observed) => ({
				...observed,
				statements: Arr.map(observed.statements, (s) => ({
					...s,
					sql: dropLastRepeatedPredicate(s.sql, observed.tenantOrg),
				})),
			}),
		},
		{
			name: "a statement sent for another org",
			history: "metrics:timeseries over twin rows",
			label: "tenant filter",
			corrupt: (observed) => ({
				...observed,
				statements: Arr.map(observed.statements, (s) => ({
					...s,
					sql: `${s.sql} /* '${observed.otherOrgs[0] ?? ""}' */`,
				})),
			}),
		},
	],
})

/**
 * A compile whose tenant predicate also admits the history's other orgs. Their org ids are fresh,
 * so only this history's rows can leak: the differential must catch it on every arm.
 */
const admitOtherOrgs: Rewrite = (sql, tenantOrg, otherOrgs) =>
	Str.replaceAll(
		`.OrgId = '${tenantOrg}'`,
		`.OrgId IN (${Arr.join(
			Arr.map([tenantOrg, ...otherOrgs], (org) => `'${org}'`),
			", ",
		)})`,
	)(sql)

describe.skipIf(!chdbEnabled)("org isolation on chDB", () => {
	layer(storesLayer, { timeout: 120_000 })("two chDB stores", (it) => {
		// A seed takes about 72 s in CI, and up to three times that when it draws every extra round.
		Oracle.testIn(it, isolation, { timeout: 240_000 })

		it.effect(
			"planted: a compile that also admits the other orgs is caught on every arm",
			() =>
				Effect.gen(function* () {
					const unnoticed = yield* Effect.filter(ARMS, (arm) => {
						const h = constructedFor(arm)
						if (!("history" in h)) return Effect.succeed(true)
						// Both checks on their own: the differential and the static scan.
						return Effect.map(
							observe(isolation.resolve(h.history), admitOtherOrgs),
							(observed) =>
								Option.isNone(
									Oracle.differs(
										"noninterference",
										observed.mixed,
										observed.alone,
										Diff.near(1e-9),
									),
								) || Option.isNone(unscopedStatement(observed)),
						)
					})
					assert.deepStrictEqual(unnoticed, [])
				}),
			120_000,
		)
	})
})
