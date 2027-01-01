// Shared query helpers
//
// Reusable expression builders and WHERE condition helpers used across
// traces, alerts, services, and metrics queries.

import type { DateTime } from "effect"
import { finiteOrZero } from "./format"
import type { AttributeFilter, MetricType } from "@maple/domain/query-engine"
import * as CH from "@maple-dev/effect-orm/expr"
import { param } from "@maple-dev/effect-orm/clickhouse"
import type { ColumnAccessor } from "@maple-dev/effect-orm/clickhouse"
import * as Datasources from "@maple/domain/tinybird/datasources"
import { orgIdParam, utcSecondsParam } from "../tables"
import { deploymentEnvExpr } from "@maple/domain/tinybird/semconv-renames"
import { buildAttrFilterCondition, httpDisplaySpanName } from "../../traces-shared"
import type { AttributeIndexMode, EnvironmentSource } from "../../capabilities"
import * as T from "@maple-dev/effect-orm/clickhouse"
import { Number as Num, Array as Arr, String as Str } from "effect"

/**
 * A timeseries row's bucket. `wholeRange` keys every row at `startTime`, so the
 * query returns one aggregate per group over exactly its range: an alert window
 * slides by the minute and rarely starts on the epoch grid `toStartOfInterval` uses.
 */
export function timeseriesBucket<Q>(column: CH.Expr<DateTime.Utc, Q>, wholeRange: boolean | undefined) {
	const epochAligned = CH.toStartOfInterval(column, param.int("bucketSeconds"))
	const rangeStart = CH.toDateTime(utcSecondsParam("startTime"))
	const chosen = wholeRange ? rangeStart : epochAligned
	// One expression type whichever branch is taken, declaring both branches' params.
	return CH.makeExpr(CH.toFragment(chosen), CH.schemaOf<DateTime.Utc>(chosen), undefined, [
		epochAligned,
		rangeStart,
	])
}

/**
 * The half-open end of a `wholeRange` query: an alert window is [startTime, endTime),
 * while the shared source filters keep their inclusive `<= endTime` for dashboards.
 */
export function wholeRangeEnd<Q>(
	column: CH.Expr<DateTime.Utc, Q>,
	wholeRange: boolean | undefined,
): CH.Condition | undefined {
	return wholeRange ? column.lt(utcSecondsParam("endTime")) : undefined
}

/**
 * Build the standard APDEX aggregation expressions (satisfiedCount,
 * toleratingCount, apdexScore) from a duration expression and threshold.
 *
 * Per the Apdex spec, a *failed* request counts as frustrated regardless of how
 * fast it was. When `errorCondition` is supplied, errored spans are excluded
 * from the satisfied and tolerating buckets (they remain in `total`, so they
 * drag the score down). Omitting it falls back to latency-only classification.
 *
 * @param durationMs - An expression representing span duration in milliseconds
 *                     (typically `$.Duration.div(1000000)`)
 * @param thresholdMs - The APDEX "T" threshold in milliseconds
 * @param errorCondition - Optional predicate identifying errored spans
 *                         (typically `$.StatusCode.eq("Error")`)
 */
export function apdexExprs(
	durationMs: CH.Expr<number | null>,
	thresholdMs: number,
	errorCondition?: CH.Condition,
) {
	const satisfiedLatency = durationMs.lt(thresholdMs)
	const toleratingLatency = durationMs.gte(thresholdMs).and(durationMs.lt(Num.multiply(thresholdMs, 4)))
	// Gate the latency buckets on "not an error" so failed requests fall through
	// to frustrated. `total` still counts every span, so errors pull the score down.
	const satisfiedCond = errorCondition ? CH.not(errorCondition).and(satisfiedLatency) : satisfiedLatency
	const toleratingCond = errorCondition ? CH.not(errorCondition).and(toleratingLatency) : toleratingLatency
	const satisfied = CH.countIf(satisfiedCond)
	const tolerating = CH.countIf(toleratingCond)
	const total = CH.count()
	// Split the formula so SQL operator precedence stays correct.
	// (s + t*0.5) / n  ≡  s/n + (t*0.5)/n
	// Writing it as `satisfied.add(tolerating.mul(0.5)).div(count())` would
	// compile to `satisfied + tolerating * 0.5 / count()`, which by SQL
	// precedence evaluates as `satisfied + ((tolerating*0.5)/count())` — i.e.
	// returns ~`satisfied`, not a 0–1 ratio.
	const satisfiedRatio = satisfied.div(total)
	const toleratingRatio = tolerating.mul(0.5).div(total)
	return {
		satisfiedCount: satisfied,
		toleratingCount: tolerating,
		apdexScore: CH.if_(total.gt(0), CH.round_(satisfiedRatio.add(toleratingRatio), 4), CH.lit(0)),
	}
}

