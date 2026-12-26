import {
	Number as Num,
	Clock,
	Effect,
	Exit,
	Option,
	Result,
	Schema,
	Array as Arr,
	Record as Rec,
	String as Str,
} from "effect"
import { QueryEngineService } from "@maple/backend-core/warehouse/QueryEngineService"
import {
	WarehouseQueryService,
	provideWarehouseExecutorFromTenant,
} from "@maple/backend-core/warehouse/WarehouseQueryService"
import { productEventsFunnel } from "@maple/query-engine/observability"
import { PRODUCT_EVENTS_FUNNEL_ENDPOINT } from "@maple/widgets/dashboard"
import { QueryEngineExecuteRequest, QuerySpec, type QueryEngineResult } from "@maple/domain/query-engine"
import { buildBreakdownQuerySpec, buildTimeseriesQuerySpec } from "@maple/query-engine/query-builder"
import {
	buildFormulaResults,
	type FormulaDraft,
	type QueryRunResult,
} from "@maple/query-engine/formula-results"
import {
	QueryBuilderFormulaSchema,
	QueryBuilderQueryDraftSchema,
	WarehouseQueryRequest,
	type TenantContext,
} from "@maple/domain/http"
import { describeQuerySpecDecodeError } from "@maple/domain/query-engine"
import * as Policy from "@maple/domain/policy"
import {
	computeBreakdownStats,
	computeFlags,
	widgetSeriesStats,
	percentScaleAdvice,
	verdictFromFlags,
	type ChartFlag,
	type QueryStats,
} from "./chart-statistics"
import { resolveDashboardTimeRange } from "./resolve-dashboard-time-range"
import { resolveTimeRange } from "./time"
import { asJson } from "./json"
import { runRawSql } from "./run-raw-sql"
import type { DashboardDocument, DashboardWidgetSchema } from "@maple/domain/http"
import type {
	InspectChartDataData,
	InspectChartQueryResult,
	InspectChartQueryStats,
	InspectChartSeriesStat,
	WidgetInspectionEntry,
	WidgetInspectionSummary,
	WidgetInspectionVerdict,
} from "@maple/mcp-outputs/structured-types"
import {
	dataSourceEndpoint,
	dataSourceQuerySet,
	dataSourceRawSql,
	dataSourceTransform,
	QUERY_RESULT_ENDPOINTS,
	RAW_SQL_ENDPOINT,
} from "@maple/widgets/dashboard"
import { nonInterruptCause, summarizeCause } from "@maple/backend-platform/describe-cause"
import { collectVariableRefs, interpolateWidgetParams } from "@maple/query-engine"
import { stringifyJson } from "./json"
import type { DashboardVariable } from "@maple/widgets/dashboard"
import {
	makeVariableOptionsLister,
	NO_WIDGET_VARIABLES,
	resolveWidgetVariables,
	type VariableOptionsLister,
	type WidgetVariables,
} from "./widget-variables"
import { doc, type DocBlock, type NextCall } from "./tool-doc"
import type { WidgetInspectionSummary as WidgetInspectionSummaryOutput } from "@maple/mcp-outputs"

// `RAW_SQL_ENDPOINT` and `QUERY_RESULT_ENDPOINTS` are used here as LABELS, not as
// dispatch keys: dispatch goes through `dataSourceRawSql` / `dataSourceQuerySet`,
// which read v2 and v3 alike. `inspect_chart_data` reports `endpoint` as part of
// its response contract and a v3 `kind: "query"` data source has no endpoint, so
// the shape is mapped back onto the legacy name to keep the MCP payload stable
// for agents that already branch on it. Imported rather than re-declared so a
// fourth result shape cannot compile in `access.ts` while silently missing here.

const MAX_QUERIES = 5
// Rows captured for a raw-SQL widget inspection — enough to spot-check, capped
// so a wide/long result doesn't bloat the response.
const RAW_SQL_INSPECT_ROWS = 50

export type DashboardWidget = typeof DashboardWidgetSchema.Type

const QueryBuilderParamsSchema = Schema.Struct({
	queries: Schema.mutable(Schema.Array(QueryBuilderQueryDraftSchema)),
	// Typed rather than `Schema.Unknown`: the web timeseries server function — the
	// path that actually renders these charts — already decodes formulas against
	// the same required shape, so an inspection that tolerated a partial formula
	// would report on a chart the renderer refuses to draw.
	formulas: Schema.optional(Schema.mutable(Schema.Array(QueryBuilderFormulaSchema))),
})

const decodeQueryBuilderParams = Schema.decodeUnknownEffect(QueryBuilderParamsSchema)
const decodeQuerySpec = Schema.decodeUnknownEffect(QuerySpec)

/**
 * Pre-persist guard for the widget mutation tools. Decodes a query-builder
 * widget's params and runs the PURE spec builder (no SQL executed) to surface
 * clauses the engine cannot honor — the >5 attr-filter cap, unsupported
 * logs/metrics filter keys, malformed/unsupported group-bys, invalid
 * boolean/metric-type values, unparseable where-clause syntax, etc. These all
 * mean "you wrote X and we silently ignored it", which changes what the chart
 * shows — the #1 confidently-wrong-dashboard footgun. Mutation tools reject the
 * write and echo these back so the caller can fix the query.
 *
 * Benign fallbacks that don't change scoping (e.g. an invalid step interval
 * falling back to auto) are intentionally excluded. Returns `[]` for
 * non-query-builder widgets (raw SQL / unsupported endpoints) and for params
 * that don't decode — those carry their own validation elsewhere.
 */
export const collectBlockingBuilderWarnings = Effect.fn("McpInspectWidget.collectBlockingBuilderWarnings")(
	function* (dataSource: DashboardWidget["dataSource"]) {
		const querySet = dataSourceQuerySet(dataSource)
		if (querySet === null) return [] as string[]
		const isTimeseries = querySet.resultShape === "timeseries"
		const isBreakdown = querySet.resultShape === "breakdown"
		if (!isTimeseries && !isBreakdown) return [] as string[]

		const decoded = yield* Effect.result(decodeQueryBuilderParams({ queries: querySet.queries }))
		if (Result.isFailure(decoded)) return [] as string[]

		const drafts = Arr.filter(decoded.success.queries, (q) => q.enabled !== false)
		const warnings: string[] = []
		for (const draft of drafts) {
			const buildResult = isTimeseries
				? buildTimeseriesQuerySpec(draft)
				: buildBreakdownQuerySpec(draft)
			for (const w of buildResult.warnings ?? []) {
				// Non-scoping fallback — auto bucket size is a fine default.
				if (Str.includes("step interval")(Str.toLowerCase(w))) continue
				warnings.push(w)
			}
		}
		return warnings
	},
)

