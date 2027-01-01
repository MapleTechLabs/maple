import { escapeClickHouseString } from "@maple-dev/effect-orm/sql"
import type { OrgId } from "@maple/domain/http"
import * as Policy from "@maple/domain/policy"
import { Array as Arr, Context, Effect, Option, Record as Rec, String as Str } from "effect"
import type { RuntimeBackendConfig } from "../org/OrgClickHouseRuntimeConfig"
import type { RetentionReadHorizon } from "../retention/RetentionService"

// How a namespace-limited role's reads are kept to its namespaces in the warehouse
// (`docs/custom-roles.md`). A datasource that is not listed here cannot be read by one at all.

/**
 * The data scope of the request in progress, set by the auth layers. It holds for every warehouse
 * read the request makes, whichever tenant the read is made as.
 */
export class CurrentDataScope extends Context.Reference<Policy.DataScope>(
	"@maple/backend/services/warehouse/CurrentDataScope",
	{ defaultValue: () => Policy.ALL_DATA },
) {}

/** A retention read horizon pinned to one organization for the computation in progress. */
export interface PinnedRetentionHorizon {
	readonly orgId: OrgId
	readonly horizon: RetentionReadHorizon
}

/**
 * The retention read horizon resolved when a cache key is built (`QueryEngineService`). Route
 * resolution and org read-token minting honor it for the matching org so a mid-miss retention
 * update cannot compute rows under a newer horizon and store them under the older horizon's key.
 */
export class CurrentRetentionHorizon extends Context.Reference<Option.Option<PinnedRetentionHorizon>>(
	"@maple/backend/services/warehouse/CurrentRetentionHorizon",
	{ defaultValue: () => Option.none() },
) {}

/** Returns the pinned retention horizon when one is in scope for `orgId`; otherwise loads it. */
export const effectiveRetentionHorizon = (
	orgId: OrgId,
	load: (orgId: OrgId) => Effect.Effect<RetentionReadHorizon>,
): Effect.Effect<RetentionReadHorizon> =>
	Effect.flatMap(CurrentRetentionHorizon, (pinned) =>
		Option.isSome(pinned) && pinned.value.orgId === orgId
			? Effect.succeed(pinned.value.horizon)
			: load(orgId),
	)

/** The database a cache key was built for, pinned to one organization: its own, or `None` for the managed one. */
export interface PinnedClickHouse {
	readonly orgId: OrgId
	readonly config: Option.Option<RuntimeBackendConfig>
}

/** Set while a cache miss is computed, so route resolution cannot read another database than the key names. */
export class CurrentClickHouse extends Context.Reference<Option.Option<PinnedClickHouse>>(
	"@maple/backend/services/warehouse/CurrentClickHouse",
	{ defaultValue: () => Option.none() },
) {}

const sameDatabase = Option.makeEquivalence<RuntimeBackendConfig>(
	(a, b) => a.url === b.url && a.user === b.user && a.database === b.database,
)

/** The pinned database when `current` is another one; `current` otherwise, so a rotated password applies. */
export const effectiveClickHouse = (
	orgId: OrgId,
	current: Option.Option<RuntimeBackendConfig>,
): Effect.Effect<Option.Option<RuntimeBackendConfig>> =>
	Effect.map(CurrentClickHouse, (pinned) =>
		Option.isSome(pinned) && pinned.value.orgId === orgId && !sameDatabase(pinned.value.config, current)
			? pinned.value.config
			: current,
	)

/**
 * A resolved cache partition key together with the retention horizon and database (if any) that built
 * it. Wrap cache-miss work with {@link providePinnedScope} so warehouse reads use the same ones.
 */
export interface ResolvedCacheScope {
	readonly key: string
	readonly retention: Option.Option<PinnedRetentionHorizon>
	readonly clickHouse: Option.Option<PinnedClickHouse>
}