/**
 * HTTP attribute keys projected into `rootSpanAttributes`. Mirrors the web app's
 * trace-list projection and the hierarchy query's `TREE_SPAN_ATTR_KEYS` so the
 * shared `getHttpInfo` / `HttpSpanLabel` render identically across surfaces.
 */
export const ROOT_SPAN_ATTR_KEYS = [
	"http.method",
	"http.request.method",
	"http.route",
	"http.target",
	"http.status_code",
	"http.response.status_code",
	"http.url",
	"url.full",
	"url.path",
	"url.template",
	// What the sender hid: a hidden path labels the span by its host alone.
	"maple.redacted.keys",
	"server.address",
	"net.peer.name",
	// Mobile screen spans (`ui.screen` / `screen.load`) carry their only useful
	// identity here — without it every screen trace renders as the bare span name.
	"screen.name",
] as const

/**
 * Build a ClickHouse `map()` literal that extracts only the requested attribute
 * keys from a Map column. Selecting the full `SpanAttributes` / `ResourceAttributes`
 * map for every row materializes large per-row JSON — projecting just the keys
 * the UI renders is a large win on wide traces.
 */
export function buildProjectedMapExpr(
	requestedKeys: readonly string[],
	mapName: "SpanAttributes" | "ResourceAttributes" | "LogAttributes",
): CH.Expr<Record<string, string>> {
	if (requestedKeys.length === 0) return CH.mapLiteral()
	const pairs: Array<[string, CH.Expr<string>]> = Arr.map(requestedKeys, (key) => {
		const valueExpr: CH.Expr<string> = CH.mapGet(CH.dynamicColumn<Record<string, string>>(mapName), key)
		return [key, valueExpr]
	})
	return CH.mapLiteral(...pairs)
}

interface TracesMatchModes {
	serviceName?: "contains" | undefined
	spanName?: "contains" | undefined
	deploymentEnv?: "contains" | undefined
	serviceNamespace?: "contains" | undefined
}

export interface TracesBaseWhereOpts {
	serviceName?: string | undefined
	spanName?: string | undefined
	/** Multi-value spelling; wins over the scalar field when non-empty. */
	serviceNames?: readonly string[] | undefined
	spanNames?: readonly string[] | undefined
	statusCode?: "Ok" | "Error" | "Unset" | undefined
	rootOnly?: boolean | undefined
	errorsOnly?: boolean | undefined
	environments?: readonly string[] | undefined
	namespaces?: readonly string[] | undefined
	commitShas?: readonly string[] | undefined
	attributeFilters?: readonly AttributeFilter[] | undefined
	resourceAttributeFilters?: readonly AttributeFilter[] | undefined
	matchModes?: TracesMatchModes | undefined
	minDurationMs?: number | undefined
	maxDurationMs?: number | undefined
	excludedServiceNames?: readonly string[] | undefined
	excludedSpanNames?: readonly string[] | undefined
	excludedEnvironments?: readonly string[] | undefined
	excludedNamespaces?: readonly string[] | undefined
	excludedCommitShas?: readonly string[] | undefined
	attributeIndexMode?: AttributeIndexMode
	/** Unset reads the attributes, which every store has. */
	environmentSource?: EnvironmentSource | undefined
}

/**
 * Collapse the scalar and array spellings of an inclusion filter into one list.
 *
 * The scalar field is the original spelling and is still what the dashboard DSL,
 * MCP tools and alert rules emit; the array is what the traces UI sends once the
 * user ticks more than one facet value. The array wins when non-empty.
 *
 * Returns `undefined` for "no filter" so callers can keep using `CH.when`.
 */