// The first numeric series/value present in a result. Mirrors the client
// renderer's `resolveField` fallback so the inspector reduces the same field the
// stat tile actually shows.
function firstNumericField(result: QueryEngineResult): string | null {
	if (result.kind === "timeseries") {
		for (const point of result.data) {
			for (const [name, v] of Rec.toEntries(point.series)) {
				if (typeof v === "number" && !Number.isNaN(v)) return name
			}
		}
		return null
	}
	if (result.kind === "breakdown") {
		return result.data.length > 0 ? "value" : null
	}
	return null
}

function collectReduceValues(result: QueryEngineResult, field: string): number[] {
	const values: number[] = []
	if (result.kind === "timeseries") {
		for (const point of result.data) {
			const v = point.series[field]
			if (typeof v === "number" && !Number.isNaN(v)) values.push(v)
		}
	} else if (result.kind === "breakdown" && field === "value") {
		// The renderer's rows have the columns `name` and `value`: a group's name is no field.
		for (const row of result.data) {
			if (typeof row.value === "number") values.push(row.value)
		}
	}
	return values
}

export function applyReduceToValue(
	result: QueryEngineResult,
	field: string,
	aggregate: string,
): { value: number | null; reason?: string } {
	if (result.kind !== "timeseries" && result.kind !== "breakdown") {
		return { value: null, reason: `cannot reduce ${result.kind} result` }
	}
	// The renderer counts rows, also the ones without a reading of the field.
	if (aggregate === "count") return { value: result.data.length }
	// The renderer takes the names of the groups for numbers then.
	if (result.kind === "breakdown" && field === "name") {
		return { value: null, reason: `"name" holds the groups' names, not a number` }
	}

	let values = collectReduceValues(result, field)

	// The configured field may not match a column name (the renderer auto-picks
	// the first numeric column for stat tiles). Fall back to that same field so
	// the inspector's reducedValue matches what renders.
	if (values.length === 0) {
		const fallback = firstNumericField(result)
		if (fallback && fallback !== field) {
			values = collectReduceValues(result, fallback)
		}
	}

	if (values.length === 0) {
		return { value: null, reason: `no values found for field "${field}"` }
	}

	return aggregateValues(values, aggregate)
}

/** The widget works its number out from fewer rows than there are here, or picks another one first. */
export const reducesOtherRows = (
	aggregate: string,
	transform: ReturnType<typeof dataSourceTransform>,
): boolean =>
	(transform?.limit !== undefined && transform.limit > 0) ||
	(aggregate === "first" && transform?.sortBy !== undefined)

/** One number out of several, as a stat tile shows it. */
export function aggregateValues(
	values: ReadonlyArray<number>,
	aggregate: string,
): { value: number | null; reason?: string } {
	switch (aggregate) {
		case "sum":
			return { value: Arr.reduce(values, 0, (a, b) => Num.sum(a, b)) }
		case "avg":
			return {
				value: Num.divideUnsafe(
					Arr.reduce(values, 0, (a, b) => Num.sum(a, b)),
					values.length,
				),
			}
		case "min":
			return { value: Num.ReducerMin.combineAll(values) }
		case "max":
			return { value: Num.ReducerMax.combineAll(values) }
		case "first":
			return { value: values[0] ?? null }
		case "count":
			return { value: values.length }
		default:
			return { value: null, reason: `unknown aggregate "${aggregate}"` }
	}
}

function statsToData(stats: QueryStats): InspectChartQueryStats {
	return {
		rowCount: stats.rowCount,
		seriesCount: stats.seriesCount,
		...Option.match(Option.fromUndefinedOr(stats.firstBucket), {
			onNone: () => undefined,
			onSome: (firstBucket) => ({ firstBucket }),
		}),
		...Option.match(Option.fromUndefinedOr(stats.lastBucket), {
			onNone: () => undefined,
			onSome: (lastBucket) => ({ lastBucket }),
		}),
		seriesStats: Arr.map(stats.seriesStats, (s): InspectChartSeriesStat => ({
			name: s.name,
			min: s.min,
			max: s.max,
			avg: s.avg,
			validCount: s.validCount,
			nullCount: s.nullCount,
			zeroCount: s.zeroCount,
			negativeCount: s.negativeCount,
			samples: Arr.map(s.samples, (sample) => ({
				...Option.match(Option.fromUndefinedOr(sample.bucket), {
					onNone: () => undefined,
					onSome: (bucket) => ({ bucket }),
				}),
				value: sample.value,
			})),
		})),
	}
}

/**
 * Whether a draft actually asks for a grouping.
 *
 * `addOns.groupBy` is the gate: a `groupBy: ["service.name"]` with the addOn
 * absent or false is SILENTLY IGNORED by the spec builder. Exported so the
 * widget-shape validator can reject a breakdown panel that would render one
 * slice, rather than leaving it to post-persist inspection.
 */
/** The population filters a stored funnel set, without the ones decoded as undefined. */
const givenFilters = (filters: Readonly<Record<string, string | undefined>>) =>
	Rec.fromEntries(
		Arr.filter(Rec.toEntries(filters), (entry): entry is [string, string] => entry[1] !== undefined),
	)

export function isGroupByRequested(draft: {
	addOns?: { groupBy?: boolean | undefined } | undefined
	groupBy?: readonly string[] | undefined
}): boolean {
	if (!draft.addOns?.groupBy) return false
	return Arr.some(draft.groupBy ?? [], (g) => {
		const t = Str.toLowerCase(Str.trim(g))
		return t.length > 0 && t !== "none" && t !== "all"
	})
}

// The query-builder coalesces an empty group key to the literal "all", so a
// groupBy on an attribute/column with zero distinct values silently becomes the
// ungrouped total — one series named "all" — with no signal. Detect that.
function isSingleAllGroup(result: QueryEngineResult): boolean {
	if (result.kind === "timeseries") {
		const names = new Set<string>()
		for (const point of result.data) {
			for (const name of Rec.keys(point.series)) names.add(name)
		}
		return names.size === 1 && names.has("all")
	}
	if (result.kind === "breakdown") {
		const rows = result.data
		return rows.length === 1 && rows[0]?.name === "all"
	}
	return false
}

