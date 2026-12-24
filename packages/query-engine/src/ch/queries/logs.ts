// Typed Logs Queries
//
// DSL-based query definitions for logs timeseries and breakdown.

import { Number as Num, DateTime, Option, Array as Arr, Record as Rec, String as Str } from "effect"
import { finiteOrZero } from "./format"
import { compileFnCall, subqueryExpr } from "@maple-dev/effect-orm/clickhouse"
import * as CH from "@maple-dev/effect-orm/expr"
import { param } from "@maple-dev/effect-orm/clickhouse"
import { from, fromUnion, type CHQuery, type ColumnAccessor } from "@maple-dev/effect-orm/clickhouse"
import type { ColumnDefs } from "@maple-dev/effect-orm/clickhouse"
import * as T from "@maple-dev/effect-orm/clickhouse"
import { unionAll, type CHUnionQuery } from "@maple-dev/effect-orm/clickhouse"
import * as Datasources from "@maple/domain/tinybird/datasources"
import { likeContains } from "../like"
import { asDateTime64, exactDateTime64, orgIdParam, utcSecondsParam } from "../tables"
import { parseUtc } from "../../datetime"
import { newestRowsFloor } from "./newest-first"
import { finalizeTimeseries } from "./series-cap"
import type { AttributeFilter, AttributeFilterLeaf } from "@maple/domain/query-engine"
import { severitySpellings } from "@maple/domain/log-severity"
import { deploymentEnvExpr } from "@maple/domain/tinybird/semconv-renames"
import { buildAttrFilterCondition, valueCondition } from "../../traces-shared"
import type {
	AttributeIndexMode,
	EnvironmentSource,
	LogBodySearchMode,
	LogEventNameSource,
} from "../../capabilities"
import { edgeCondition, utcInteriorConditions } from "./rollup-splice"
import {
	inclusionCondition,
	inclusionValues,
	soleValue,
	timeseriesBucket,
	wholeRangeEnd,
} from "./query-helpers"

interface LogsQueryOpts {
	serviceName?: string | undefined
	severity?: string | undefined
	/**
	 * Multi-value spellings, compiled to `IN (...)`. The scalar fields are the original spelling and
	 * are still what the dashboard DSL, MCP tools and alert rules emit; the array wins when non-empty.
	 */
	serviceNames?: readonly string[] | undefined
	severities?: readonly string[] | undefined
	excludedServiceNames?: readonly string[] | undefined
	excludedSeverities?: readonly string[] | undefined
	excludedEnvironments?: readonly string[] | undefined
	excludedNamespaces?: readonly string[] | undefined
	minSeverity?: number | undefined
	traceId?: string | undefined
	spanId?: string | undefined
	search?: string | undefined
	/** Exact event names, compiled to `IN (...)` on the source `eventNameSource` names. */
	eventNames?: readonly string[] | undefined
	environments?: readonly string[] | undefined
	namespaces?: readonly string[] | undefined
	attributeFilters?: readonly AttributeFilter[] | undefined
	resourceAttributeFilters?: readonly AttributeFilter[] | undefined
	matchModes?:
		| {
				deploymentEnv?: "contains" | undefined
				serviceNamespace?: "contains" | undefined
		  }
		| undefined
	attributeIndexMode?: AttributeIndexMode
	bodySearchMode?: LogBodySearchMode
	/**
	 * `column` reads `logs.EventName` (migration 0085). The default reads the `event.name`
	 * attribute the column is computed from, which every warehouse can answer.
	 */
	eventNameSource?: LogEventNameSource
	/** Unset reads the attributes, which every store has. */
	environmentSource?: EnvironmentSource | undefined
}

const hasEventNames = (opts: LogsQueryOpts): boolean =>
	opts.eventNames !== undefined && opts.eventNames.length > 0

/** The event name filter. Both sources hold the same value, so the choice never changes the rows. */
const eventNameConditions = (opts: LogsQueryOpts): CH.Condition[] => {
	if (opts.eventNames === undefined || opts.eventNames.length === 0) return []
	const name =
		opts.eventNameSource === "column"
			? CH.dynamicColumn("EventName")
			: CH.mapGet(CH.dynamicColumn<Record<string, string>>("LogAttributes"), "event.name")
	return [CH.inList(name, opts.eventNames)]
}

/** The OpenTelemetry attribute spelling of the instrumentation scope, which `logs` keeps as columns. */
const LOG_SCOPE_COLUMNS = {
	"otel.scope.name": "ScopeName",
	"otel.scope.version": "ScopeVersion",
} satisfies Record<string, string>

const scopeColumnOf = (key: string): Option.Option<CH.Expr<string>> =>
	Option.map(Rec.get<string, string>(LOG_SCOPE_COLUMNS, key), (name) => CH.dynamicColumn(name))

/** One predicate on a scope column: the map builder's modes, with no map index to prefilter on. */
const scopeColumnCondition = (column: CH.Expr<string>, af: AttributeFilterLeaf): CH.Condition => {
	// A column holds one value, so membership is equality, as it is for a span field.
	const scalar: AttributeFilterLeaf = af.mode === "has" ? { ...af, mode: "equals" } : af
	const positive = scalar.mode === "exists" ? column.neq("") : valueCondition(column, scalar)
	return af.negated ? CH.not(positive) : positive
}

const logAttributeLeafCondition = (af: AttributeFilterLeaf, indexMode: AttributeIndexMode | undefined) =>
	Option.match(scopeColumnOf(af.key), {
		onNone: () => buildAttrFilterCondition(af, "LogAttributes", indexMode),
		onSome: (column) => scopeColumnCondition(column, af),
	})

/** A log attribute filter. `otel.scope.*` keys read the scope columns, inside an OR group too. */
const logAttributeCondition = (filter: AttributeFilter, indexMode: AttributeIndexMode | undefined) => {
	const { or, ...first } = filter
	const members = [first, ...(or ?? [])]
	if (!Arr.some(members, (member) => Option.isSome(scopeColumnOf(member.key))))
		return buildAttrFilterCondition(filter, "LogAttributes", indexMode)
	if (members.length === 1) return logAttributeLeafCondition(first, indexMode)
	// One flat OR without index prefilters, as the map builder emits for a group.
	return CH.or(...Arr.map(members, (member) => logAttributeLeafCondition(member, "none")))
}

function logAttributeConditions(opts: LogsQueryOpts): CH.Condition[] {
	return [
		...eventNameConditions(opts),
		...Arr.map(opts.attributeFilters ?? [], (filter) =>
			logAttributeCondition(filter, opts.attributeIndexMode),
		),
		...Arr.map(opts.resourceAttributeFilters ?? [], (filter) =>
			buildAttrFilterCondition(filter, "ResourceAttributes", opts.attributeIndexMode),
		),
	]
}

/**
 * Adds an index-readable necessary condition ahead of the exact historical
 * `ILIKE` predicate. The confirmation predicate preserves substring semantics.
 * Only interior words are indexed: the first and last word of a search can be
 * part of a longer word in the body (`connection timeout` inside
 * `Reconnection timeouts`), so a whole-token check on them drops real matches.
 */