export function inclusionValues(
	scalar: string | undefined,
	list: readonly string[] | undefined,
): readonly string[] | undefined {
	if (list !== undefined && list.length > 0) return list
	if (scalar) return [scalar]
	return undefined
}

/**
 * `col = 'x'` for a single value, `col IN (...)` for several.
 *
 * Keeping equality as its own form matters beyond aesthetics: single-value is
 * the overwhelmingly common case, and `=` is what the captured `db.query.text`
 * span attribute and every query fingerprint carried before multi-select.
 */
/**
 * A time param floored to its hour, for querying hourly rollup tables. Four
 * files defined this identically; the expression has to agree with the MV's
 * `Hour` column or the join silently misses.
 */
export function utcHourFloor(name: string): CH.Expr<DateTime.Utc> {
	return CH.toStartOfHour(CH.toDateTime(utcSecondsParam(name)))
}

/**
 * A time param rounded up to its hour, the exclusive end of an hourly-rollup read: a window
 * ending on the hour stops there instead of pulling in the hour it ends at.
 */
export function utcHourCeil(name: string): CH.Expr<DateTime.Utc> {
	return CH.toStartOfHour(
		CH.compileTypedFnCall(
			"addSeconds",
			T.dateTime.schema,
			CH.toDateTime(utcSecondsParam(name)),
			CH.lit(3599),
		),
	)
}

/**
 * The row shape every facet-sidebar query returns: one distinct value, how many
 * rows carry it, and which dimension it belongs to. Declared once and aliased
 * per query, so the seven callers keep their descriptive names (they are public
 * API) without seven structurally identical declarations.
 */
export interface FacetOutput {
	readonly name: string
	readonly count: number
	readonly facetType: string
}

// A conditional aggregate over a metric family the entity never emitted returns
// `nan`, which ClickHouse serializes as JSON `null` — and one null against a
// numeric row schema fails the decode for the whole page, not just that row.
// Shared by the infra (host/pod/node/workload) and container queries.
export const avgIfOrZero = (value: CH.Expr<number>, condition: CH.Condition): CH.Expr<number> =>
	finiteOrZero(CH.avgIf(value, condition))

export const maxIfOrZero = (value: CH.Expr<number>, condition: CH.Condition): CH.Expr<number> =>
	CH.ifNotFinite(CH.maxIf(value, condition), 0)

/**
 * Facet dimensions are plain `ResourceAttributes` keys, with one exception: the
 * deployment environment has two semconv spellings, so it resolves to the
 * coalescing expression instead of a single map lookup. Shared by every infra
 * facet builder so a future renamed-key coalesce lands in one place.
 */
export const facetAttrExpr = (
	resourceAttributes: { get(key: string): CH.Expr<string> },
	attrKey: string,
): CH.Expr<string> =>
	attrKey === "deployment.environment.name"
		? deploymentEnvExpr(resourceAttributes)
		: resourceAttributes.get(attrKey)

/**
 * The sole element of a one-element list, else `undefined`.
 *
 * Every "one value narrows to a substring/equality match, more than one is set
 * membership" branch in this file asks the same question, and `length === 1`
 * answers it for the reader without answering it for the type system.
 */
export const soleValue = <A>(values: readonly A[]): A | undefined =>
	values.length === 1 ? values[0] : undefined

export function inclusionCondition(col: CH.Expr<string>, values: readonly string[]): CH.Condition {
	const only = soleValue(values)
	return only === undefined ? CH.inList(col, values) : col.eq(only)
}

/**
 * The filter form behind every "type to narrow" text box: a single value under
 * `contains` mode becomes a case-insensitive substring match, anything else
 * falls back to `inclusionCondition`.
 *
 * `contains` only applies to a single value on purpose — a substring match
 * across several needles would have to OR them, which is not what the UI's
 * multi-select means (there it is set membership, not fuzzy matching).
 */
export function matchOrIn(col: CH.Expr<string>, values: readonly string[], contains: boolean): CH.Condition {
	const only = contains ? soleValue(values) : undefined
	return only === undefined
		? inclusionCondition(col, values)
		: CH.positionCaseInsensitive(col, CH.lit(only)).gt(0)
}