// Distinguishes "metric isn't in the warehouse at all" from "metric exists but
// has no data in this window" — both otherwise surface as EMPTY/ALL_NULLS. On
// any lookup error we assume the metric exists, so we never raise a false
// METRIC_NOT_FOUND.
const metricExistsInCatalog = Effect.fn("McpInspectWidget.metricExistsInCatalog")(function* (
	tenant: TenantContext,
	metricName: string,
	metricType: string | undefined,
	startTime: string,
	endTime: string,
) {
	const warehouse = yield* WarehouseQueryService
	return yield* warehouse
		.query(
			tenant,
			new WarehouseQueryRequest({
				pipeName: "list_metrics",
				params: {
					start_time: startTime,
					end_time: endTime,
					search: metricName,
					...(metricType ? { metric_type: metricType } : undefined),
					limit: 200,
					offset: 0,
				},
			}),
		)
		.pipe(
			Effect.map((resp) =>
				Arr.some(
					resp.data as ReadonlyArray<{ metricName?: string }>,
					(m) => m.metricName === metricName,
				),
			),
			Effect.orElseSucceed(() => true),
		)
})

export interface InspectWidgetTimeRange {
	startTime: string
	endTime: string
	/** `widget` is the widget's own `timeRange` override; `override` is a caller-supplied window. */
	source: "override" | "widget" | "dashboard" | "fallback"
}

/** Result of executing a raw_sql_chart widget's stored SQL during inspection. */
export interface RawSqlInspectionData {
	endpoint: string
	sql: string
	/** Macro-expanded SQL actually executed; absent when expansion/validation failed. */
	expandedSql?: string
	status: "ok" | "error"
	/** Validation/execution error message when status is "error". */
	error?: string
	rowCount: number
	columns: ReadonlyArray<string>
	rows: ReadonlyArray<Record<string, unknown>>
	truncated: boolean
	timeRange: InspectWidgetTimeRange
	/** Wall time of the run, alone; the dashboard runs every tile at once, so it only gets slower. */
	durationMs?: number
}

/** A raw-SQL tile this slow alone tends to time out when the whole board loads together. */
export const SLOW_RAW_SQL_MS = 3_000

/** One widget's inspection: `inspect_chart_data`'s output before the tool adds which dashboard it read. */
export type WidgetInspection = Omit<InspectChartDataData, "outcome" | "dashboardId" | "dashboardName">

export type InspectionOutcome =
	| { kind: "supported"; data: WidgetInspection; variables: WidgetVariables }
	| { kind: "raw_sql"; data: RawSqlInspectionData; variables: WidgetVariables }
	| {
			kind: "unsupported"
			endpoint: string
			/** A product-event funnel, checked through the same read query_funnel runs. */
			funnel?: FunnelCheck
	  }
	| {
			kind: "skipped"
			reason: "no_params" | "no_enabled_queries" | "too_many_queries" | "decode_failed" | "denied"
			detail: string
	  }
	| { kind: "inspection_error"; message: string }

export type FunnelCheck =
	| { readonly ok: true; readonly steps: number; readonly first: number; readonly last: number }
	| { readonly ok: false; readonly error: string }

const checkFunnelWidget = (
	tenant: TenantContext,
	widget: DashboardWidget,
	timeRange: InspectWidgetTimeRange,
) => {
	const funnel = widget.display.funnel
	const funnelSteps = funnel?.steps
	if (funnel === undefined || funnelSteps === undefined || funnelSteps.length === 0) {
		return Effect.succeed<FunnelCheck | undefined>(undefined)
	}
	const steps = funnelSteps.length
	return productEventsFunnel({
		steps: funnelSteps,
		keyBy: funnel.keyBy ?? "person",
		windowSeconds: funnel.windowSeconds ?? 86_400,
		...Option.match(Option.fromUndefinedOr(funnel.filters), {
			onNone: () => undefined,
			onSome: (filters) => ({ filters: givenFilters(filters) }),
		}),
		startTime: timeRange.startTime,
		endTime: timeRange.endTime,
	}).pipe(
		provideWarehouseExecutorFromTenant(tenant),
		Effect.map((rows): FunnelCheck => {
			const count = (step: number) =>
				Option.getOrUndefined(Arr.findFirst(rows, (r) => r.step === step))?.count ?? 0
			return { ok: true, steps, first: count(1), last: count(steps) }
		}),
		Effect.catch((error) => Effect.succeed<FunnelCheck>({ ok: false, error: error.message })),
	)
}

export interface InspectWidgetInput {
	includePoints?: boolean
	tenant: TenantContext
	dashboardName: string
	widget: DashboardWidget
	timeRange: InspectWidgetTimeRange
	/** The board's variables; the widget's `$name` references resolve against them. */
	variables?: ReadonlyArray<DashboardVariable> | undefined
	/** Values that stand in for the picker selection, by variable name. */
	variableOverrides?: Readonly<Record<string, string>> | undefined
	/** Shared across the widgets of one board so a variable's options are listed once. */
	listVariableOptions?: VariableOptionsLister | undefined
	/** The board's window: variable options are listed over it, as on the board, even for a pinned tile. */
	variablesTimeRange?: { readonly startTime: string; readonly endTime: string } | undefined
}

/**
 * Inspect a raw_sql_chart widget by running its stored SQL through the exact
 * same macro-expansion + safety pass + warehouse execution as the dashboard UI,
 * returning a rows preview. Never fails the caller — validation/execution
 * errors are encoded as `status: "error"` in the returned data.
 */
