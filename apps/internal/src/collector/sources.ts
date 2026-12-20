/**
 * The collector's sources, derived from the catalog. Each source has its own cursor and returns
 * `(feature, org, day, events)` rows for one time range. Several features share a source when they
 * read the same datasource, so one query covers them all.
 */
import type { InternalReadDatasource } from "../resources/tinybird-scopes.ts"
import { Array as Arr, Effect, Number as Num, Option, Record as Rec, Schema, String as Str } from "effect"
import { ANY_DATA } from "../store/index.ts"
import { DAY_SECONDS, HOUR_SECONDS } from "../store/days.ts"
import { ANY_DATA_BINDING, BINDINGS, type Binding } from "./catalog.ts"

export interface UsageRow {
	readonly feature: string
	readonly org: string
	readonly day: number
	readonly events: number
}

/** A half-open range of unix seconds. */
export interface Range {
	readonly start: number
	readonly end: number
}

export interface TinybirdSource {
	readonly name: string
	readonly features: ReadonlyArray<string>
	readonly grain: "hour" | "day"
	/** Longest range one query may cover: traces scans time out past a few days. */
	readonly stepSeconds: number
	readonly backfillDays: number
	readonly sql: (range: Range, internalOrgId: string) => string
	readonly toRows: (
		raw: ReadonlyArray<unknown>,
	) => Effect.Effect<ReadonlyArray<UsageRow>, Schema.SchemaError>
}

export interface PostgresSource {
	readonly name: string
	readonly feature: string
	readonly table: string
}

/** Cheap datasources take up to 7 days a query, traces 12 hours. */
export const CHEAP_STEP = Num.multiply(7, DAY_SECONDS)
export const TRACES_STEP = Num.multiply(12, HOUR_SECONDS)
/** Cheap sources backfill 180 days so the 90-day window has its previous window; traces 90. */
export const CHEAP_BACKFILL_DAYS = 180
export const TRACES_BACKFILL_DAYS = 90

/** A ClickHouse string literal. */
export const quote = (value: string): string =>
	`'${Str.replaceAll("'", "\\'")(Str.replaceAll("\\", "\\\\")(value))}'`

const dayExpr = (column: string): string => `intDiv(toUnixTimestamp(toDateTime(${column}, 'UTC')), 86400)`

const timeFilter = (column: string, grain: "hour" | "day", range: Range): string =>
	grain === "day"
		? `${column} >= toDate(toDateTime(${range.start}, 'UTC')) AND ${column} < toDate(toDateTime(${range.end}, 'UTC'))`
		: `${column} >= toDateTime(${range.start}, 'UTC') AND ${column} < toDateTime(${range.end}, 'UTC')`

const and = (parts: ReadonlyArray<string>): string =>
	Arr.join(
		Arr.map(parts, (p) => `(${p})`),
		" AND ",
	)

// Tinybird and Postgres return counts as numbers or, for 64-bit ints, strings.
export const Count = Schema.Union([Schema.Number, Schema.NumberFromString])
const UsageRowSchema = Schema.Struct({
	feature: Schema.String,
	org: Schema.String,
	day: Count,
	events: Count,
})
const decodeUsage = Schema.decodeUnknownEffect(Schema.Array(UsageRowSchema))

/**
 * One query that counts rows per org and day for several conditions at once, then turns the
 * per-condition counts into one row per feature with ARRAY JOIN.
 */
const unpivotSql = (spec: {
	readonly table: InternalReadDatasource
	readonly org: string
	readonly time: string
	readonly grain: "hour" | "day"
	readonly where: ReadonlyArray<string>
	readonly items: ReadonlyArray<readonly [key: string, when: string]>
	readonly internalOrgId: string
	readonly range: Range
}): string => {
	const tuples = Arr.join(
		Arr.map(spec.items, ([key, when]) => `tuple(${quote(key)}, countIf(${when}))`),
		", ",
	)
	const internal = quote(spec.internalOrgId)
	return `SELECT f.1 AS feature, org, day, toUInt32(f.2) AS events FROM (
SELECT ${spec.org} AS org, ${dayExpr(spec.time)} AS day, [${tuples}] AS fs
FROM ${spec.table}
WHERE ${and([timeFilter(spec.time, spec.grain, spec.range), ...spec.where])}
GROUP BY org, day
) ARRAY JOIN fs AS f
WHERE f.2 > 0 AND org != '' AND org != ${internal}`
}

const isKind = <K extends Binding["kind"]>(
	kind: K,
	binding: Binding,
): binding is Extract<Binding, { readonly kind: K }> => binding.kind === kind