/**
 * Tri-state errorsOnly filter: `true` keeps only errored spans, `false` keeps
 * only non-errored spans, `undefined` applies no filter. The `false` case
 * backs `has_error = false` clauses (e.g. the "OK" side of an errors-vs-OK
 * comparison) — collapsing it to "no filter" silently counts every span.
 */
export function errorsOnlyCondition(
	statusCode: CH.Expr<string>,
	errorsOnly: boolean | undefined,
): CH.Condition | undefined {
	if (errorsOnly === true) return statusCode.eq("Error")
	if (errorsOnly === false) return statusCode.neq("Error")
	return undefined
}

type TracesBaseWhereColumns = Pick<
	typeof Datasources.traces.columns,
	| "OrgId"
	| "Timestamp"
	| "ServiceName"
	| "SpanName"
	| "IsEntryPoint"
	| "DeploymentEnv"
	| "StatusCode"
	| "Duration"
	| "ResourceAttributes"
	| "SpanAttributes"
>

/** A raw span's deployment environment, from its own column where the warehouse has one. */
export const traceEnvironment = (
	$: ColumnAccessor<Pick<typeof Datasources.traces.columns, "DeploymentEnv" | "ResourceAttributes">>,
	source: EnvironmentSource | undefined,
): CH.Expr<string> => (source === "column" ? $.DeploymentEnv : deploymentEnvExpr($.ResourceAttributes))

/**
 * Every stored SpanName whose HTTP display form (`httpDisplaySpanName`) can equal `name`.
 * A rewritten name is `<prefix> <route>`, stored as `<prefix>` or `http.server <prefix>`,
 * so a name without a space can only match itself.
 */
export const rawSpanNameCandidates = (name: string): ReadonlyArray<string> => [
	name,
	...Arr.flatMap(Arr.range(0, Num.decrement(name.length)), (i) =>
		name[i] === " " ? [Str.slice(0, i)(name), `http.server ${Str.slice(0, i)(name)}`] : [],
	),
]

/**
 * Build the WHERE conditions shared between traces queries and alert queries:
 * OrgId, Timestamp range, serviceName, spanName, rootOnly, errorsOnly,
 * environments, commitShas, attribute filters, duration filters, and
 * optional "contains" match modes.
 *
 * Alert queries omit matchModes and duration filters — they just don't pass them.
 */