const inspectRawSqlWidget = Effect.fn("McpInspectWidget.inspectRawSqlWidget")(function* (
	tenant: TenantContext,
	widget: DashboardWidget,
	timeRange: InspectWidgetTimeRange,
	variables: WidgetVariables,
) {
	const rawSql = dataSourceRawSql(widget.dataSource)
	const sql = rawSql !== null && rawSql.sql.length > 0 ? rawSql.sql : undefined

	if (rawSql === null || !sql) {
		return {
			kind: "skipped",
			reason: "no_params",
			detail: "raw_sql_chart widget has no `params.sql` to inspect.",
		} satisfies InspectionOutcome
	}

	// The board interpolates `$name` (escaped as SQL literals) before the macros expand.
	const interpolated = interpolateWidgetParams({ sql }, variables.values)["sql"]
	const startedAt = yield* Clock.currentTimeMillis
	const result = yield* runRawSql({
		tenant,
		sql: typeof interpolated === "string" ? interpolated : sql,
		startTime: timeRange.startTime,
		endTime: timeRange.endTime,
		granularitySeconds: rawSql.granularitySeconds,
	}).pipe(
		Effect.map((value) => ({ ok: true as const, value })),
		Effect.catchTag("@maple/http/errors/RawSqlValidationError", (error) =>
			Effect.succeed({ ok: false as const, error: `${error.code}: ${error.message}` }),
		),
		Effect.catch((error) => Effect.succeed({ ok: false as const, error: error.message })),
	)

	if (!result.ok) {
		return {
			kind: "raw_sql",
			data: {
				endpoint: RAW_SQL_ENDPOINT,
				sql,
				status: "error",
				error: result.error,
				rowCount: 0,
				columns: [],
				rows: [],
				truncated: false,
				timeRange,
			},
			variables,
		} satisfies InspectionOutcome
	}

	const currentTimeMs = yield* Clock.currentTimeMillis
	const durationMs = Num.subtract(currentTimeMs, startedAt)
	const rendered = result.value.rows.slice(0, RAW_SQL_INSPECT_ROWS)
	return {
		kind: "raw_sql",
		data: {
			endpoint: RAW_SQL_ENDPOINT,
			sql,
			expandedSql: result.value.expandedSql,
			status: "ok",
			rowCount: result.value.rowCount,
			columns: result.value.columns,
			rows: rendered,
			truncated: result.value.rowCount > rendered.length,
			timeRange,
			durationMs,
		},
		variables,
	} satisfies InspectionOutcome
})

/**
 * Run the validation pipeline for a single widget. Never fails the caller —
 * problems are encoded in the returned `InspectionOutcome` so post-mutation
 * callers can always finish their response.
 */