export const providePinnedScope =
	({ retention, clickHouse }: Omit<ResolvedCacheScope, "key">) =>
	<A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> => {
		const pinned = Option.isSome(retention)
			? Effect.provideService(effect, CurrentRetentionHorizon, retention)
			: effect
		return Option.isSome(clickHouse)
			? Effect.provideService(pinned, CurrentClickHouse, clickHouse)
			: pinned
	}

/** What a tenant holds, as far as its data scope goes. */
export interface DataScopeTenant {
	readonly permissions?: ReadonlyArray<string> | undefined
	readonly namespaces?: ReadonlyArray<string> | undefined
}

/**
 * The scope a read made as `tenant` runs under: the request's and the tenant's own, whichever is
 * narrower. Warehouse reads and the result caches above them both use it, so they cannot disagree.
 */
export const effectiveDataScope = Effect.fnUntraced(function* (tenant: DataScopeTenant) {
	const requested = yield* CurrentDataScope
	return Policy.narrowDataScope(
		requested,
		tenant.permissions === undefined
			? Policy.ALL_DATA
			: Policy.dataScopeOf({ permissions: tenant.permissions, namespaces: tenant.namespaces }),
	)
})

/** {@link effectiveDataScope} as a cache key part: entries share it only when they read the same rows. */
export const effectiveDataScopeKey = (tenant: DataScopeTenant) =>
	Effect.map(effectiveDataScope(tenant), Policy.dataScopeKey)

/** Default {@link ResolvedCacheScope} without a retention horizon, for callers without `RetentionService`. */
export const defaultCacheScopeFor = (tenant: DataScopeTenant): Effect.Effect<ResolvedCacheScope> =>
	Effect.map(effectiveDataScopeKey(tenant), (key) => ({
		key,
		retention: Option.none(),
		clickHouse: Option.none(),
	}))

// How a datasource is kept to a namespace: by its own `ServiceNamespace` column, by the
// `service.namespace` of the row's resource attributes, or not at all for a `locator`, which says
// where a trace's spans live (ids and time buckets) and is read only by queries Maple wrote.
type ScopeColumn = "namespace" | "resource" | "locator"

const column = (kind: ScopeColumn, names: ReadonlyArray<string>) =>
	Arr.map(names, (name) => [name, kind] as const)

/**
 * Every datasource a namespace-limited role may read. Adding one is a decision: every row must
 * carry its own namespace. A service name is not enough: two namespaces can share one, and whoever
 * can send telemetry can claim one.
 */
export const SCOPED_DATASOURCES: ReadonlyMap<string, ScopeColumn> = new Map([
	...column("namespace", [
		"logs_aggregates_hourly",
		"service_overview_hourly",
		"service_overview_minutely",
		"service_overview_spans",
		"span_calls_hourly",
		"trace_facets_hourly",
		"trace_list_mv",
		"user_activity_daily",
		"user_activity_hourly",
	]),
	...column("resource", [
		"logs",
		"metric_resources",
		"metrics_exponential_histogram",
		"metrics_gauge",
		"metrics_histogram",
		"metrics_sum",
		"profiles",
		"traces",
	]),
	...column("locator", ["trace_index"]),
])

// The only columns a read may answer with from a locator: a trace's id and its first and last span start.
const LOCATOR_TIMES_ONLY =
	/^(?:\s*(?:[a-z_]+\.TraceId AS traceId|min\([a-z_]+\.MinTimestamp\) AS timestamp|max\([a-z_]+\.MaxTimestamp\) AS endTimestamp),?)+\s*$/

// Per locator: each innermost SELECT that reads it, and any mention of it as a table that is not
// `FROM locator`. Built once, on first use: both run on every limited read.
const locatorPatterns = new Map<string, { readonly reads: RegExp; readonly elsewhere: RegExp }>()
const patternsOf = (locator: string) => {
	const known = locatorPatterns.get(locator)
	if (known !== undefined) return known
	const built = {
		reads: new RegExp(`(IN \\()?SELECT((?:(?!SELECT)[\\s\\S])*?)FROM ${locator}\\b`, "g"),
		elsewhere: new RegExp(`(?<!FROM )\\b${locator}\\b(?!\\.)`),
	}
	locatorPatterns.set(locator, built)
	return built
}