export function tracesBaseWhereConditions(
	$: ColumnAccessor<TracesBaseWhereColumns>,
	opts: TracesBaseWhereOpts,
	endBound: "inclusive" | "exclusive" = "inclusive",
): Array<CH.Condition | undefined> {
	const mm = opts.matchModes
	const services = inclusionValues(opts.serviceName, opts.serviceNames)
	const spanNames = inclusionValues(opts.spanName, opts.spanNames)
	const environment = traceEnvironment($, opts.environmentSource)
	const conditions: Array<CH.Condition | undefined> = [
		$.OrgId.eq(orgIdParam),
		$.Timestamp.gte(param.dateTime("startTime")),
		endBound === "exclusive"
			? $.Timestamp.lt(param.dateTime("endTime"))
			: $.Timestamp.lte(param.dateTime("endTime")),
		CH.when(services, (v: readonly string[]) =>
			matchOrIn($.ServiceName, v, mm?.serviceName === "contains"),
		),
		CH.when(spanNames, (v: readonly string[]) => {
			// The "Root Span" facet and trace_list_mv expose the *display* name
			// ("GET /api/users"); the raw traces table stores "http.server GET".
			// Match either spelling so a facet click actually selects rows.
			const display = httpDisplaySpanName(
				$.SpanName,
				$.SpanAttributes.get("http.route"),
				$.SpanAttributes.get("url.path"),
			)
			const needle = mm?.spanName === "contains" ? soleValue(v) : undefined
			if (needle === undefined) {
				// The `SpanName IN` conjunct is what lets idx_span_name prune: an OR with the
				// display expression alone reads SpanAttributes for every row in range.
				return Arr.some(v, Str.includes(" "))
					? inclusionCondition($.SpanName, Arr.dedupe(Arr.flatMap(v, rawSpanNameCandidates))).and(
							inclusionCondition($.SpanName, v).or(inclusionCondition(display, v)),
						)
					: inclusionCondition($.SpanName, v)
			}
			return CH.positionCaseInsensitive($.SpanName, CH.lit(needle))
				.gt(0)
				.or(CH.positionCaseInsensitive(display, CH.lit(needle)).gt(0))
		}),
		CH.when(opts.statusCode, (v: string) => $.StatusCode.eq(v)),
		// The stored form of `SpanKind IN ('Server', 'Consumer') OR ParentSpanId = ''`: one byte a
		// span, where ParentSpanId is among the widest columns on the table.
		CH.whenTrue(!!opts.rootOnly, () => $.IsEntryPoint.eq(1)),
		errorsOnlyCondition($.StatusCode, opts.errorsOnly),
	]

	if (opts.minDurationMs != null) {
		conditions.push($.Duration.gte(Num.multiply(opts.minDurationMs, 1000000)))
	}
	if (opts.maxDurationMs != null) {
		conditions.push($.Duration.lte(Num.multiply(opts.maxDurationMs, 1000000)))
	}

	if (opts.environments !== undefined && opts.environments.length > 0) {
		const soleEnvironment = soleValue(opts.environments)
		if (mm?.deploymentEnv === "contains" && soleEnvironment !== undefined) {
			conditions.push(CH.positionCaseInsensitive(environment, CH.lit(soleEnvironment)).gt(0))
		} else {
			conditions.push(CH.inList(environment, opts.environments))
		}
	}
	if (opts.namespaces !== undefined && opts.namespaces.length > 0) {
		const soleNamespace = soleValue(opts.namespaces)
		if (mm?.serviceNamespace === "contains" && soleNamespace !== undefined) {
			conditions.push(
				CH.positionCaseInsensitive(
					$.ResourceAttributes.get("service.namespace"),
					CH.lit(soleNamespace),
				).gt(0),
			)
		} else {
			conditions.push(CH.inList($.ResourceAttributes.get("service.namespace"), opts.namespaces))
		}
	}
	if (opts.commitShas !== undefined && opts.commitShas.length > 0) {
		conditions.push(CH.inList($.ResourceAttributes.get("vcs.ref.head.revision"), opts.commitShas))
	}
	if (opts.attributeFilters) {
		for (const af of opts.attributeFilters) {
			conditions.push(buildAttrFilterCondition(af, "SpanAttributes", opts.attributeIndexMode))
		}
	}
	if (opts.resourceAttributeFilters) {
		for (const rf of opts.resourceAttributeFilters) {
			conditions.push(buildAttrFilterCondition(rf, "ResourceAttributes", opts.attributeIndexMode))
		}
	}
	if (opts.excludedServiceNames !== undefined && opts.excludedServiceNames.length > 0) {
		conditions.push(CH.notInList($.ServiceName, opts.excludedServiceNames))
	}
	if (opts.excludedSpanNames !== undefined && opts.excludedSpanNames.length > 0) {
		// Display-name aware: exclude rows matching either the raw or rewritten span name.
		const display = httpDisplaySpanName(
			$.SpanName,
			$.SpanAttributes.get("http.route"),
			$.SpanAttributes.get("url.path"),
		)
		conditions.push(
			CH.not(
				CH.inList($.SpanName, opts.excludedSpanNames).or(CH.inList(display, opts.excludedSpanNames)),
			),
		)
	}
	if (opts.excludedEnvironments !== undefined && opts.excludedEnvironments.length > 0) {
		conditions.push(CH.notInList(environment, opts.excludedEnvironments))
	}
	if (opts.excludedNamespaces !== undefined && opts.excludedNamespaces.length > 0) {
		conditions.push(CH.notInList($.ResourceAttributes.get("service.namespace"), opts.excludedNamespaces))
	}
	if (opts.excludedCommitShas !== undefined && opts.excludedCommitShas.length > 0) {
		conditions.push(
			CH.notInList($.ResourceAttributes.get("vcs.ref.head.revision"), opts.excludedCommitShas),
		)
	}

	return conditions
}