export const inspectWidget = Effect.fn("McpInspectWidget.inspectWidget")(
	function* (input: InspectWidgetInput) {
		const { tenant, widget, timeRange } = input
		const seriesStats = widgetSeriesStats(input.includePoints === true)

		// Resolved only for the widgets that run, so a curated route never lists options.
		const resolveVariables = Effect.gen(function* () {
			if (input.variables === undefined || input.variables.length === 0) return NO_WIDGET_VARIABLES
			const listOptions = input.listVariableOptions ?? (yield* makeVariableOptionsLister(tenant))
			return yield* resolveWidgetVariables({
				variables: input.variables,
				widget,
				overrides: input.variableOverrides ?? {},
				timeRange: input.variablesTimeRange ?? timeRange,
				listOptions,
			})
		})

		if (dataSourceRawSql(widget.dataSource) !== null) {
			// Its stored SQL runs as the org, as `run_sql` would.
			if (!Policy.can(tenant.permissions, "query:sql")) {
				return {
					kind: "skipped",
					reason: "denied",
					detail: Policy.denialFor("query:sql").message,
				} satisfies InspectionOutcome
			}
			const variables = yield* resolveVariables
			return yield* inspectRawSqlWidget(tenant, widget, timeRange, variables)
		}

		const querySet = dataSourceQuerySet(widget.dataSource)
		const isTimeseries = querySet?.resultShape === "timeseries"
		const isBreakdown = querySet?.resultShape === "breakdown"

		if (querySet === null || (!isTimeseries && !isBreakdown)) {
			const endpoint = dataSourceEndpoint(widget.dataSource) ?? "unknown"
			const funnel =
				endpoint === PRODUCT_EVENTS_FUNNEL_ENDPOINT
					? yield* checkFunnelWidget(tenant, widget, timeRange)
					: undefined
			return {
				kind: "unsupported",
				endpoint,
				...Option.match(Option.fromUndefinedOr(funnel), {
					onNone: () => undefined,
					onSome: (funnel) => ({ funnel }),
				}),
			} satisfies InspectionOutcome
		}

		const variables = yield* resolveVariables
		const decodedParamsResult = yield* Effect.result(
			decodeQueryBuilderParams(
				interpolateWidgetParams(
					{ queries: querySet.queries, formulas: querySet.formulas },
					variables.values,
				),
			),
		)
		if (Result.isFailure(decodedParamsResult)) {
			return {
				kind: "skipped",
				reason: "decode_failed",
				detail: `Failed to decode widget params: ${decodedParamsResult.failure.message}. The widget's queries[] does not match the query-builder shape.`,
			} satisfies InspectionOutcome
		}
		const decodedParams = decodedParamsResult.success

		const enabledRawDrafts = Arr.filter(decodedParams.queries, (q) => q.enabled !== false)
		if (enabledRawDrafts.length === 0) {
			return {
				kind: "skipped",
				reason: "no_enabled_queries",
				detail: "Widget has no enabled queries to inspect.",
			} satisfies InspectionOutcome
		}
		if (enabledRawDrafts.length > MAX_QUERIES) {
			return {
				kind: "skipped",
				reason: "too_many_queries",
				detail: `Widget has ${enabledRawDrafts.length} enabled queries; inspect_chart_data caps at ${MAX_QUERIES}.`,
			} satisfies InspectionOutcome
		}

		const formulas = decodedParams.formulas ?? []
		const hasFormulaWarning = formulas.length > 0
		const transformObj = dataSourceTransform(widget.dataSource)
		const reduceToValue = transformObj?.reduceToValue
		const hasUnsupportedTransform =
			// @effect-diagnostics-next-line preferEffectRecord:off -- not a record type; Rec.keys would need a cast
			transformObj !== undefined && Arr.some(Object.keys(transformObj), (k) => k !== "reduceToValue")

		const queryEngine = yield* QueryEngineService

		// Base timeseries data captured for formula evaluation. `concurrency: 1`
		// below makes the push order deterministic with no race.
		const formulaBaseInputs: QueryRunResult[] = []
		// Percent-scale advice, collected per query alongside its flag. `concurrency: 1`
		// below makes the push order deterministic.
		const percentAdvice: string[] = []

		const queryResults: InspectChartQueryResult[] = yield* Effect.forEach(
			enabledRawDrafts,
			(draft) =>
				Effect.gen(function* () {
					const buildResult = isTimeseries
						? buildTimeseriesQuerySpec(draft)
						: buildBreakdownQuerySpec(
								draft,
								Option.getOrUndefined(
									Option.map(
										Option.fromUndefinedOr(querySet.defaultLimit),
										(defaultLimit) => ({ defaultLimit }),
									),
								),
							)

					const builderWarnings =
						buildResult.warnings.length > 0 ? [...buildResult.warnings] : undefined
					const builderWarningFlags: ChartFlag[] = builderWarnings ? ["BUILDER_WARNINGS"] : []

					if (!buildResult.query) {
						const preFlags: ChartFlag[] = isBreakdown ? ["BROKEN_BREAKDOWN"] : ["EMPTY"]
						return {
							queryId: draft.id,
							queryName: draft.name,
							status: "error",
							error: buildResult.error ?? "Failed to build query spec",
							stats: { rowCount: 0, seriesCount: 0, seriesStats: [] },
							flags: [...preFlags, ...builderWarningFlags],
							...(builderWarnings ? { builderWarnings } : undefined),
						} satisfies InspectChartQueryResult
					}

					const decodedSpecResult = yield* Effect.result(decodeQuerySpec(buildResult.query))
					if (Result.isFailure(decodedSpecResult)) {
						return {
							queryId: draft.id,
							queryName: draft.name,
							status: "error",
							error: describeQuerySpecDecodeError(
								buildResult.query,
								decodedSpecResult.failure.message,
							),
							stats: { rowCount: 0, seriesCount: 0, seriesStats: [] },
							flags: ["EMPTY", ...builderWarningFlags],
							...(builderWarnings ? { builderWarnings } : undefined),
						} satisfies InspectChartQueryResult
					}
					const decodedSpec = decodedSpecResult.success

					const exit = yield* queryEngine
						.execute(
							tenant,
							new QueryEngineExecuteRequest({
								startTime: timeRange.startTime,
								endTime: timeRange.endTime,
								query: decodedSpec,
							}),
						)
						.pipe(Effect.exit)

					if (Exit.isFailure(exit)) {
						// `execute` fails with a `QueryEngineRouteError` union — every member
						// carries a `message`. A defect (no typed failure) falls back to the
						// pretty-printed cause.
						const failure = Option.getOrUndefined(Exit.findErrorOption(exit))
						const errorMessage = failure ? failure.message : summarizeCause(exit.cause)
						return {
							queryId: draft.id,
							queryName: draft.name,
							status: "error",
							error: errorMessage,
							stats: { rowCount: 0, seriesCount: 0, seriesStats: [] },
							flags: ["EMPTY", ...builderWarningFlags],
							...(builderWarnings ? { builderWarnings } : undefined),
						} satisfies InspectChartQueryResult
					}

					const result = exit.value.result
					let stats: QueryStats = { rowCount: 0, seriesCount: 0, seriesStats: [] }
					if (result.kind === "timeseries") {
						stats = seriesStats(result.data)
					} else if (result.kind === "breakdown") {
						stats = computeBreakdownStats(result.data)
					}

					let reducedValue: number | null | undefined
					const aggregate =
						typeof reduceToValue?.aggregate === "string" ? reduceToValue.aggregate : "first"
					if (
						reduceToValue &&
						typeof reduceToValue.field === "string" &&
						!reducesOtherRows(aggregate, transformObj)
					) {
						reducedValue = applyReduceToValue(result, reduceToValue.field, aggregate).value
					}

					// A requested grouping that produced one "all" series found zero
					// distinct group values — flag it instead of passing off the
					// ungrouped total as a breakdown.
					const emptyGroupingFlags: ChartFlag[] =
						stats.rowCount > 0 && isGroupByRequested(draft) && isSingleAllGroup(result)
							? ["EMPTY_GROUPING"]
							: []
					const preFlags = [...builderWarningFlags, ...emptyGroupingFlags]

					// A non-empty `valueField` puts a traces query into
					// numeric-attribute mode, where the metric-class heuristics do not
					// apply and small absolute values are ordinary. It has to reach
					// `computeFlags`, or the ambiguous low-side percent check fires on
					// exactly the queries it was meant to skip.
					const numericAggregation =
						Str.trim((draft as { valueField?: string }).valueField ?? "").length > 0

					const flagContext = {
						metric: draft.aggregation,
						source: draft.dataSource,
						kind: isTimeseries ? ("timeseries" as const) : ("breakdown" as const),
						...Option.match(Option.fromUndefinedOr(widget.display.unit), {
							onNone: () => undefined,
							onSome: (unit) => ({ displayUnit: unit }),
						}),
						...(numericAggregation ? { numericAggregation: true } : undefined),
					}

					const baseFlags = computeFlags(stats, {
						...flagContext,
						...(preFlags.length > 0 ? { preFlags } : undefined),
					})

					// The advice is derived from the SAME stats and the SAME context as
					// the flag, because the two disagreeing is how a widget ends up
					// reported as suspicious with nothing said about what to change.
					const advice = percentScaleAdvice(stats, flagContext)
					if (advice !== null && !percentAdvice.includes(advice)) percentAdvice.push(advice)

					// An empty/all-null metrics query might be a typo'd metric name
					// rather than a real metric with no recent data — check the catalog
					// so the verdict says which it is.
					let flags = baseFlags
					if (
						draft.dataSource === "metrics" &&
						(baseFlags.includes("EMPTY") || baseFlags.includes("ALL_NULLS"))
					) {
						const metricName = (draft as { metricName?: string }).metricName
						if (metricName) {
							const exists = yield* metricExistsInCatalog(
								tenant,
								metricName,
								(draft as { metricType?: string }).metricType,
								timeRange.startTime,
								timeRange.endTime,
							)
							if (!exists) {
								flags = [
									...Arr.filter(baseFlags, (f) => f !== "EMPTY" && f !== "ALL_NULLS"),
									"METRIC_NOT_FOUND",
								]
							}
						}
					}

					if (result.kind === "timeseries") {
						formulaBaseInputs.push({
							queryId: draft.id,
							queryName: draft.name,
							source: draft.dataSource,
							status: "success",
							error: null,
							warnings: [],
							data: Arr.map(result.data, (p) => ({
								bucket: p.bucket,
								series: { ...p.series },
							})),
						})
					}

					return {
						queryId: draft.id,
						queryName: draft.name,
						status: "ok",
						...Option.match(asJson(buildResult.query), {
							onNone: () => undefined,
							onSome: (spec) => ({ spec }),
						}),
						stats: statsToData(stats),
						...(reducedValue !== undefined ? { reducedValue } : undefined),
						flags,
						...(builderWarnings ? { builderWarnings } : undefined),
					} satisfies InspectChartQueryResult
				}),
			{ concurrency: 1 },
		)

		// Evaluate `formulas[]` with the SAME engine the renderer uses so the
		// verdict reflects what the chart actually shows. Formulas combine the
		// base timeseries by alias, so only the timeseries endpoint supports them.
		const formulaEvaluated = hasFormulaWarning && isTimeseries
		if (formulaEvaluated) {
			// No per-field narrowing: `QueryBuilderFormulaSchema` already guarantees
			// all four strings, and `FormulaDraft` asks for exactly them.
			const formulaDrafts: FormulaDraft[] = Arr.map(
				formulas,
				({ id, name, expression, legend }): FormulaDraft => ({ id, name, expression, legend }),
			)

			for (const fr of buildFormulaResults(formulaDrafts, formulaBaseInputs)) {
				if (fr.status === "error") {
					queryResults.push({
						queryId: fr.queryId,
						queryName: fr.queryName,
						status: "error",
						error: fr.error ?? "Formula evaluation failed",
						stats: { rowCount: 0, seriesCount: 0, seriesStats: [] },
						flags: ["EMPTY"],
					})
					continue
				}

				const fstats = seriesStats(fr.data)
				let fReduced: number | null | undefined
				const fAggregate =
					typeof reduceToValue?.aggregate === "string" ? reduceToValue.aggregate : "first"
				if (
					reduceToValue &&
					typeof reduceToValue.field === "string" &&
					!reducesOtherRows(fAggregate, transformObj)
				) {
					const reduced = applyReduceToValue(
						{ kind: "timeseries", source: "traces", data: fr.data },
						reduceToValue.field,
						fAggregate,
					)
					fReduced = reduced.value
				}
				const fFlagContext = {
					kind: "timeseries" as const,
					...Option.match(Option.fromUndefinedOr(widget.display.unit), {
						onNone: () => undefined,
						onSome: (unit) => ({ displayUnit: unit }),
					}),
				}
				const fFlags = computeFlags(fstats, fFlagContext)
				const fAdvice = percentScaleAdvice(fstats, fFlagContext)
				if (fAdvice !== null && !percentAdvice.includes(fAdvice)) percentAdvice.push(fAdvice)

				queryResults.push({
					queryId: fr.queryId,
					queryName: fr.queryName,
					status: "ok",
					stats: statsToData(fstats),
					...(fReduced !== undefined ? { reducedValue: fReduced } : undefined),
					flags: fFlags,
					...(fr.warnings.length > 0 ? { builderWarnings: fr.warnings } : undefined),
				})
			}
		}

		const allFlags = Arr.flatMap(queryResults, (r) => r.flags)
		const flagVerdict = verdictFromFlags(allFlags)
		// A filter on a variable with no value is the inspection's gap, not the widget's:
		// the notes ask for a `variables` value instead of calling the chart broken.
		// Only the empty results of queries that reference such a variable (and formulas over them),
		// and only when nothing failed: a failed query or formula also carries EMPTY.
		const unresolvedQueryIds = Arr.filterMap(querySet.queries, (query) => {
			const refs = collectVariableRefs(stringifyJson(query) ?? "")
			return Arr.some(variables.unresolved, (name) => refs.includes(name)) &&
				typeof query.id === "string"
				? Result.succeed(query.id)
				: Result.failVoid
		})
		const formulaIds = Arr.map(formulas, (formula) => formula.id)
		const emptyFromVariable = (query: InspectChartQueryResult): boolean =>
			unresolvedQueryIds.includes(query.queryId) ||
			(unresolvedQueryIds.length > 0 && formulaIds.includes(query.queryId))
		const flagsExplained = Arr.flatMap(queryResults, (query) =>
			emptyFromVariable(query)
				? Arr.filter(query.flags, (flag) => flag !== "EMPTY" && flag !== "ALL_NULLS")
				: query.flags,
		)
		const verdict =
			flagVerdict === "broken" &&
			unresolvedQueryIds.length > 0 &&
			Arr.every(queryResults, (query) => query.status !== "error") &&
			verdictFromFlags(flagsExplained) !== "broken"
				? "suspicious"
				: flagVerdict

		const notes: string[] = [...variables.notes]
		// Percent-scale advice names the token to switch to. The flag alone
		// ("PERCENT_SCALE_MISMATCH") does not say which direction the error runs,
		// and getting the direction wrong is the whole problem — so the advice
		// string, not just the flag, has to reach the caller.
		for (const advice of percentAdvice) notes.push(advice)
		if (hasFormulaWarning && !formulaEvaluated) {
			// Only true for non-timeseries widgets, where formulas don't apply.
			notes.push(
				"This widget defines `formulas[]`, but formulas are only evaluated for timeseries widgets; the base queries above are shown as-is.",
			)
		}
		if (hasUnsupportedTransform) {
			notes.push(
				"Widget transform contains operations beyond `reduceToValue` (e.g. fieldMap, flattenSeries, computeRatio); these are not applied during inspection.",
			)
		}
		if (timeRange.source === "fallback") {
			notes.push("Could not parse the dashboard's timeRange; falling back to last 6 hours.")
		}
		notes.push(
			"Inspection only checks the requested time window; the dashboard UI may auto-extend to a wider window if data is sparse.",
		)

		const data: WidgetInspection = {
			widget: {
				id: widget.id,
				...Option.match(Option.fromUndefinedOr(widget.display.title), {
					onNone: () => undefined,
					onSome: (title) => ({ title }),
				}),
				visualization: widget.visualization,
				endpoint:
					dataSourceEndpoint(widget.dataSource) ?? QUERY_RESULT_ENDPOINTS[querySet.resultShape],
				...Option.match(Option.fromUndefinedOr(widget.display.unit), {
					onNone: () => undefined,
					onSome: (unit) => ({ displayUnit: unit }),
				}),
				// True only when formulas are present but NOT evaluated (non-timeseries
				// widgets). Timeseries formulas are now evaluated and appear as their
				// own entries in `queries`, so there's no warning to raise.
				hasFormulaWarning: hasFormulaWarning && !formulaEvaluated,
				hasUnsupportedTransform,
			},
			timeRange: {
				startTime: timeRange.startTime,
				endTime: timeRange.endTime,
				source: timeRange.source,
			},
			queries: queryResults,
			verdict,
			flags: allFlags,
			notes,
		}

		return { kind: "supported", data, variables } satisfies InspectionOutcome
	},
	Effect.catchCauseFilter(nonInterruptCause, (cause) =>
		Effect.succeed<InspectionOutcome>({
			kind: "inspection_error",
			message: summarizeCause(cause),
		}),
	),
)