function logBodySearchCondition(body: CH.Expr<string>, opts: LogsQueryOpts): CH.Condition | undefined {
	const search = opts.search
	if (!search) return undefined

	const exact = body.ilike(likeContains(search))
	if ((opts.bodySearchMode ?? "scan") === "scan") return exact

	const tokens = interiorSearchTokens(search)
	if (tokens.length === 0) return exact

	const normalizedBody = CH.lower_(body)
	if (opts.bodySearchMode === "text") {
		// Keep headroom below ClickHouse's 64-token limit (HyperDX uses 50).
		const batches: CH.Condition[] = []
		for (let offset = 0; offset < tokens.length; offset = Num.sum(offset, 50)) {
			batches.push(
				CH.hasAllTokens(normalizedBody, Arr.join(tokens.slice(offset, Num.sum(offset, 50)), " ")),
			)
		}
		return CH.and(...batches, exact)
	}

	// One flat AND: a chained `.and()` per word passes ClickHouse's max_parser_depth on a pasted stack trace.
	return CH.and(...Arr.map(tokens, (token) => CH.hasToken(normalizedBody, token)), exact)
}

/**
 * Words bounded by a literal separator on both sides, split like ClickHouse
 * HasTokenImpl (ASCII punctuation/whitespace). `%`, `_` and `\` are LIKE
 * metacharacters in the unescaped `ILIKE`, not literal boundaries, so a word
 * touching one is skipped. Words must be ASCII alphanumeric before lowercasing:
 * ClickHouse `lower()` folds ASCII only, while JS maps e.g. the Kelvin sign to `k`.
 */