const bindingsOf = <K extends Binding["kind"]>(
	kind: K,
): ReadonlyArray<readonly [string, Extract<Binding, { readonly kind: K }>]> =>
	Arr.getSomes(
		Arr.map(Rec.toEntries(BINDINGS), ([key, binding]) =>
			isKind(kind, binding) ? Option.some([key, binding] as const) : Option.none(),
		),
	)

const serviceUsage = (): TinybirdSource => {
	const items: ReadonlyArray<readonly [string, string]> = [
		...Arr.map(bindingsOf("service_usage"), ([key, b]) => [key, b.when] as const),
		[ANY_DATA, ANY_DATA_BINDING.when],
	]
	return {
		name: "tb:service_usage",
		features: Arr.map(items, ([key]) => key),
		grain: "hour",
		stepSeconds: CHEAP_STEP,
		backfillDays: CHEAP_BACKFILL_DAYS,
		sql: (range, internalOrgId) =>
			unpivotSql({
				table: "service_usage",
				org: "OrgId",
				time: "Hour",
				grain: "hour",
				where: [`OrgId != ${quote(internalOrgId)}`],
				items,
				internalOrgId,
				range,
			}),
		toRows: decodeUsage,
	}
}

/** Datasources the raw SQL below names, typed so a table the token cannot read is a compile error. */
const FEATURE_USAGE_DAILY: InternalReadDatasource = "org_feature_usage_daily"
const PRODUCT_EVENTS: InternalReadDatasource = "product_events"
const TRACES: InternalReadDatasource = "traces"

/**
 * Every `feature_usage` feature in one query over `org_feature_usage_daily`, which holds only
 * counts per org, feature and day. Its `Feature` values map to catalog keys by `transform`.
 */
const featureUsageSource = (): TinybirdSource => {
	const items = bindingsOf("feature_usage")
	const features = Arr.join(
		Arr.map(items, ([, b]) => quote(b.feature)),
		", ",
	)
	const keys = Arr.join(
		Arr.map(items, ([key]) => quote(key)),
		", ",
	)
	return {
		name: "tb:feature_usage",
		features: Arr.map(items, ([key]) => key),
		grain: "day",
		stepSeconds: CHEAP_STEP,
		backfillDays: CHEAP_BACKFILL_DAYS,
		// Unmerged SummingMergeTree parts hold one day more than once, so `sum` and not the row.
		sql: (range, internalOrgId) => {
			const internal = quote(internalOrgId)
			return `SELECT transform(Feature, [${features}], [${keys}], '') AS feature, OrgId AS org,
	${dayExpr("Day")} AS day, toUInt32(sum(Events)) AS events
FROM ${FEATURE_USAGE_DAILY}
WHERE ${and([
				timeFilter("Day", "day", range),
				`Feature IN (${features})`,
				"OrgId != ''",
				`OrgId != ${internal}`,
			])}
GROUP BY feature, org, day
HAVING events > 0`
		},
		toRows: decodeUsage,
	}
}

const alertChecks = (): TinybirdSource => {
	const items = Arr.map(bindingsOf("alert_checks"), ([key, b]) => [key, b.when] as const)
	return {
		name: "tb:alert_checks",
		features: Arr.map(items, ([key]) => key),
		grain: "hour",
		stepSeconds: CHEAP_STEP,
		backfillDays: CHEAP_BACKFILL_DAYS,
		sql: (range, internalOrgId) =>
			unpivotSql({
				table: "alert_checks",
				org: "OrgId",
				time: "Timestamp",
				grain: "hour",
				where: [`OrgId != ${quote(internalOrgId)}`],
				items,
				internalOrgId,
				range,
			}),
		toRows: decodeUsage,
	}
}

/** The org on an AI span: `orgId`, else `maple.org_id`. */
const AI_ORG = "if(SpanAttributes['orgId'] != '', SpanAttributes['orgId'], SpanAttributes['maple.org_id'])"

const aiSource = (): TinybirdSource => {
	const items = Arr.map(bindingsOf("ai"), ([key, b]) => [key, b.when] as const)
	return {
		name: "tb:ai",
		features: Arr.map(items, ([key]) => key),
		grain: "hour",
		stepSeconds: TRACES_STEP,
		backfillDays: TRACES_BACKFILL_DAYS,
		sql: (range, internalOrgId) =>
			unpivotSql({
				table: TRACES,
				org: AI_ORG,
				time: "Timestamp",
				grain: "hour",
				where: [
					`OrgId = ${quote(internalOrgId)}`,
					"ServiceName IN ('maple-ai', 'maple-chat')",
					Arr.join(
						Arr.map(items, ([, when]) => `(${when})`),
						" OR ",
					),
				],
				items,
				internalOrgId,
				range,
			}),
		toRows: decodeUsage,
	}
}