/** The ask for a value when a referenced variable came out empty, for the one-line summary. */
const unresolvedVariablesNote = (variables: WidgetVariables): string | undefined =>
	variables.unresolved.length === 0
		? undefined
		: `No value for ${Arr.join(
				Arr.map(variables.unresolved, (name) => `$${name}`),
				", ",
			)}; run inspect_chart_data with \`variables\` to check it with a real value.`

export function summarizeOutcome(widget: DashboardWidget, outcome: InspectionOutcome): WidgetInspectionEntry {
	if (outcome.kind === "supported") {
		// The percent-scale note is the one note that tells the caller what to
		// change, so it rides along on the mutation-tool summary rather than only
		// appearing in a full `inspect_chart_data` response.
		const actionableNote = Arr.join(
			[
				...Option.toArray(
					Arr.findFirst(outcome.data.notes, (note) => Str.startsWith('unit "percent')(note)),
				),
				...Option.toArray(Option.fromUndefinedOr(unresolvedVariablesNote(outcome.variables))),
			],
			" ",
		)
		// A breakdown's groups are its rows. The largest query, not the sum, so hidden
		// operands and the formula built from them are not counted twice.
		const isBreakdown = dataSourceQuerySet(widget.dataSource)?.resultShape === "breakdown"
		const seriesCount = Arr.reduce(outcome.data.queries, 0, (largest, query) =>
			query.status === "ok"
				? Num.ReducerMax.combine(
						largest,
						isBreakdown ? query.stats.rowCount : query.stats.seriesCount,
					)
				: largest,
		)
		return {
			widgetId: widget.id,
			...Option.match(Option.fromUndefinedOr(widget.display.title), {
				onNone: () => undefined,
				onSome: (title) => ({ title }),
			}),
			visualization: widget.visualization,
			verdict: outcome.data.verdict satisfies WidgetInspectionVerdict,
			flags: [...outcome.data.flags],
			...(actionableNote === "" ? undefined : { note: actionableNote }),
			seriesCount,
		}
	}
	if (outcome.kind === "unsupported" && outcome.funnel !== undefined) {
		const check = outcome.funnel
		return {
			widgetId: widget.id,
			...Option.match(Option.fromUndefinedOr(widget.display.title), {
				onNone: () => undefined,
				onSome: (title) => ({ title }),
			}),
			visualization: widget.visualization,
			verdict: !check.ok ? "broken" : check.first === 0 ? "suspicious" : "looks_healthy",
			flags: [],
			note: !check.ok
				? `Funnel query failed: ${check.error}`
				: check.first === 0
					? "Funnel step 1 matched nobody in this window; check the step names with list_product_events, or run query_funnel (an empty VisitorId/UserId shows up there)."
					: `Funnel: ${check.first} at step 1, ${check.last} at step ${check.steps}.`,
		}
	}
	if (outcome.kind === "unsupported") {
		return {
			widgetId: widget.id,
			...Option.match(Option.fromUndefinedOr(widget.display.title), {
				onNone: () => undefined,
				onSome: (title) => ({ title }),
			}),
			visualization: widget.visualization,
			verdict: "unsupported",
			flags: [],
			note: `Predefined endpoint (${outcome.endpoint}); inspect with query_data if needed.`,
		}
	}
	if (outcome.kind === "raw_sql") {
		const durationMs = outcome.data.durationMs ?? 0
		const slow = outcome.data.status === "ok" && durationMs >= SLOW_RAW_SQL_MS
		const verdict: WidgetInspectionVerdict =
			outcome.data.status === "error"
				? "broken"
				: outcome.data.rowCount === 0 || slow
					? "suspicious"
					: "looks_healthy"
		const note =
			outcome.data.status === "error"
				? `Raw SQL failed: ${outcome.data.error ?? "unknown error"}`
				: outcome.data.rowCount === 0
					? (unresolvedVariablesNote(outcome.variables) ??
						"Raw SQL returned no rows for this window.")
					: slow
						? `Raw SQL took ${Num.divideUnsafe(durationMs, 1000).toFixed(1)}s on its own; with every tile loading at once it may time out. Aggregate less raw data (a rollup table, fewer columns) or narrow the window.`
						: `Raw SQL returned ${outcome.data.rowCount} row(s).`
		return {
			widgetId: widget.id,
			...Option.match(Option.fromUndefinedOr(widget.display.title), {
				onNone: () => undefined,
				onSome: (title) => ({ title }),
			}),
			visualization: widget.visualization,
			verdict,
			flags: [],
			note,
		}
	}
	if (outcome.kind === "skipped") {
		return {
			widgetId: widget.id,
			...Option.match(Option.fromUndefinedOr(widget.display.title), {
				onNone: () => undefined,
				onSome: (title) => ({ title }),
			}),
			visualization: widget.visualization,
			verdict: "skipped",
			flags: [],
			note: outcome.detail,
		}
	}
	return {
		widgetId: widget.id,
		...Option.match(Option.fromUndefinedOr(widget.display.title), {
			onNone: () => undefined,
			onSome: (title) => ({ title }),
		}),
		visualization: widget.visualization,
		verdict: "error",
		flags: [],
		note: `Inspection failed: ${outcome.message}`,
	}
}