// The service_overview_spans MV pre-filters traces at write time to
// `SpanKind IN ('Server','Consumer') OR ParentSpanId = ''` and pre-extracts
// `DeploymentEnv` / `CommitSha` from ResourceAttributes. It is ~20-100x cheaper
// to scan than raw `traces` for dashboard timeseries that don't break down by
// span name or attributes.
//
// Checks whether a set of filters/groupBy can be satisfied purely from the
// MV's column set. The MV lacks SpanName, SpanKind, ParentSpanId,
// SpanAttributes, and ResourceAttributes.

export function canUseServiceOverviewMv(opts: TracesBaseWhereOpts, groupBy?: readonly string[]): boolean {
	// The MV is *lossy*: it stores only entry-point spans (Server/Consumer OR
	// root). That set is equivalent to the raw table only when the query itself
	// asks for entry points via `rootOnly`. Routing a non-rootOnly query here
	// silently swaps the population — the query says "all spans" and gets
	// "entry spans", which is how one dashboard could show a breakdown by
	// service (MV-routed, entry spans) next to a breakdown by span name
	// (raw-routed, all spans) with a 20x gap between their totals.
	if (!opts.rootOnly) return false
	// The MV has no SpanName column, so neither spelling of the span-name filter
	// can be served from it.
	if (opts.spanName || (opts.spanNames !== undefined && opts.spanNames.length > 0)) return false
	if (opts.excludedSpanNames !== undefined && opts.excludedSpanNames.length > 0) return false
	if (opts.attributeFilters !== undefined && opts.attributeFilters.length > 0) return false
	if (opts.resourceAttributeFilters !== undefined && opts.resourceAttributeFilters.length > 0) return false
	if (groupBy) {
		for (const g of groupBy) {
			if (g === "span_name" || g === "http_method" || g === "attribute") return false
		}
	}
	return true
}

/**
 * The dimension filters every service-overview tier can answer: the per-span
 * projection and the minutely and hourly rollups carry the same five columns.
 */
export function serviceOverviewDimensionConditions(
	$: {
		readonly OrgId: ColumnAccessor<typeof Datasources.serviceOverviewSpans.columns>["OrgId"]
		readonly ServiceName: CH.Expr<string>
		readonly DeploymentEnv: CH.Expr<string>
		readonly ServiceNamespace: CH.Expr<string>
		readonly CommitSha: CH.Expr<string>
	},
	opts: TracesBaseWhereOpts,
): Array<CH.Condition | undefined> {
	const mm = opts.matchModes
	const services = inclusionValues(opts.serviceName, opts.serviceNames)
	const conditions: Array<CH.Condition | undefined> = [
		$.OrgId.eq(orgIdParam),
		CH.when(services, (v: readonly string[]) =>
			matchOrIn($.ServiceName, v, mm?.serviceName === "contains"),
		),
	]
	if (opts.environments !== undefined && opts.environments.length > 0) {
		const soleEnvironment = soleValue(opts.environments)
		if (mm?.deploymentEnv === "contains" && soleEnvironment !== undefined) {
			conditions.push(CH.positionCaseInsensitive($.DeploymentEnv, CH.lit(soleEnvironment)).gt(0))
		} else {
			conditions.push(CH.inList($.DeploymentEnv, opts.environments))
		}
	}
	if (opts.namespaces !== undefined && opts.namespaces.length > 0) {
		const soleNamespace = soleValue(opts.namespaces)
		if (mm?.serviceNamespace === "contains" && soleNamespace !== undefined) {
			conditions.push(CH.positionCaseInsensitive($.ServiceNamespace, CH.lit(soleNamespace)).gt(0))
		} else {
			conditions.push(CH.inList($.ServiceNamespace, opts.namespaces))
		}
	}
	if (opts.commitShas !== undefined && opts.commitShas.length > 0) {
		conditions.push(CH.inList($.CommitSha, opts.commitShas))
	}
	if (opts.excludedServiceNames !== undefined && opts.excludedServiceNames.length > 0) {
		conditions.push(CH.notInList($.ServiceName, opts.excludedServiceNames))
	}
	if (opts.excludedEnvironments !== undefined && opts.excludedEnvironments.length > 0) {
		conditions.push(CH.notInList($.DeploymentEnv, opts.excludedEnvironments))
	}
	if (opts.excludedNamespaces !== undefined && opts.excludedNamespaces.length > 0) {
		conditions.push(CH.notInList($.ServiceNamespace, opts.excludedNamespaces))
	}
	if (opts.excludedCommitShas !== undefined && opts.excludedCommitShas.length > 0) {
		conditions.push(CH.notInList($.CommitSha, opts.excludedCommitShas))
	}
	return conditions
}