const pageSource = (): TinybirdSource => {
	const pages = bindingsOf("page")
	const segments = Arr.join(
		Arr.map(pages, ([, b]) => quote(b.segment)),
		", ",
	)
	const keys = Arr.join(
		Arr.map(pages, ([key]) => quote(key)),
		", ",
	)
	return {
		name: "tb:pages",
		features: Arr.map(pages, ([key]) => key),
		grain: "hour",
		stepSeconds: CHEAP_STEP,
		backfillDays: CHEAP_BACKFILL_DAYS,
		sql: (range, internalOrgId) => {
			const internal = quote(internalOrgId)
			return `SELECT feature, org, day, toUInt32(count()) AS events FROM (
SELECT GroupId AS org, ${dayExpr("Timestamp")} AS day,
	transform(splitByChar('/', PagePath)[2], [${segments}], [${keys}], '') AS feature
FROM ${PRODUCT_EVENTS}
WHERE ${and([
				timeFilter("Timestamp", "hour", range),
				`OrgId = ${internal}`,
				"Host = 'app.maple.dev'",
				"Kind = 'navigation'",
				"GroupId != ''",
				`GroupId != ${internal}`,
			])}
) WHERE feature != ''
GROUP BY feature, org, day`
		},
		toRows: decodeUsage,
	}
}

const ApiRowSchema = Schema.Struct({
	org: Schema.String,
	day: Count,
	method: Schema.String,
	route: Schema.String,
	events: Count,
})
const decodeApi = Schema.decodeUnknownEffect(Schema.Array(ApiRowSchema))

/** Map one maple-api write route to the catalog feature it counts for, if any. */
export const apiFeatureOf = (method: string, route: string): Option.Option<string> =>
	Option.map(
		Arr.findFirst(bindingsOf("api"), ([, b]) => b.matches(method, route)),
		([key]) => key,
	)

const apiSource = (): TinybirdSource => ({
	name: "tb:api",
	features: Arr.map(bindingsOf("api"), ([key]) => key),
	grain: "hour",
	stepSeconds: TRACES_STEP,
	backfillDays: TRACES_BACKFILL_DAYS,
	// The route is on the Server span and the tenant org on other spans, so group by trace first.
	sql: (range, internalOrgId) => {
		const internal = quote(internalOrgId)
		return `SELECT org, day, method, route, toUInt32(count()) AS events FROM (
SELECT TraceId,
	anyIf(SpanAttributes['http.route'], SpanKind = 'Server' AND SpanAttributes['http.route'] != '') AS route,
	anyIf(SpanAttributes['http.request.method'], SpanKind = 'Server' AND SpanAttributes['http.route'] != '') AS method,
	anyIf(SpanAttributes['orgId'], SpanAttributes['orgId'] != '') AS org,
	${dayExpr("min(Timestamp)")} AS day
FROM ${TRACES}
WHERE ${and([
			timeFilter("Timestamp", "hour", range),
			`OrgId = ${internal}`,
			"ServiceName = 'maple-api'",
			"SpanAttributes['http.route'] != '' OR SpanAttributes['orgId'] != ''",
		])}
GROUP BY TraceId
) WHERE route != '' AND org != '' AND org != ${internal} AND method IN ('POST', 'PATCH', 'PUT')
GROUP BY org, day, method, route`
	},
	toRows: (raw) =>
		decodeApi(raw).pipe(
			Effect.map((rows) =>
				Arr.getSomes(
					Arr.map(rows, (row) =>
						Option.map(apiFeatureOf(row.method, row.route), (feature) => ({
							feature,
							org: row.org,
							day: row.day,
							events: row.events,
						})),
					),
				),
			),
		),
})

/** Every Tinybird source, in collection order. */
export const TINYBIRD_SOURCES: ReadonlyArray<TinybirdSource> = [
	serviceUsage(),
	featureUsageSource(),
	alertChecks(),
	pageSource(),
	apiSource(),
	aiSource(),
]

/** One cursor per Postgres table, so a table added later backfills on its own. */
export const POSTGRES_SOURCES: ReadonlyArray<PostgresSource> = Arr.map(
	bindingsOf("postgres"),
	([key, binding]) => ({ name: `pg:${key}`, feature: key, table: binding.table }),
)