export interface InspectWidgetsAfterMutationInput {
	tenant: TenantContext
	dashboard: DashboardDocument
	widgetIds: ReadonlyArray<string>
	validate: boolean
	maxWidgets?: number
	maxConcurrent?: number
}

const DEFAULT_MAX_WIDGETS = 12
const DEFAULT_MAX_CONCURRENT = 4

const SKIPPED_SUMMARY: WidgetInspectionSummary = {
	ran: false,
	inspected: [],
	healthyCount: 0,
	suspiciousCount: 0,
	brokenCount: 0,
	skippedCount: 0,
	capped: false,
}

/**
 * Inspect the specified widgets after a dashboard mutation has persisted.
 * Resolves the dashboard time range once, then runs `inspectWidget` per
 * widget with bounded concurrency. Returns a compact `WidgetInspectionSummary`
 * suitable for inclusion in tool responses.
 */
export const inspectWidgetsAfterMutation = Effect.fn("McpInspectWidget.inspectWidgetsAfterMutation")(
	function* (input: InspectWidgetsAfterMutationInput) {
		const {
			tenant,
			dashboard,
			widgetIds,
			validate,
			maxWidgets = DEFAULT_MAX_WIDGETS,
			maxConcurrent = DEFAULT_MAX_CONCURRENT,
		} = input

		if (!validate) {
			return SKIPPED_SUMMARY
		}

		const widgetById = new Map<string, DashboardWidget>()
		for (const w of dashboard.widgets) widgetById.set(w.id, w)

		const targets: DashboardWidget[] = []
		for (const id of widgetIds) {
			const w = widgetById.get(id)
			if (w) targets.push(w)
		}

		const capped = targets.length > maxWidgets
		const toInspect = capped ? targets.slice(0, maxWidgets) : targets

		const resolved = resolveDashboardTimeRange(dashboard.timeRange)
		const timeRange: InspectWidgetTimeRange = resolved
			? { startTime: resolved.startTime, endTime: resolved.endTime, source: "dashboard" }
			: (() => {
					const fallback = resolveTimeRange(undefined, undefined, 6)
					return { startTime: fallback.st, endTime: fallback.et, source: "fallback" as const }
				})()

		// A widget pinned to its own window must be validated against that window —
		// inspecting a "last 30 minutes" tile over the board's 7 days would report
		// on data the tile will never show.
		const timeRangeFor = (widget: DashboardWidget): InspectWidgetTimeRange => {
			if (!widget.timeRange) return timeRange
			const widgetResolved = resolveDashboardTimeRange(widget.timeRange)
			return widgetResolved
				? { startTime: widgetResolved.startTime, endTime: widgetResolved.endTime, source: "widget" }
				: timeRange
		}

		const listVariableOptions = yield* makeVariableOptionsLister(tenant)
		const outcomes = yield* Effect.forEach(
			toInspect,
			(widget) =>
				inspectWidget({
					tenant,
					dashboardName: dashboard.name,
					widget,
					timeRange: timeRangeFor(widget),
					variables: dashboard.variables,
					listVariableOptions,
					variablesTimeRange: timeRange,
				}),
			{ concurrency: maxConcurrent },
		)

		const inspected: WidgetInspectionEntry[] = Arr.map(
			Arr.zip(toInspect, outcomes),
			([widget, outcome]) => summarizeOutcome(widget, outcome),
		)

		const countVerdict = (verdict: WidgetInspectionEntry["verdict"]) =>
			Arr.filter(inspected, (entry) => entry.verdict === verdict).length
		const healthyCount = countVerdict("looks_healthy")
		const suspiciousCount = countVerdict("suspicious")
		const brokenCount = countVerdict("broken")
		const skippedCount = Num.subtract(
			Num.subtract(Num.subtract(inspected.length, healthyCount), suspiciousCount),
			brokenCount,
		)

		const summary: WidgetInspectionSummary = {
			ran: true,
			inspected,
			healthyCount,
			suspiciousCount,
			brokenCount,
			skippedCount,
			capped,
			timeRange,
		}
		return summary
	},
	Effect.catchCauseFilter(nonInterruptCause, (cause) =>
		Effect.logWarning("Widget inspection failed; reporting it as skipped", cause).pipe(
			Effect.as(SKIPPED_SUMMARY),
		),
	),
)