/**
 * What a compiled statement answers with from `locator`: the select list of each innermost
 * SELECT that reads it and is neither a seek into another table (`IN (SELECT … FROM locator`)
 * nor a trace's times. Pass the statement without its string literals.
 */
export const locatorAnswers = (statement: string, locator: string): ReadonlyArray<string> =>
	Arr.flatMap(
		Arr.fromIterable(Str.matchAll(patternsOf(locator).reads)(statement)),
		([, seek, selected = ""]) =>
			seek !== undefined || LOCATOR_TIMES_ONLY.test(selected) ? [] : [Str.trim(selected)],
	)

/**
 * The columns of each locator that only say where a trace's spans live. Every other column of
 * its definition is a measure: it describes traces of every namespace (`locatorMeasureColumns`).
 */
export const LOCATOR_KEY_COLUMNS = {
	trace_index: [
		"OrgId",
		"TraceId",
		"ServiceName",
		"Bucket",
		"MinTimestamp",
		"MaxTimestamp",
		"RetentionDays",
	],
} satisfies Record<string, ReadonlyArray<string>>

/** The measures among `columns`, a locator's columns as its definition lists them. */
export const locatorMeasureColumns = (
	locator: string,
	columns: ReadonlyArray<string>,
): ReadonlyArray<string> => {
	const keys = Arr.flatMap(Rec.toEntries(LOCATOR_KEY_COLUMNS), ([name, listed]) =>
		name === locator ? listed : [],
	)
	return Arr.filter(columns, (name) => !keys.includes(name))
}

/** Matches any of `columns` named as a word, however it is qualified. Case matters: `spanCount` is an alias. */
export const columnsNamed = (columns: ReadonlyArray<string>): RegExp =>
	columns.length === 0 ? /(?!)/ : new RegExp(`\\b(?:${Arr.join(columns, "|")})\\b`)

/**
 * Whether a namespace-limited role must be refused `statement` for its use of `locator`, which is
 * read unfiltered: it answers with the locator's rows, reads it other than as `FROM locator` (a
 * join), or names one of its `measures` anywhere. Pass the statement without its string literals.
 */
export const locatorExposed = (statement: string, locator: string, measures: RegExp): boolean =>
	locatorAnswers(statement, locator).length > 0 ||
	patternsOf(locator).elsewhere.test(statement) ||
	measures.test(statement)

const NAMESPACE_SQL = {
	namespace: "ServiceNamespace",
	resource: "ResourceAttributes['service.namespace']",
} as const

/** Which statement a row filter is for: one Maple compiled, or SQL the caller wrote. */
export type ScopedRead = "compiled" | "caller-sql"

/**
 * The condition that keeps `datasource` to `namespaces`. `None` when it cannot be kept to them: a
 * limited role must not read it. Only values `Policy.isScopeValue` accepts are written, escaped.
 */
export const rowFilterFor = (
	datasource: string,
	namespaces: ReadonlyArray<string>,
	read: ScopedRead,
): Option.Option<string> => {
	const kind = SCOPED_DATASOURCES.get(datasource)
	if (kind === undefined) return Option.none()
	// A locator's rows are never the answer of a compiled read; caller SQL could select them.
	if (kind === "locator") return read === "compiled" ? Option.some("1 = 1") : Option.none()
	const values = Arr.filter(namespaces, Policy.isScopeValue)
	// `IN ()` is not SQL; no namespace at all reads no row.
	if (values.length === 0) return Option.some("1 = 0")
	const literals = Arr.map(values, (value) => `'${escapeClickHouseString(value)}'`)
	return Option.some(`${NAMESPACE_SQL[kind]} IN (${Arr.join(literals, ", ")})`)
}