const interiorSearchTokens = (search: string): ReadonlyArray<string> =>
	Arr.map(
		Arr.filter(Str.split(/[\t\n\r !"#$&'()*+,\-./:;<=>?@[\]^`{|}~]+/)(search).slice(1, -1), (token) =>
			/^[A-Za-z0-9]+$/.test(token),
		),
		(token) => Str.toLowerCase(token),
	)

/** Stable identity for log records that do not carry a native OTel record ID. */
const logRecordIdentity = ($: ColumnAccessor<typeof Datasources.logs.columns>): CH.Expr<string> => {
	const record = compileFnCall<readonly unknown[]>(
		"tuple",
		$.Timestamp,
		$.TraceId,
		$.SpanId,
		$.TraceFlags,
		$.SeverityText,
		$.SeverityNumber,
		$.ServiceName,
		$.Body,
		$.ResourceSchemaUrl,
		$.ResourceAttributes,
		$.ScopeSchemaUrl,
		$.ScopeName,
		$.ScopeVersion,
		$.ScopeAttributes,
		$.LogAttributes,
	)
	return CH.hex(compileFnCall<unknown>("MD5", CH.toJSONString(record)))
}

/** A record's deployment environment, from its own column where the warehouse has one. */
const logEnvironment = (
	$: ColumnAccessor<typeof Datasources.logs.columns>,
	opts: Pick<LogsQueryOpts, "environmentSource">,
): CH.Expr<string> =>
	opts.environmentSource === "column" ? $.DeploymentEnv : deploymentEnvExpr($.ResourceAttributes)

function environmentCondition(
	$: ColumnAccessor<typeof Datasources.logs.columns>,
	opts: LogsQueryOpts,
): CH.Condition | undefined {
	if (opts.environments === undefined || opts.environments.length === 0) return undefined
	const envAttr = logEnvironment($, opts)
	const needle = opts.matchModes?.deploymentEnv === "contains" ? soleValue(opts.environments) : undefined
	if (needle !== undefined) return CH.positionCaseInsensitive(envAttr, CH.lit(needle)).gt(0)
	return CH.inList(envAttr, opts.environments)
}

function namespaceCondition(
	$: ColumnAccessor<typeof Datasources.logs.columns>,
	opts: LogsQueryOpts,
): CH.Condition | undefined {
	if (opts.namespaces === undefined || opts.namespaces.length === 0) return undefined
	const nsAttr = $.ResourceAttributes.get("service.namespace")
	const needle = opts.matchModes?.serviceNamespace === "contains" ? soleValue(opts.namespaces) : undefined
	if (needle !== undefined) return CH.positionCaseInsensitive(nsAttr, CH.lit(needle)).gt(0)
	return CH.inList(nsAttr, opts.namespaces)
}

/**
 * Service and severity, in both polarities, against whichever table carries them as plain columns —
 * `logs` and `logs_aggregates_hourly` spell both identically, so one helper serves both paths.
 */
function serviceSeverityConditions(
	$: { ServiceName: CH.Expr<string>; SeverityText: CH.Expr<string> },
	opts: LogsQueryOpts,
): Array<CH.Condition | undefined> {
	const services = inclusionValues(opts.serviceName, opts.serviceNames)
	// The scalar is a level ("ERROR") and matches every spelling; the array holds exact facet
	// values the caller read back from the data, so it stays exact.
	const severities =
		opts.severities !== undefined && opts.severities.length > 0
			? opts.severities
			: opts.severity
				? severitySpellings(opts.severity)
				: undefined
	return [
		services ? inclusionCondition($.ServiceName, services) : undefined,
		severities ? inclusionCondition($.SeverityText, severities) : undefined,
		opts.excludedServiceNames !== undefined && opts.excludedServiceNames.length > 0
			? CH.notInList($.ServiceName, opts.excludedServiceNames)
			: undefined,
		opts.excludedSeverities !== undefined && opts.excludedSeverities.length > 0
			? CH.notInList($.SeverityText, opts.excludedSeverities)
			: undefined,
	]
}

/**
 * Environment and namespace, in both polarities, against the raw `logs` table's resource map.
 *
 * Kept separate from `serviceSeverityConditions` rather than folded into one facet helper because
 * the two sit at different points in every WHERE list, and merging them would reorder the emitted
 * clauses — which changes `db.query.fingerprint` and invalidates caches for no semantic gain.
 */
function rawEnvNamespaceConditions(
	$: ColumnAccessor<typeof Datasources.logs.columns>,
	opts: LogsQueryOpts,
): Array<CH.Condition | undefined> {
	return [
		environmentCondition($, opts),
		namespaceCondition($, opts),
		opts.excludedEnvironments !== undefined && opts.excludedEnvironments.length > 0
			? CH.notInList(logEnvironment($, opts), opts.excludedEnvironments)
			: undefined,
		opts.excludedNamespaces !== undefined && opts.excludedNamespaces.length > 0
			? CH.notInList($.ResourceAttributes.get("service.namespace"), opts.excludedNamespaces)
			: undefined,
	]
}

/**
 * The same set against `logs_aggregates_hourly`, which carries DeploymentEnv and ServiceNamespace as
 * top-level columns. Every dimension exists there, so an exclusion costs the MV fast path nothing —
 * unlike a `contains` match, which is why `canUseLogsAggregatesHourly` bails on that and not on this.
 */
function mvFacetConditions(
	$: ColumnAccessor<typeof Datasources.logsAggregatesHourly.columns>,
	opts: LogsQueryOpts,
): Array<CH.Condition | undefined> {
	return [
		...serviceSeverityConditions($, opts),
		mvEnvironmentCondition($, opts),
		mvNamespaceCondition($, opts),
		opts.excludedEnvironments !== undefined && opts.excludedEnvironments.length > 0
			? CH.notInList($.DeploymentEnv, opts.excludedEnvironments)
			: undefined,
		opts.excludedNamespaces !== undefined && opts.excludedNamespaces.length > 0
			? CH.notInList($.ServiceNamespace, opts.excludedNamespaces)
			: undefined,
	]
}

function rawLogsTimeRange(
	$: ColumnAccessor<typeof Datasources.logs.columns>,
): Array<CH.Condition | undefined> {
	return [
		// TimestampTime is the partition/index key; this filter unlocks
		// partition pruning. Timestamp filter retained for sub-second accuracy.
		$.TimestampTime.gte(utcSecondsParam("startTime")),
		$.TimestampTime.lte(utcSecondsParam("endTime")),
		$.Timestamp.gte(param.dateTime("startTime")),
		$.Timestamp.lte(param.dateTime("endTime")),
	]
}

function rawLogEdgeCondition(): CH.Condition {
	return edgeCondition("TimestampTime")
}

function canUseLogsAggregateInterior(opts: LogsQueryOpts): boolean {
	if (opts.traceId) return false
	if (opts.spanId) return false
	if (opts.search) return false
	if (opts.minSeverity !== undefined) return false
	// The hourly rollup carries no event name.
	if (hasEventNames(opts)) return false
	if (opts.attributeFilters !== undefined && opts.attributeFilters.length > 0) return false
	if (opts.resourceAttributeFilters !== undefined && opts.resourceAttributeFilters.length > 0) return false
	if (opts.matchModes?.deploymentEnv === "contains") return false
	if (opts.matchModes?.serviceNamespace === "contains") return false
	return true
}

/** The map keys behind the "attribute" and "resource_attribute" group dimensions. */
interface LogsAttributeGroupKeys {
	/** LogAttributes key for groupBy "attribute". */
	groupByAttributeKey?: string | undefined
	/** ResourceAttributes key for groupBy "resource_attribute". */
	groupByResourceAttributeKey?: string | undefined
}

export interface LogsTimeseriesOpts extends LogsQueryOpts, LogsAttributeGroupKeys {
	groupBy?: readonly string[] | undefined
	/**
	 * Bucket size in seconds, supplied here so the query builder can route to
	 * `logs_aggregates_hourly` when the bucket is hour-aligned. Optional: when
	 * absent (or sub-hour), the raw `logs` table is used.
	 */
	bucketSeconds?: number
	/**
	 * Opt-in top-N series cap for group-by charts. When set, only the N groups
	 * with the largest total count (across all buckets) are fetched.
	 */
	seriesLimit?: number | undefined
	/** One bucket per group over the whole range; see `timeseriesBucket`. Alert evaluation sets it. */
	wholeRange?: boolean | undefined
	/** Sliding alert windows with complete UTC hours between the two raw edges. */
	hourlyInterior?: boolean | undefined
}

export interface LogsTimeseriesOutput {
	readonly bucket: DateTime.Utc
	readonly groupName: string
	readonly count: number
}

// Synthetic column defs matching LogsTimeseriesOutput, used to wrap the inner
// query in a CTE when the top-N series cap is applied.
const LOGS_TS_COLUMNS: ColumnDefs = {
	bucket: T.dateTime,
	groupName: T.string,
	count: T.float64,
}

/**
 * Predicate for routing to the pre-aggregated hourly MV.
 *
 * The MV stores per-hour buckets keyed by (OrgId, Hour, ServiceName,
 * SeverityText, DeploymentEnv). It cannot answer queries that need raw row
 * lookups (traceId, full-text search on Body) or sub-hour granularity, but for
 * the dashboard log-volume chart at 1h+ ranges it cuts scan volume by orders
 * of magnitude.
 */
export function canUseLogsAggregatesHourly(
	opts: LogsTimeseriesOpts,
	bucketSeconds: number | undefined,
): boolean {
	if (bucketSeconds === undefined || bucketSeconds < 3600 || Num.remainder(bucketSeconds, 3600) !== 0) {
		return false
	}
	// The MV path drops partial hours, which a sliding alert window almost always has.
	if (opts.wholeRange) return false
	return canRollUpLogsSeries(opts)
}

export function canRollUpLogsSeries(opts: LogsTimeseriesOpts): boolean {
	if (opts.groupBy?.includes("attribute") || opts.groupBy?.includes("resource_attribute")) return false
	return canUseLogsAggregateInterior(opts)
}

function mvEnvironmentCondition(
	$: ColumnAccessor<typeof Datasources.logsAggregatesHourly.columns>,
	opts: LogsQueryOpts,
): CH.Condition | undefined {
	if (opts.environments === undefined || opts.environments.length === 0) return undefined
	return CH.inList($.DeploymentEnv, opts.environments)
}

function mvNamespaceCondition(
	$: ColumnAccessor<typeof Datasources.logsAggregatesHourly.columns>,
	opts: LogsQueryOpts,
): CH.Condition | undefined {
	if (opts.namespaces === undefined || opts.namespaces.length === 0) return undefined
	return CH.inList($.ServiceNamespace, opts.namespaces)
}

export function logsTimeseriesQuery(opts: LogsTimeseriesOpts): CHQuery<ColumnDefs, LogsTimeseriesOutput> {
	const groupByService = opts.groupBy?.includes("service")
	const groupBySeverity = opts.groupBy?.includes("severity")

	if (canUseLogsAggregatesHourly(opts, opts.bucketSeconds)) {
		// MV path: read pre-aggregated hourly buckets. The upper bound is
		// `Hour < toStartOfHour(endTime)` so a partial trailing hour (whose full
		// hour-bucket on the MV would otherwise overcount vs. raw's
		// `Timestamp <= endTime`) is excluded. The leading partial hour is
		// already trimmed downstream by `firstFullBucketIso` /
		// `trimSparseLeadingBuckets`, keeping behavior symmetric across edges.
		const mv = from(Datasources.logsAggregatesHourly)
			.select(($) => ({
				// The raw path still returns string buckets and owns the output type.
				bucket: CH.toStartOfInterval($.Hour, param.int("bucketSeconds")),
				groupName: buildLogsGroupNameExpr($, groupByService, groupBySeverity),
				count: CH.sum($.Count),
			}))
			.where(($) => [
				$.OrgId.eq(orgIdParam),
				$.Hour.gte(utcSecondsParam("startTime")),
				// `param.dateTime("endTime")` substitutes as a quoted string literal;
				// `toStartOfHour` only accepts Date/DateTime, so wrap with `toDateTime`.
				$.Hour.lt(CH.toStartOfHour(CH.toDateTime(utcSecondsParam("endTime")))),
				...mvFacetConditions($, opts),
			])
			.groupBy("bucket", "groupName")
			.orderBy(["bucket", "asc"], ["groupName", "asc"])
		return finalizeTimeseries(mv, LOGS_TS_COLUMNS, "count", opts)
	}

	// Only additive counts are merged. Late inserts update the hourly view,
	// and each tick still reads both partial hours from the raw table.
	const splice = opts.wholeRange && opts.hourlyInterior && canRollUpLogsSeries(opts)
	const raw = from(Datasources.logs)
		.select(($) => ({
			bucket: timeseriesBucket($.Timestamp, opts.wholeRange),
			groupName: buildLogsGroupNameExpr(
				$,
				groupByService,
				groupBySeverity,
				logsAttributeGroupParts($, opts),
			),
			count: CH.count(),
		}))
		.where(($) => [
			$.OrgId.eq(orgIdParam),
			// TimestampTime is the partition/index key; this filter unlocks
			// partition pruning. Timestamp filter retained for sub-second accuracy.
			$.TimestampTime.gte(utcSecondsParam("startTime")),
			$.TimestampTime.lte(utcSecondsParam("endTime")),
			$.Timestamp.gte(param.dateTime("startTime")),
			$.Timestamp.lte(param.dateTime("endTime")),
			wholeRangeEnd($.Timestamp, opts.wholeRange),
			splice ? rawLogEdgeCondition() : undefined,
			...serviceSeverityConditions($, opts),
			Option.getOrUndefined(
				Option.map(Option.fromUndefinedOr(opts.minSeverity), (minSeverity) =>
					$.SeverityNumber.gte(minSeverity),
				),
			),
			CH.when(opts.traceId, (v: string) => $.TraceId.eq(v)),
			CH.when(opts.spanId, (v: string) => $.SpanId.eq(v)),
			logBodySearchCondition($.Body, opts),
			...rawEnvNamespaceConditions($, opts),
			...logAttributeConditions(opts),
		])
		.groupBy("bucket", "groupName")
		.orderBy(["bucket", "asc"], ["groupName", "asc"])
	if (!splice) return finalizeTimeseries(raw, LOGS_TS_COLUMNS, "count", opts)

	const interior = from(Datasources.logsAggregatesHourly)
		.select(($) => ({
			bucket: timeseriesBucket($.Hour, true),
			groupName: buildLogsGroupNameExpr($, groupByService, groupBySeverity),
			count: CH.sum($.Count),
		}))
		.where(($) => [
			$.OrgId.eq(orgIdParam),
			...utcInteriorConditions($.Hour),
			...mvFacetConditions($, opts),
		])
		.groupBy("bucket", "groupName")
	const combined = fromUnion(unionAll(raw.orderBy(), interior), "hours")
		.select(($) => ({ bucket: $.bucket, groupName: $.groupName, count: CH.sum($.count) }))
		.groupBy("bucket", "groupName")
		.orderBy(["bucket", "asc"], ["groupName", "asc"])
	return finalizeTimeseries(combined, LOGS_TS_COLUMNS, "count", opts)
}

function buildLogsGroupNameExpr(
	$: { ServiceName: CH.Expr<string>; SeverityText: CH.Expr<string> },
	groupByService?: boolean,
	groupBySeverity?: boolean,
	attributeParts: ReadonlyArray<CH.Expr<string>> = [],
): CH.Expr<string> {
	const parts: CH.Expr<string>[] = []
	if (groupByService) parts.push(CH.toString_($.ServiceName))
	if (groupBySeverity) parts.push(CH.toString_($.SeverityText))
	parts.push(...attributeParts)
	if (parts.length === 0) return CH.lit("all")

	const onlyPart = soleValue(parts)
	if (onlyPart !== undefined) return CH.coalesce(CH.nullIf(onlyPart, ""), CH.lit("all"))

	// Multi-part: filter empty strings before joining with separator
	const filtered = CH.arrayFilter("x -> x != ''", CH.arrayOf(...parts))
	return CH.coalesce(CH.nullIf(CH.arrayStringConcat(filtered, " \u00b7 "), ""), CH.lit("all"))
}

/** The raw-map group parts of a timeseries. A row without the key joins the other parts, or 'all'. */
function logsAttributeGroupParts(
	$: ColumnAccessor<typeof Datasources.logs.columns>,
	opts: LogsTimeseriesOpts,
): CH.Expr<string>[] {
	const parts: CH.Expr<string>[] = []
	if (opts.groupBy?.includes("attribute") && opts.groupByAttributeKey)
		parts.push(CH.toString_($.LogAttributes.get(opts.groupByAttributeKey)))
	if (opts.groupBy?.includes("resource_attribute") && opts.groupByResourceAttributeKey)
		parts.push(CH.toString_($.ResourceAttributes.get(opts.groupByResourceAttributeKey)))
	return parts
}

export interface LogsBreakdownOpts extends LogsQueryOpts, LogsAttributeGroupKeys {
	groupBy: "service" | "severity" | "attribute" | "resource_attribute"
	/** Maximum groups to return. Pass `null` when complete membership is required. */
	limit?: number | null | undefined
	/** Force an exact raw-log scan when aggregate retention is not semantically equivalent. */
	source?: "auto" | "raw"
}

export interface LogsBreakdownOutput {
	readonly name: string
	readonly count: number
}

function logsBreakdownName(
	$: { ServiceName: CH.Expr<string>; SeverityText: CH.Expr<string> },
	groupBy: LogsBreakdownOpts["groupBy"],
): CH.Expr<string> {
	return groupBy === "severity" ? $.SeverityText : $.ServiceName
}

// Attribute groups read the raw maps; a row without the key lands in the '' group,
// as in traces attribute breakdowns. The service fallback only covers a missing key.
function rawLogsBreakdownName($: ColumnAccessor<typeof Datasources.logs.columns>, opts: LogsBreakdownOpts) {
	if (opts.groupBy === "attribute" && opts.groupByAttributeKey)
		return $.LogAttributes.get(opts.groupByAttributeKey)
	if (opts.groupBy === "resource_attribute" && opts.groupByResourceAttributeKey)
		return $.ResourceAttributes.get(opts.groupByResourceAttributeKey)
	return logsBreakdownName($, opts.groupBy)
}

/** The hourly rollup carries no attribute maps, so attribute groupings always scan raw logs. */
function logsBreakdownReadsRaw(opts: LogsBreakdownOpts): boolean {
	return (
		opts.source === "raw" ||
		opts.groupBy === "attribute" ||
		opts.groupBy === "resource_attribute" ||
		!canUseLogsAggregateInterior(opts)
	)
}

export function logsBreakdownQuery(opts: LogsBreakdownOpts): CHQuery<ColumnDefs, LogsBreakdownOutput> {
	if (logsBreakdownReadsRaw(opts)) {
		const raw = from(Datasources.logs)
			.select(($) => ({
				name: rawLogsBreakdownName($, opts),
				count: CH.count(),
			}))
			.where(($) => [
				$.OrgId.eq(orgIdParam),
				...rawLogsTimeRange($),
				...serviceSeverityConditions($, opts),
				Option.getOrUndefined(
					Option.map(Option.fromUndefinedOr(opts.minSeverity), (minSeverity) =>
						$.SeverityNumber.gte(minSeverity),
					),
				),
				CH.when(opts.traceId, (v: string) => $.TraceId.eq(v)),
				CH.when(opts.spanId, (v: string) => $.SpanId.eq(v)),
				logBodySearchCondition($.Body, opts),
				...rawEnvNamespaceConditions($, opts),
				...logAttributeConditions(opts),
			])
			.groupBy("name")
			.orderBy(["count", "desc"])
		const result = opts.limit === null ? raw.format("JSON") : raw.limit(opts.limit ?? 10).format("JSON")
		return result
	}

	const rawEdges = from(Datasources.logs)
		.select(($) => ({
			name: logsBreakdownName($, opts.groupBy),
			count: CH.count(),
		}))
		.where(($) => [
			$.OrgId.eq(orgIdParam),
			...rawLogsTimeRange($),
			rawLogEdgeCondition(),
			...serviceSeverityConditions($, opts),
			Option.getOrUndefined(
				Option.map(Option.fromUndefinedOr(opts.minSeverity), (minSeverity) =>
					$.SeverityNumber.gte(minSeverity),
				),
			),
			CH.when(opts.traceId, (v: string) => $.TraceId.eq(v)),
			CH.when(opts.spanId, (v: string) => $.SpanId.eq(v)),
			logBodySearchCondition($.Body, opts),
			...rawEnvNamespaceConditions($, opts),
			...logAttributeConditions(opts),
		])
		.groupBy("name")

	const mvInterior = from(Datasources.logsAggregatesHourly)
		.select(($) => ({
			name: logsBreakdownName($, opts.groupBy),
			count: CH.sum($.Count),
		}))
		.where(($) => [
			$.OrgId.eq(orgIdParam),
			...utcInteriorConditions($.Hour),
			...mvFacetConditions($, opts),
		])
		.groupBy("name")

	const combined = fromUnion(unionAll(rawEdges, mvInterior), "breakdown")
		.select(($) => ({
			name: $.name,
			count: CH.sum($.count),
		}))
		.groupBy("name")
		.orderBy(["count", "desc"])
	const result =
		opts.limit === null ? combined.format("JSON") : combined.limit(opts.limit ?? 10).format("JSON")
	return result
}

export interface LogsCountOutput {
	readonly total: number
}

export function logsCountQuery(opts: LogsQueryOpts): CHQuery<ColumnDefs, LogsCountOutput> {
	if (!canUseLogsAggregateInterior(opts)) {
		const raw = from(Datasources.logs)
			.select(() => ({
				total: CH.count(),
			}))
			.where(($) => [
				$.OrgId.eq(orgIdParam),
				...rawLogsTimeRange($),
				...serviceSeverityConditions($, opts),
				Option.getOrUndefined(
					Option.map(Option.fromUndefinedOr(opts.minSeverity), (minSeverity) =>
						$.SeverityNumber.gte(minSeverity),
					),
				),
				CH.when(opts.traceId, (v: string) => $.TraceId.eq(v)),
				CH.when(opts.spanId, (v: string) => $.SpanId.eq(v)),
				logBodySearchCondition($.Body, opts),
				...rawEnvNamespaceConditions($, opts),
				...logAttributeConditions(opts),
			])
			.format("JSON")
		return raw
	}

	const rawEdges = from(Datasources.logs)
		.select(() => ({
			total: CH.count(),
		}))
		.where(($) => [
			$.OrgId.eq(orgIdParam),
			...rawLogsTimeRange($),
			rawLogEdgeCondition(),
			...serviceSeverityConditions($, opts),
			...rawEnvNamespaceConditions($, opts),
		])

	const mvInterior = from(Datasources.logsAggregatesHourly)
		.select(($) => ({
			total: CH.sum($.Count),
		}))
		.where(($) => [
			$.OrgId.eq(orgIdParam),
			...utcInteriorConditions($.Hour),
			...mvFacetConditions($, opts),
		])

	const combined = fromUnion(unionAll(rawEdges, mvInterior), "counts")
		.select(($) => ({
			total: CH.sum($.total),
		}))
		.format("JSON")
	return combined
}

export interface LogsListOpts extends LogsQueryOpts {
	minSeverity?: number | undefined
	/** A previous row's `exactTimestamp`: only rows past it in `order` (older for desc, newer for asc). */
	cursor?: string | undefined
	limit?: number | undefined
	offset?: number
	/** `asc` reads oldest-first from `startTime` (a log's surrounding context). Cursors follow it. */
	order?: "asc" | "desc" | undefined
	cursorIdentity?:
		| {
				/** The boundary row's `exactTimestamp`. */
				timestamp: string
				serviceName: string
				traceId: string
				spanId: string
				recordIdentity: string
		  }
		| undefined
}

export interface LogPatternSampleOutput {
	readonly timestamp: DateTime.Utc
	readonly severityText: string
	readonly severityNumber: number
	readonly serviceName: string
	readonly body: string
}

export interface LogsListOutput {
	readonly timestamp: DateTime.Utc
	/** `Timestamp` with its nanoseconds, the value cursors and log keys compare against. */
	readonly exactTimestamp: string
	readonly severityText: string
	readonly severityNumber: number
	readonly serviceName: string
	readonly body: string
	readonly traceId: string
	readonly spanId: string
	/** The instrumentation scope that emitted the record; empty when the SDK named none. */
	readonly scopeName: string
	readonly scopeVersion: string
	readonly recordIdentity: string
	readonly logAttributes: string
	readonly resourceAttributes: string
}

/**
 * Two-stage list query. The `logs` sort key is
 * `(OrgId, ServiceName, TimestampTime, Timestamp)` — `ServiceName` sits between
 * `OrgId` and the timestamps, so `ORDER BY Timestamp DESC` is not a sort-key
 * prefix and ClickHouse cannot read-in-order. A single-stage query therefore
 * scans the whole window and materializes the heavy `Body` / attribute-map
 * columns for every matching row *before* `LIMIT` discards all but N, which
 * OOMs on busy orgs.
 *
 * Stage 1 reads only `Timestamp` to find the cutoff (the Nth-newest matching
 * timestamp) with `minOrNull`/`maxOrNull` so an empty stage 1 evaluates to NULL
 * and short-circuits stage 2. When `cursorIdentity` is set, stage 1 uses only
 * the strict timestamp inequality (avoiding computing the expensive MD5
 * `logRecordIdentity` over every row in range) and coalesces a NULL cutoff back
 * to the boundary timestamp so stage 2 still reaches any same-timestamp ties.
 * Stage 2 gates on `Timestamp >= cutoff` (or `<=` for asc), materializing heavy
 * columns only for the small slice of rows at/after the cutoff.
 */
export function logsListQuery(
	opts: LogsListOpts & { readonly projection: "patternSample" },
): CHQuery<ColumnDefs, LogPatternSampleOutput>
export function logsListQuery(
	opts: LogsListOpts & { readonly projection?: "full" | undefined },
): CHQuery<ColumnDefs, LogsListOutput>
export function logsListQuery(
	opts: LogsListOpts & { readonly projection?: "full" | "patternSample" | undefined },
): CHQuery<ColumnDefs, LogPatternSampleOutput | LogsListOutput> {
	const limit = opts.limit ?? 50
	const offset = opts.offset ?? 0
	const order = opts.order ?? "desc"
	// Pages continue in the read direction; the tie-breakers below sort ascending either way.
	const pastCursor = ($: ColumnAccessor<typeof Datasources.logs.columns>, exactTimestamp: string) =>
		order === "asc"
			? $.Timestamp.gt(exactDateTime64(exactTimestamp))
			: $.Timestamp.lt(exactDateTime64(exactTimestamp))

	const commonWhere = (
		$: ColumnAccessor<typeof Datasources.logs.columns>,
	): Array<CH.Condition | undefined> => [
		$.OrgId.eq(orgIdParam),
		$.TimestampTime.gte(utcSecondsParam("startTime")),
		$.TimestampTime.lte(utcSecondsParam("endTime")),
		$.Timestamp.gte(param.dateTime("startTime")),
		$.Timestamp.lte(param.dateTime("endTime")),
		...serviceSeverityConditions($, opts),
		Option.getOrUndefined(
			Option.map(Option.fromUndefinedOr(opts.minSeverity), (minSeverity) =>
				$.SeverityNumber.gte(minSeverity),
			),
		),
		CH.when(opts.traceId, (v: string) => $.TraceId.eq(v)),
		CH.when(opts.spanId, (v: string) => $.SpanId.eq(v)),
		CH.when(opts.cursor, (v: string) => pastCursor($, v)),
		logBodySearchCondition($.Body, opts),
		...rawEnvNamespaceConditions($, opts),
		...logAttributeConditions(opts),
	]

	const stage1Where = (
		$: ColumnAccessor<typeof Datasources.logs.columns>,
	): Array<CH.Condition | undefined> => [
		...commonWhere($),
		opts.cursorIdentity ? pastCursor($, opts.cursorIdentity.timestamp) : undefined,
	]

	const stage2Where = (
		$: ColumnAccessor<typeof Datasources.logs.columns>,
	): Array<CH.Condition | undefined> => [
		...commonWhere($),
		opts.cursorIdentity
			? pastCursor($, opts.cursorIdentity.timestamp).or(
					$.Timestamp.eq(exactDateTime64(opts.cursorIdentity.timestamp)).and(
						$.ServiceName.gt(opts.cursorIdentity.serviceName).or(
							$.ServiceName.eq(opts.cursorIdentity.serviceName).and(
								$.TraceId.gt(opts.cursorIdentity.traceId).or(
									$.TraceId.eq(opts.cursorIdentity.traceId).and(
										$.SpanId.gt(opts.cursorIdentity.spanId).or(
											$.SpanId.eq(opts.cursorIdentity.spanId).and(
												logRecordIdentity($).gt(opts.cursorIdentity.recordIdentity),
											),
										),
									),
								),
							),
						),
					),
				)
			: undefined,
	]

	const cursorCutoffFallback = (exactTimestamp: string): CH.Expr<DateTime.Utc> | undefined => {
		const exact = exactDateTime64(exactTimestamp)
		if (typeof exact !== "string") return asDateTime64(exact)
		const parsed = parseUtc(exact)
		if (Option.isNone(parsed)) return undefined
		const wire = Str.replace("Z", "")(Str.replace("T", " ")(DateTime.formatIso(parsed.value)))
		return asDateTime64(CH.makeExpr(CH.toFragment(CH.lit(wire)), T.dateTime64.schema))
	}

	// Stage 1: cheap scan — only `Timestamp` is read. Spliced rather than
	// compiled here, so the inner compile runs inside the outer one: its params
	// resolve with the outer bag, and a bad cursor value fails the outer
	// `CH.compile()` instead of throwing out of this builder.
	const newestReadable = Option.getOrUndefined(
		Option.flatMapNullishOr(
			Option.fromUndefinedOr(opts.cursorIdentity?.timestamp ?? opts.cursor),
			cursorCutoffFallback,
		),
	)
	const cutoffInner = from(Datasources.logs)
		.select(($) => ({ ts: $.Timestamp }))
		.where(($) => [
			...stage1Where($),
			CH.whenTrue(order === "desc" && opts.traceId === undefined, () =>
				$.Timestamp.gte(
					newestRowsFloor({
						rows: Num.sum(limit, offset),
						end: newestReadable,
						probe: (since) =>
							from(Datasources.logs)
								.select(() => ({ hit: CH.lit(1) }))
								.where((p) => [...stage1Where(p), p.Timestamp.gte(since)]),
					}),
				),
			),
		])
		.orderBy(["ts", order])
		.limit(Num.sum(limit, offset))
	// Ascending reads the Nth-oldest instead, so the cutoff is the max and the gate flips.
	const cutoffAgg = order === "asc" ? "maxOrNull" : "minOrNull"
	const rawCutoff = subqueryExpr(
		cutoffInner,
		T.nullable(T.dateTime64),
		(sql) => `(SELECT ${cutoffAgg}(ts) FROM (${sql}))`,
	)
	const cursorFallback = Option.getOrUndefined(
		Option.map(Option.fromUndefinedOr(opts.cursorIdentity), (cursorIdentity) =>
			cursorCutoffFallback(cursorIdentity.timestamp),
		),
	)
	const cutoff: CH.Expr<DateTime.Utc | null> =
		cursorFallback !== undefined ? CH.coalesce(rawCutoff, cursorFallback) : rawCutoff

	if (opts.projection === "patternSample") {
		let sampleQuery = from(Datasources.logs)
			.select(($) => ({
				timestamp: $.Timestamp,
				severityText: $.SeverityText,
				severityNumber: $.SeverityNumber,
				serviceName: $.ServiceName,
				body: $.Body,
			}))
			.where(($) => [
				...stage2Where($),
				order === "asc" ? $.Timestamp.lte(cutoff) : $.Timestamp.gte(cutoff),
			])
			.orderBy(
				["timestamp", order],
				["serviceName", "asc"],
				["severityNumber", "asc"],
				["severityText", "asc"],
				["body", "asc"],
			)
			.limit(limit)
			.format("JSON")
		if (offset > 0) sampleQuery = sampleQuery.offset(offset)
		return sampleQuery
	}

	// Stage 2: heavy columns read only for rows at/after the cutoff timestamp.
	let query = from(Datasources.logs)
		.select(($) => ({
			timestamp: $.Timestamp,
			exactTimestamp: CH.toString_($.Timestamp),
			severityText: $.SeverityText,
			severityNumber: $.SeverityNumber,
			serviceName: $.ServiceName,
			body: $.Body,
			traceId: $.TraceId,
			spanId: $.SpanId,
			scopeName: $.ScopeName,
			scopeVersion: $.ScopeVersion,
			recordIdentity: logRecordIdentity($),
			logAttributes: CH.toJSONString($.LogAttributes),
			resourceAttributes: CH.toJSONString($.ResourceAttributes),
		}))
		.where(($) => [
			...stage2Where($),
			order === "asc" ? $.Timestamp.lte(cutoff) : $.Timestamp.gte(cutoff),
		])
		.orderBy(
			["timestamp", order],
			["serviceName", "asc"],
			["traceId", "asc"],
			["spanId", "asc"],
			["recordIdentity", "asc"],
		)
		.limit(limit)
		.format("JSON")

	if (offset > 0) query = query.offset(offset)
	return query
}

// Logs have no native primary id; the public identity combines the indexed
// timestamp with a deterministic hash of the complete stored record. Used by
// the shareable `/logs/$logId` detail page.

export interface LogByKeyOpts {
	serviceName?: string
	traceId?: string
	spanId?: string
	recordIdentity?: string
	/**
	 * Reads the record's observed time, event name column and dropped attribute count (migration
	 * 0085). Off, the times and count read NULL and the name comes from the `event.name` attribute
	 * the column is computed from: the row a warehouse without the columns can answer.
	 */
	fidelity?: boolean
}

/** `logs.EventName` as a warehouse without the column holds it: in the attribute. */
const logEventNameAttribute = ($: ColumnAccessor<typeof Datasources.logs.columns>) =>
	$.LogAttributes.get("event.name")

export function getLogByKeyQuery(opts: LogByKeyOpts) {
	return from(Datasources.logs)
		.select(($) => ({
			timestamp: $.Timestamp,
			exactTimestamp: CH.toString_($.Timestamp),
			severityText: $.SeverityText,
			severityNumber: $.SeverityNumber,
			serviceName: $.ServiceName,
			body: $.Body,
			traceId: $.TraceId,
			spanId: $.SpanId,
			scopeName: $.ScopeName,
			scopeVersion: $.ScopeVersion,
			recordIdentity: logRecordIdentity($),
			logAttributes: CH.toJSONString($.LogAttributes),
			resourceAttributes: CH.toJSONString($.ResourceAttributes),
			// UTC with every nanosecond, like `exactTimestamp`; NULL on a row from before the column.
			observedTimestamp: CH.rawExpr(
				opts.fidelity ? "toString(logs.ObservedTimestamp)" : "NULL",
				T.nullable(T.string),
			),
			eventName: opts.fidelity ? $.EventName : logEventNameAttribute($),
			droppedAttributesCount: opts.fidelity
				? $.DroppedAttributesCount
				: CH.rawExpr("NULL", T.nullable(T.uint32)),
		}))
		.where(($) => [
			$.OrgId.eq(orgIdParam),
			// TimestampTime is the partition/index key; bounding it unlocks
			// partition pruning. Timestamp.eq pins the exact sub-second row.
			$.TimestampTime.gte(utcSecondsParam("startTime")),
			$.TimestampTime.lte(utcSecondsParam("endTime")),
			$.Timestamp.eq(param.dateTime("timestamp")),
			CH.when(opts.serviceName, (v: string) => $.ServiceName.eq(v)),
			CH.when(opts.traceId, (v: string) => $.TraceId.eq(v)),
			CH.when(opts.spanId, (v: string) => $.SpanId.eq(v)),
			CH.when(opts.recordIdentity, (v: string) => logRecordIdentity($).eq(v)),
		])
		.limit(1)
		.format("JSON")
}

export function errorRateByServiceQuery() {
	const rawEdges = from(Datasources.logs)
		.select(($) => ({
			serviceName: $.ServiceName,
			bucketTotalLogs: CH.count(),
			bucketErrorLogs: CH.countIf(CH.inList($.SeverityText, ["ERROR", "FATAL"])),
			errorRate: CH.lit(0),
		}))
		.where(($) => [$.OrgId.eq(orgIdParam), ...rawLogsTimeRange($), rawLogEdgeCondition()])
		.groupBy("serviceName")

	const mvInterior = from(Datasources.logsAggregatesHourly)
		.select(($) => ({
			serviceName: $.ServiceName,
			bucketTotalLogs: CH.sum($.Count),
			bucketErrorLogs: CH.sumIf($.Count, CH.inList($.SeverityText, ["ERROR", "FATAL"])),
			errorRate: CH.lit(0),
		}))
		.where(($) => [$.OrgId.eq(orgIdParam), ...utcInteriorConditions($.Hour)])
		.groupBy("serviceName")

	return fromUnion(unionAll(rawEdges, mvInterior), "rates")
		.select(($) => ({
			serviceName: $.serviceName,
			totalLogs: CH.sum($.bucketTotalLogs),
			errorLogs: CH.sum($.bucketErrorLogs),
			errorRate: finiteOrZero(CH.round_(CH.sum($.bucketErrorLogs).div(CH.sum($.bucketTotalLogs)), 6)),
		}))
		.groupBy("serviceName")
		.orderBy(["errorRate", "desc"])
		.format("JSON")
}

export interface LogsFacetsOutput {
	readonly severityText: string
	readonly serviceName: string
	readonly deploymentEnv: string
	readonly namespace: string
	readonly count: number
	readonly facetType: string
}

export type LogsFacetDimension = "severity" | "service" | "deploymentEnv" | "namespace"

export function logsFacetsQuery(
	opts: LogsQueryOpts,
	facet?: LogsFacetDimension,
): CHUnionQuery<LogsFacetsOutput> {
	// Facets only filter on dimensions the hourly MV carries (service, severity,
	// deployment env, namespace), so the whole hours of the window come from
	// `logs_aggregates_hourly` and only the partial hours at its ends scan raw
	// `logs`. A `contains` match mode needs a substring scan on the raw map column
	// and attribute filters read maps the MV does not carry: both take the raw path.
	if (
		opts.matchModes?.deploymentEnv === "contains" ||
		opts.matchModes?.serviceNamespace === "contains" ||
		hasEventNames(opts) ||
		(opts.attributeFilters !== undefined && opts.attributeFilters.length > 0) ||
		(opts.resourceAttributeFilters !== undefined && opts.resourceAttributeFilters.length > 0)
	) {
		return logsFacetsQueryFromRaw(opts, facet)
	}
	return logsFacetsQuerySpliced(opts, facet)
}

/**
 * One dimension's values with exact counts for the window: raw `logs` for the
 * partial hours at each end, the hourly rollup for the whole hours between.
 */
function splicedLogsFacetValues(
	opts: LogsQueryOpts,
	rawValue: ($: ColumnAccessor<typeof Datasources.logs.columns>) => CH.Expr<string>,
	mvValue: ($: ColumnAccessor<typeof Datasources.logsAggregatesHourly.columns>) => CH.Expr<string>,
	dropEmpty: boolean,
) {
	const rawEdges = from(Datasources.logs)
		.select(($) => ({ value: rawValue($), count: CH.count() }))
		.where(($) => [
			$.OrgId.eq(orgIdParam),
			...rawLogsTimeRange($),
			rawLogEdgeCondition(),
			...serviceSeverityConditions($, opts),
			...rawEnvNamespaceConditions($, opts),
			dropEmpty ? rawValue($).neq("") : undefined,
		])
		.groupBy("value")

	const mvInterior = from(Datasources.logsAggregatesHourly)
		.select(($) => ({ value: mvValue($), count: CH.sum($.Count) }))
		.where(($) => [
			$.OrgId.eq(orgIdParam),
			...utcInteriorConditions($.Hour),
			...mvFacetConditions($, opts),
			dropEmpty ? mvValue($).neq("") : undefined,
		])
		.groupBy("value")

	return fromUnion(unionAll(rawEdges, mvInterior), "facet")
}

function logsFacetsQuerySpliced(
	opts: LogsQueryOpts,
	facet?: LogsFacetDimension,
): CHUnionQuery<LogsFacetsOutput> {
	const severityQuery = splicedLogsFacetValues(
		opts,
		($) => $.SeverityText,
		($) => $.SeverityText,
		false,
	)
		.select(($) => ({
			severityText: $.value,
			serviceName: CH.lit(""),
			deploymentEnv: CH.lit(""),
			namespace: CH.lit(""),
			count: CH.sum($.count),
			facetType: CH.lit("severity"),
		}))
		.groupBy("severityText")
		.orderBy(["count", "desc"], ["severityText", "asc"])
		.limit(20)

	const serviceQuery = splicedLogsFacetValues(
		opts,
		($) => $.ServiceName,
		($) => $.ServiceName,
		false,
	)
		.select(($) => ({
			severityText: CH.lit(""),
			serviceName: $.value,
			deploymentEnv: CH.lit(""),
			namespace: CH.lit(""),
			count: CH.sum($.count),
			facetType: CH.lit("service"),
		}))
		.groupBy("serviceName")
		.orderBy(["count", "desc"], ["serviceName", "asc"])
		.limit(200)

	const envQuery = splicedLogsFacetValues(
		opts,
		($) => logEnvironment($, opts),
		($) => $.DeploymentEnv,
		true,
	)
		.select(($) => ({
			severityText: CH.lit(""),
			serviceName: CH.lit(""),
			deploymentEnv: $.value,
			namespace: CH.lit(""),
			count: CH.sum($.count),
			facetType: CH.lit("deploymentEnv"),
		}))
		.groupBy("deploymentEnv")
		.orderBy(["count", "desc"], ["deploymentEnv", "asc"])
		.limit(100)

	const namespaceQuery = splicedLogsFacetValues(
		opts,
		($) => $.ResourceAttributes.get("service.namespace"),
		($) => $.ServiceNamespace,
		true,
	)
		.select(($) => ({
			severityText: CH.lit(""),
			serviceName: CH.lit(""),
			deploymentEnv: CH.lit(""),
			namespace: $.value,
			count: CH.sum($.count),
			facetType: CH.lit("namespace"),
		}))
		.groupBy("namespace")
		.orderBy(["count", "desc"], ["namespace", "asc"])
		.limit(100)

	const byFacet = {
		severity: severityQuery,
		service: serviceQuery,
		deploymentEnv: envQuery,
		namespace: namespaceQuery,
	}
	const union = facet
		? unionAll(byFacet[facet])
		: unionAll(severityQuery, serviceQuery, envQuery, namespaceQuery)
	return union.orderBy(["count", "desc"]).limit(500).format("JSON")
}

function logsFacetsQueryFromRaw(
	opts: LogsQueryOpts,
	facet?: LogsFacetDimension,
): CHUnionQuery<LogsFacetsOutput> {
	const baseWhere = (
		$: ColumnAccessor<typeof Datasources.logs.columns>,
	): Array<CH.Condition | undefined> => [
		$.OrgId.eq(orgIdParam),
		$.TimestampTime.gte(utcSecondsParam("startTime")),
		$.TimestampTime.lte(utcSecondsParam("endTime")),
		$.Timestamp.gte(param.dateTime("startTime")),
		$.Timestamp.lte(param.dateTime("endTime")),
		CH.when(opts.serviceName, (v: string) => $.ServiceName.eq(v)),
		CH.when(opts.severity, (v: string) => inclusionCondition($.SeverityText, severitySpellings(v))),
		environmentCondition($, opts),
		namespaceCondition($, opts),
		...logAttributeConditions(opts),
	]

	const severityQuery = from(Datasources.logs)
		.select(($) => ({
			severityText: $.SeverityText,
			serviceName: CH.lit(""),
			deploymentEnv: CH.lit(""),
			namespace: CH.lit(""),
			count: CH.count(),
			facetType: CH.lit("severity"),
		}))
		.where(baseWhere)
		.groupBy("severityText")
		.orderBy(["count", "desc"], ["severityText", "asc"])
		.limit(20)

	const serviceQuery = from(Datasources.logs)
		.select(($) => ({
			severityText: CH.lit(""),
			serviceName: $.ServiceName,
			deploymentEnv: CH.lit(""),
			namespace: CH.lit(""),
			count: CH.count(),
			facetType: CH.lit("service"),
		}))
		.where(baseWhere)
		.groupBy("serviceName")
		.orderBy(["count", "desc"], ["serviceName", "asc"])
		.limit(200)

	const envQuery = from(Datasources.logs)
		.select(($) => ({
			severityText: CH.lit(""),
			serviceName: CH.lit(""),
			deploymentEnv: logEnvironment($, opts),
			namespace: CH.lit(""),
			count: CH.count(),
			facetType: CH.lit("deploymentEnv"),
		}))
		.where(($) => [...baseWhere($), logEnvironment($, opts).neq("")])
		.groupBy("deploymentEnv")
		.orderBy(["count", "desc"], ["deploymentEnv", "asc"])
		.limit(100)

	const namespaceQuery = from(Datasources.logs)
		.select(($) => ({
			severityText: CH.lit(""),
			serviceName: CH.lit(""),
			deploymentEnv: CH.lit(""),
			namespace: $.ResourceAttributes.get("service.namespace"),
			count: CH.count(),
			facetType: CH.lit("namespace"),
		}))
		.where(($) => [...baseWhere($), $.ResourceAttributes.get("service.namespace").neq("")])
		.groupBy("namespace")
		.orderBy(["count", "desc"], ["namespace", "asc"])
		.limit(100)

	const byFacet = {
		severity: severityQuery,
		service: serviceQuery,
		deploymentEnv: envQuery,
		namespace: namespaceQuery,
	}
	const union = facet
		? unionAll(byFacet[facet])
		: unionAll(severityQuery, serviceQuery, envQuery, namespaceQuery)
	return union.orderBy(["count", "desc"]).limit(500).format("JSON")
}