/**
 * A `WidgetInspectionSummary` as doc blocks for a mutation tool's result, plus the calls that
 * re-check what it flagged. Single-widget mutations (add/update) collapse to a verdict line.
 */
export function validationDoc(
	summary: typeof WidgetInspectionSummaryOutput.Type,
	options: { readonly single: boolean; readonly dashboardId: string },
): { readonly blocks: ReadonlyArray<DocBlock>; readonly next: ReadonlyArray<NextCall> } {
	if (!summary.ran) return { blocks: [], next: [] }

	const next = Arr.map(
		Arr.filter(
			summary.inspected,
			(entry) => entry.verdict === "suspicious" || entry.verdict === "broken",
		).slice(0, 3),
		(entry) =>
			doc.next(
				"inspect_chart_data",
				{ dashboard_id: options.dashboardId, widget_id: entry.widgetId },
				`re-check "${entry.title ?? entry.widgetId}" after fixing it with update_dashboard_widget`,
			),
	)

	const single = options.single && summary.inspected.length === 1 ? summary.inspected[0] : undefined
	if (single !== undefined) {
		const flagPart = single.flags.length > 0 ? `  (${Arr.join(single.flags, ", ")})` : ""
		const seriesPart = single.seriesCount !== undefined ? `, ${single.seriesCount} series` : ""
		const lines = [
			`${verdictIcon(single.verdict)} "${single.title ?? single.widgetId}": ${single.verdict}${seriesPart}${flagPart}`,
		]
		if (single.note) lines.push(single.note)
		if (single.verdict === "suspicious" || single.verdict === "broken") {
			lines.push(
				"Fix the widget via update_dashboard_widget and re-run. The chart will not render meaningfully as-is.",
			)
		}
		return {
			blocks: [
				doc.heading(`Validation: ${Str.toUpperCase(single.verdict)}`),
				doc.text(Arr.join(lines, "\n")),
			],
			next,
		}
	}

	const blocks: Array<DocBlock> = [
		doc.heading(
			`Validation: ${summary.healthyCount} healthy, ${summary.suspiciousCount} suspicious, ${summary.brokenCount} broken (${summary.skippedCount} skipped)`,
		),
	]
	if (summary.timeRange) {
		blocks.push(
			doc.text(
				`Time range: ${summary.timeRange.startTime} to ${summary.timeRange.endTime} (source: ${summary.timeRange.source})`,
			),
		)
	}
	blocks.push(
		doc.list(
			Arr.map(summary.inspected, (entry) => {
				const flagPart = entry.flags.length > 0 ? `  (${Arr.join(entry.flags, ", ")})` : ""
				const seriesPart = entry.seriesCount !== undefined ? `, ${entry.seriesCount} series` : ""
				const notePart = entry.note ? `: ${entry.note}` : ""
				return `${verdictIcon(entry.verdict)} ${entry.widgetId} "${entry.title ?? ""}": ${entry.verdict}${seriesPart}${flagPart}${notePart}`
			}),
		),
	)
	const notes: Array<string> = []
	if (summary.capped) {
		notes.push(
			`Widget list capped at ${summary.inspected.length}; inspect remaining widgets manually with inspect_chart_data.`,
		)
	}
	if (summary.brokenCount > 0 || summary.suspiciousCount > 0) {
		notes.push(
			"Fix suspicious/broken widgets via update_dashboard_widget. Skipped widgets use predefined endpoints; verify with query_data if needed.",
		)
	}
	if (notes.length > 0) blocks.push(doc.text(Arr.join(notes, "\n")))
	return { blocks, next }
}

function verdictIcon(verdict: WidgetInspectionVerdict): string {
	switch (verdict) {
		case "looks_healthy":
			return "ok"
		case "suspicious":
			return "warn"
		case "broken":
			return "broken"
		case "unsupported":
			return "skip"
		case "skipped":
			return "skip"
		case "error":
			return "err"
	}
}