/**
 * Build the WHERE conditions for queries against service_overview_spans.
 * Mirrors the subset of tracesBaseWhereConditions that the MV can serve
 * (including `statusCode` and `errorsOnly`). `rootOnly` is a no-op here: the MV
 * already pre-filters to entry-point spans, and `canUseServiceOverviewMv` only
 * routes rootOnly queries to it.
 */
export function serviceOverviewWhereConditions(
	$: ColumnAccessor<typeof Datasources.serviceOverviewSpans.columns>,
	opts: TracesBaseWhereOpts,
): Array<CH.Condition | undefined> {
	const conditions: Array<CH.Condition | undefined> = [
		...serviceOverviewDimensionConditions($, opts),
		$.Timestamp.gte(utcSecondsParam("startTime")),
		$.Timestamp.lte(utcSecondsParam("endTime")),
		CH.when(opts.statusCode, (v: string) => $.StatusCode.eq(v)),
		errorsOnlyCondition($.StatusCode, opts.errorsOnly),
	]

	if (opts.minDurationMs != null) {
		conditions.push($.Duration.gte(Num.multiply(opts.minDurationMs, 1000000)))
	}
	if (opts.maxDurationMs != null) {
		conditions.push($.Duration.lte(Num.multiply(opts.maxDurationMs, 1000000)))
	}

	return conditions
}

// `traces_aggregates_hourly` is the generalized aggregating MV. Its dimensions
// are (OrgId, Hour, ServiceName, SpanName, SpanKind, StatusCode, IsEntryPoint,
// DeploymentEnv) and it stores sample-weighted -State columns (count, duration
// sum, t-digest quantiles, error count) plus min/max. Queries that filter and
// group on a subset of those dimensions can be answered by reading hourly rows
// instead of raw spans — orders of magnitude cheaper for 7d+ ranges.

/** Whether an hourly rollup row falls inside exactly one bucket of this width. */
export const isWholeHours = (bucketSeconds: number): boolean =>
	bucketSeconds >= 3600 && Num.remainder(bucketSeconds, 3600) === 0

/**
 * Returns true iff a query (filters + groupBy + bucketSeconds) can be served
 * from `traces_aggregates_hourly` instead of raw `traces`.
 *
 * Constraints:
 *   - bucket is a whole number of hours (an hourly row cannot be split across two buckets)
 *   - No span/resource attribute filters (MV doesn't carry the maps)
 *   - groupBy keys must map to MV dimensions (no http_method, no attribute-based)
 */
export function canUseTracesAggregatesMv(
	opts: TracesBaseWhereOpts,
	groupBy: readonly string[] | undefined,
	bucketSeconds: number | undefined,
): boolean {
	if (bucketSeconds == null || !isWholeHours(bucketSeconds)) return false
	if (opts.attributeFilters !== undefined && opts.attributeFilters.length > 0) return false
	if (opts.resourceAttributeFilters !== undefined && opts.resourceAttributeFilters.length > 0) return false
	if (opts.commitShas !== undefined && opts.commitShas.length > 0) return false // MV doesn't carry CommitSha
	if (opts.excludedCommitShas !== undefined && opts.excludedCommitShas.length > 0) return false // ...so it cannot exclude on one either
	if (
		(opts.namespaces !== undefined && opts.namespaces.length > 0) ||
		(opts.excludedNamespaces !== undefined && opts.excludedNamespaces.length > 0)
	)
		return false // MV doesn't carry ServiceNamespace
	if (opts.minDurationMs != null || opts.maxDurationMs != null) return false
	if (groupBy) {
		for (const g of groupBy) {
			if (g === "http_method" || g === "attribute") return false
		}
	}
	return true
}

/**
 * Build WHERE conditions for queries against traces_aggregates_hourly.
 * Mirrors the MV's dimension columns (including `statusCode` and `errorsOnly`).
 *
 * `hourBounds` is the `Hour` window as raw SQL expressions. Callers union this MV
 * with raw partial-hour edges and pass the whole-hour interior
 * (`[firstFullHour, endHour)`) so the two halves tile the requested window exactly
 * instead of overlapping or leaving a gap.
 */
export function tracesAggregatesWhereConditions(
	$: ColumnAccessor<typeof Datasources.tracesAggregatesHourly.columns>,
	opts: TracesBaseWhereOpts,
	hourBounds: { readonly gte: string; readonly lt: string },
): Array<CH.Condition | undefined> {
	const mm = opts.matchModes
	const services = inclusionValues(opts.serviceName, opts.serviceNames)
	const spanNames = inclusionValues(opts.spanName, opts.spanNames)
	const conditions: Array<CH.Condition | undefined> = [
		$.OrgId.eq(orgIdParam),
		$.Hour.gte(CH.rawExpr(hourBounds.gte, T.dateTime)),
		$.Hour.lt(CH.rawExpr(hourBounds.lt, T.dateTime)),
		CH.when(services, (v: readonly string[]) =>
			matchOrIn($.ServiceName, v, mm?.serviceName === "contains"),
		),
		CH.when(spanNames, (v: readonly string[]) => matchOrIn($.SpanName, v, mm?.spanName === "contains")),
		CH.when(opts.statusCode, (v: string) => $.StatusCode.eq(v)),
		CH.whenTrue(!!opts.rootOnly, () => $.IsEntryPoint.eq(1)),
		errorsOnlyCondition($.StatusCode, opts.errorsOnly),
	]

	if (opts.environments !== undefined && opts.environments.length > 0) {
		const soleEnvironment = soleValue(opts.environments)
		if (mm?.deploymentEnv === "contains" && soleEnvironment !== undefined) {
			conditions.push(CH.positionCaseInsensitive($.DeploymentEnv, CH.lit(soleEnvironment)).gt(0))
		} else {
			conditions.push(CH.inList($.DeploymentEnv, opts.environments))
		}
	}
	if (opts.excludedServiceNames !== undefined && opts.excludedServiceNames.length > 0) {
		conditions.push(CH.notInList($.ServiceName, opts.excludedServiceNames))
	}
	if (opts.excludedSpanNames !== undefined && opts.excludedSpanNames.length > 0) {
		conditions.push(CH.notInList($.SpanName, opts.excludedSpanNames))
	}
	if (opts.excludedEnvironments !== undefined && opts.excludedEnvironments.length > 0) {
		conditions.push(CH.notInList($.DeploymentEnv, opts.excludedEnvironments))
	}

	// Note: minDurationMs/maxDurationMs filtering is intentionally *not* supported
	// here. The MV stores aggregate state, not individual durations — filtering
	// before merge would change which spans contribute to the t-digest, requiring
	// a different MV partitioning scheme. Queries with duration filters route to
	// raw traces.
	return conditions
}

const VALUE_TABLES = {
	sum: Datasources.metricsSum,
	gauge: Datasources.metricsGauge,
} as const

const HISTOGRAM_TABLES = {
	histogram: Datasources.metricsHistogram,
	exponential_histogram: Datasources.metricsExponentialHistogram,
} as const

export function resolveMetricTable(metricType: MetricType) {
	const isHistogram = metricType === "histogram" || metricType === "exponential_histogram"
	const tbl = isHistogram ? HISTOGRAM_TABLES[metricType] : VALUE_TABLES[metricType]
	return { tbl, isHistogram }
}

/** The standard aggregates of a value table (sum or gauge) over `$.Value`. */
export function metricsSelectExprs($: ColumnAccessor<typeof Datasources.metricsSum.columns>) {
	return {
		avgValue: finiteOrZero(CH.avg($.Value)),
		minValue: CH.min_($.Value),
		maxValue: CH.max_($.Value),
		sumValue: CH.sum($.Value),
		dataPointCount: CH.count(),
	}
}
