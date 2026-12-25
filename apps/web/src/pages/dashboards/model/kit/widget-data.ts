// BOUNDARY: widget endpoints answer untyped JSON; this module narrows it into rows and values.
import { QueryEngineValidationError } from "@maple/domain/http"
import {
	collectExpandedVariableRefs,
	collectVariableRefs,
	computeBucketSecondsForWidthRange,
	formatRangeSeconds,
	formatWarehouseDateTime,
	hasUnresolvedVariableRefs,
	interpolateWidgetParams,
	parseWarehouseDateTime,
	MAX_LIST_RANGE_SECONDS,
	planWidgetRequest,
	type VariableValues,
} from "@maple/query-client"
import { displayError } from "@maple/web-data/lib/error-messages"
import { isRequestTimeout, WarehouseDecodeError } from "@maple/web-data/warehouse/effect-utils"
import { getWidgetServerFunction } from "@maple/web-data/warehouse/widget-data-sources"
import {
	dataSourceTransform,
	toWidgetRequest,
	type WidgetDataSourceTransformSchema,
} from "@maple/widgets/dashboard"
import {
	Number as Num,
	Duration,
	Effect,
	Formatter,
	Schedule,
	Schema,
	Array as Arr,
	Record as Rec,
	String as Str,
	Option,
	Ordering,
} from "effect"
import { requestKey } from "@maple/views/data/request-key"

type Transform = typeof WidgetDataSourceTransformSchema.Type

type Row = Readonly<Record<string, unknown>>

/**
 * A widget whose request is planned: its dedupe key, endpoint and resolved params. `shape` is the
 * request without its window, so a re-plan can tell a time-only change from a different query.
 */
export const PlannedRequest = Schema.Struct({
	key: Schema.String,
	shape: Schema.String,
	endpoint: Schema.String,
	params: Schema.Record(Schema.String, Schema.Unknown),
})

export type PlannedRequest = typeof PlannedRequest.Type

/** Why a widget draws no query: the `dataState` derived before any fetch. */
export const WidgetGate = Schema.Union([
	Schema.TaggedStruct("Request", { request: PlannedRequest }),
	Schema.TaggedStruct("Static", {}),
	Schema.TaggedStruct("Config", { title: Schema.String, message: Schema.String }),
	Schema.TaggedStruct("Range", { title: Schema.String, message: Schema.String }),
	Schema.TaggedStruct("Disabled", { message: Schema.String }),
	Schema.TaggedStruct("WaitingOnVariables", {}),
	/** A variable the tile reads has no value to give: its options failed or cannot be queried. */
	Schema.TaggedStruct("VariableUnavailable", { name: Schema.String, message: Schema.String }),
])

export type WidgetGate = typeof WidgetGate.Type

/**
 * The window the tile's rows were read over, for a link out of one: the last answered request's, as
 * a tile keeps its rows while a new window loads.
 */
export const readWindowOf = (gate: WidgetGate | null, answered: PlannedRequest | null) => {
	if (gate?._tag !== "Request") return undefined
	const { startTime, endTime } = (answered ?? gate.request).params
	return typeof startTime === "string" && typeof endTime === "string" ? { startTime, endTime } : undefined
}

export interface PlanInput {
	readonly orgId: string
	readonly dataSource: unknown
	readonly window: { readonly startTime: string; readonly endTime: string } | null
	readonly widgetTimeRange?: Parameters<typeof planWidgetRequest>[0]["widgetTimeRange"]
	/** The clock read a pinned relative range resolves on, so a re-plan between reads keeps its key. */
	readonly clock?: Readonly<{ nowMs: number; snap: boolean }>
	readonly maxDataPoints?: number
	/** The board's variables: their names, and the values resolved so far. */
	readonly variables?: Readonly<{
		names: ReadonlyArray<string>
		values: VariableValues
		/** Variables no value can come from, with why (`unavailableVariables`). */
		unavailable?: Readonly<Record<string, string>>
		/** "All" over failed options: blocks only references outside where clauses (`unexpandableVariables`). */
		unexpandable?: Readonly<Record<string, string>>
	}>
	/** The viewer pulled this list back to the cap (per tile, not persisted). */
	readonly isNarrowed?: boolean
}

/**
 * The width reaches a timeseries query only through the bucket it picks, so the key holds the
 * bucket: a resize that keeps the bucket keeps the key, and refetches nothing.
 */
const keyParamsOf = (params: Readonly<Record<string, unknown>>): Readonly<Record<string, unknown>> => {
	const { maxDataPoints, ...rest } = params
	if (typeof maxDataPoints !== "number") return params
	const startTime = typeof params.startTime === "string" ? params.startTime : undefined
	const endTime = typeof params.endTime === "string" ? params.endTime : undefined
	return {
		...rest,
		autoBucketSeconds: computeBucketSecondsForWidthRange(startTime, endTime, { maxDataPoints }),
	}
}

const encodeParams = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))

/** The list cap as the CTA reads it. */
export const NARROW_RANGE_LABEL = `Show last ${formatRangeSeconds(MAX_LIST_RANGE_SECONDS)}`

export const planWidget = (input: PlanInput): WidgetGate => {
	if (input.dataSource === undefined || input.dataSource === null)
		return { _tag: "Config", title: "Not set up yet", message: "Pick what this widget should show." }
	const request = toWidgetRequest(input.dataSource)
	if (request === null) return { _tag: "Disabled", message: "Unsupported data source" }
	if (request.endpoint === "markdown_static") return { _tag: "Static" }
	const unavailable = input.variables?.unavailable ?? {}
	const unexpandable = input.variables?.unexpandable ?? {}
	const broken = Arr.findFirst(collectVariableRefs(encodeParams(request.params ?? {})), (name) =>
		Rec.has(unavailable, name),
	)
	if (broken._tag === "Some")
		return { _tag: "VariableUnavailable", name: broken.value, message: unavailable[broken.value] ?? "" }
	const unexpanded = Arr.findFirst(collectExpandedVariableRefs(request.params ?? {}), (name) =>
		Rec.has(unexpandable, name),
	)
	if (unexpanded._tag === "Some")
		return {
			_tag: "VariableUnavailable",
			name: unexpanded.value,
			message: unexpandable[unexpanded.value] ?? "",
		}
	// A literal `$service` must never reach the API: wait until every referenced variable resolves.
	if (
		input.variables !== undefined &&
		hasUnresolvedVariableRefs(request.params, input.variables.names, input.variables.values)
	)
		return { _tag: "WaitingOnVariables" }
	if (input.window === null)
		return { _tag: "Disabled", message: "Couldn't resolve the dashboard's time range" }
	const planned = planWidgetRequest({
		request,
		dashboardWindow: input.window,
		...Option.match(Option.fromUndefinedOr(input.widgetTimeRange), {
			onNone: () => undefined,
			onSome: (widgetTimeRange) => ({ widgetTimeRange }),
		}),
		...(input.clock === undefined ? undefined : input.clock),
		...Option.match(Option.fromUndefinedOr(input.maxDataPoints), {
			onNone: () => undefined,
			onSome: (maxDataPoints) => ({ maxDataPoints }),
		}),
		...Option.match(Option.fromUndefinedOr(input.variables), {
			onNone: () => undefined,
			onSome: (variables) => ({ variableValues: variables.values }),
		}),
	})
	// Narrowing re-plans over the capped window, measured from where the tile's window ends.
	const plan =
		input.isNarrowed === true && planned.kind === "request" && planned.exceedsListCap
			? planWidgetRequest({
					request,
					dashboardWindow: {
						startTime: formatWarehouseDateTime(
							Num.subtract(
								parseWarehouseDateTime(planned.window.endTime),
								Num.multiply(MAX_LIST_RANGE_SECONDS, 1000),
							),
						),
						endTime: planned.window.endTime,
					},
					...Option.match(Option.fromUndefinedOr(input.maxDataPoints), {
						onNone: () => undefined,
						onSome: (maxDataPoints) => ({ maxDataPoints }),
					}),
					...Option.match(Option.fromUndefinedOr(input.variables), {
						onNone: () => undefined,
						onSome: (variables) => ({ variableValues: variables.values }),
					}),
				})
			: planned
	if (plan.kind === "disabled") {
		return plan.reason === "metric_not_selected"
			? {
					_tag: "Config",
					title: "No metric selected",
					message: "Pick a metric in the query editor to run this tile.",
				}
			: { _tag: "Disabled", message: "Couldn't resolve this widget's time range" }
	}
	if (getWidgetServerFunction(request.endpoint) === undefined)
		return { _tag: "Disabled", message: `Unknown data source endpoint: ${request.endpoint}` }
	if (plan.exceedsListCap)
		return {
			_tag: "Range",
			title: "Range too wide for this list",
			message: `Lists show individual records, so they cover at most ${formatRangeSeconds(MAX_LIST_RANGE_SECONDS)}. Charts on this dashboard are unaffected.`,
		}
	const params = { ...plan.params }
	return {
		_tag: "Request",
		request: {
			key: requestKey(input.orgId, "widgetData", {
				endpoint: plan.endpoint,
				params: keyParamsOf(params),
			}),
			shape: requestKey(input.orgId, "widgetShape", {
				endpoint: plan.endpoint,
				params:
					input.variables === undefined
						? request.params
						: interpolateWidgetParams(request.params, input.variables.values),
			}),
			endpoint: plan.endpoint,
			params,
		},
	}
}

/** A failed widget fetch as the tile draws it. */
export const WidgetFailure = Schema.Struct({
	title: Schema.NullOr(Schema.String),
	message: Schema.String,
	kind: Schema.Literals(["decode", "runtime", "range", "empty", "config"]),
})

export type WidgetFailure = typeof WidgetFailure.Type

/** The warehouse's own no-data messages (wire strings), read as an empty tile. */
const EXPECTED_EMPTY_MESSAGES = new Set([
	"No query data found in selected time range",
	"No breakdown data found in selected time range",
	"No list data found in selected time range",
	"No successful query results",
	"No enabled queries to run",
])

/** A cell as text: primitives as themselves, objects and arrays as JSON-like text. */
const cellText = (value: unknown): string =>
	typeof value === "string"
		? value
		: typeof value === "number" || typeof value === "boolean" || typeof value === "bigint"
			? String(value)
			: Formatter.format(value)

const messageOf = (error: unknown): string | undefined =>
	typeof error === "object" && error !== null && "message" in error && typeof error.message === "string"
		? error.message
		: undefined

const isValidationError = Schema.is(QueryEngineValidationError)

const isWarehouseDecodeError = Schema.is(WarehouseDecodeError)

const isRangeError = (error: unknown): boolean =>
	isValidationError(error) && /time range too large/i.test(error.message)

const isDecodeError = (error: unknown): boolean => isWarehouseDecodeError(error) || isValidationError(error)

/** The tile's error state for a failed fetch. */
export const toWidgetFailure = (error: unknown): WidgetFailure => {
	const message = messageOf(error)
	if (message === "No enabled queries to run")
		return {
			title: "All queries are turned off",
			message: "Turn on a query in the editor to draw this widget.",
			kind: "config",
		}
	if (message !== undefined && EXPECTED_EMPTY_MESSAGES.has(message))
		return { title: null, message: "No data in this window", kind: "empty" }
	const shown = displayError(error)
	const kind = isRangeError(error) ? "range" : isDecodeError(error) ? "decode" : "runtime"
	return { title: shown.title, message: shown.message, kind }
}

/**
 * Worth asking again: a dropped connection or a failure the backend marks retryable (a 5xx). Not an
 * empty window, a bad query, an unreadable answer or a read past its deadline (retrying a timeout
 * would hold the tile on its skeleton for three deadlines).
 */
export const isTransientWidgetError = (error: unknown): boolean =>
	!EXPECTED_EMPTY_MESSAGES.has(messageOf(error) ?? "") &&
	!isRequestTimeout(error) &&
	!isDecodeError(error) &&
	displayError(error).retryable

/** The endpoint's server function, retried twice on a transient failure. */
export const fetchWidgetData = (endpoint: string, params: Readonly<Record<string, unknown>>) => {
	const serverFn = getWidgetServerFunction(endpoint)
	return serverFn === undefined
		? Effect.fail(new UnknownWidgetEndpointError({ message: `Unknown endpoint: ${endpoint}`, endpoint }))
		: serverFn({ data: params }).pipe(
				Effect.retry({
					times: 2,
					schedule: Schedule.exponential(Duration.millis(500)),
					while: isTransientWidgetError,
				}),
			)
}

export class UnknownWidgetEndpointError extends Schema.TaggedError<UnknownWidgetEndpointError>()(
	"@maple/web/dashboards/UnknownWidgetEndpointError",
	{ message: Schema.String, endpoint: Schema.String },
) {}

/** What a visualization renders: rows, one value, or nothing chartable. */
export type ReadyData =
	| { readonly _tag: "Rows"; readonly rows: ReadonlyArray<Row> }
	| { readonly _tag: "Value"; readonly value: unknown }

const isRow = (value: unknown): value is Row => typeof value === "object" && value !== null

const rowsOf = (value: unknown): ReadonlyArray<Row> | null =>
	Arr.isArray(value) ? Arr.filter(value, isRow) : null

/** The answer's Prometheus-style `warnings` (PromQL tiles): why it is empty, or what it left out. */
export const warningsOf = (raw: unknown): ReadonlyArray<string> =>
	isRow(raw) && Arr.isArray(raw.warnings)
		? Arr.filter(raw.warnings, (warning): warning is string => typeof warning === "string")
		: []

/** A successful answer that carried no rows. */
export const isEmptyEnvelope = (raw: unknown): boolean =>
	isRow(raw) && "data" in raw && Arr.isArray(raw.data) && raw.data.length === 0

/** Boards from the Platform Overview template before 2026-12-25 store the total under the query's column. */
const renamedField = (field: string): string => (field === "totalTraceCount" ? "totalTraces" : field)

const reduce = (rows: ReadonlyArray<Row>, reduceToValue: NonNullable<Transform["reduceToValue"]>): number => {
	const { field: stored, aggregate = "first" } = reduceToValue
	if (rows.length === 0) return 0
	const has = (name: string) =>
		Arr.some(rows, (row) => typeof row[name] === "number" || typeof row[name] === "string")
	const field = has(stored) ? stored : renamedField(stored)
	const hasField = has(field)
	const firstNumeric = Option.map(
		Arr.findFirst(
			// A bucket without a reading has no cell, so the first row may hold none.
			Arr.flatMap(rows, Rec.toEntries),
			([key, value]) => key !== "bucket" && typeof value === "number",
		),
		([key]) => key,
	)
	const resolved = hasField ? field : Option.getOrNull(firstNumeric)
	if (resolved === null && aggregate !== "count") return 0
	// A bucket without a reading is left out, so it neither reads as 0 nor weighs on an average.
	const values = Arr.flatMap(rows, (row) => Arr.map(Arr.fromNullishOr(row[resolved ?? ""]), Number))
	if (values.length === 0 && aggregate !== "count") return 0
	switch (aggregate) {
		case "first":
			return values[0] ?? 0
		case "sum":
			return Arr.reduce(values, 0, (sum, value) => Num.sum(sum, value))
		case "count":
			return rows.length
		case "avg":
			return Num.divideUnsafe(
				Arr.reduce(values, 0, (sum, value) => Num.sum(sum, value)),
				values.length,
			)
		case "max":
			return Num.ReducerMax.combineAll(values)
		case "min":
			return Num.ReducerMin.combineAll(values)
	}
}

const isHidden = (seriesName: string, hidden: ReadonlySet<string>): boolean =>
	Arr.some(
		[...hidden],
		(base) =>
			seriesName === base || Str.startsWith(`${base}: `)(seriesName) || seriesName === `${base} (prev)`,
	)

/** The transform over the unwrapped envelope. */
export const toReadyData = (response: unknown, transform: Transform | undefined): ReadyData => {
	const unwrapped =
		isRow(response) && "data" in response && response.data !== undefined ? response.data : response
	if (transform === undefined || unwrapped === null || unwrapped === undefined)
		return Arr.isArray(unwrapped)
			? { _tag: "Rows", rows: rowsOf(unwrapped) ?? [] }
			: { _tag: "Value", value: unwrapped }
	let rows = rowsOf(unwrapped)
	if (rows === null) {
		if (isRow(unwrapped) && transform.reduceToValue !== undefined) rows = [unwrapped]
		else return { _tag: "Value", value: unwrapped }
	}
	const hiddenBases = transform.hideSeries?.baseNames ?? []
	if (hiddenBases.length > 0) {
		const hidden = new Set(hiddenBases)
		rows = Arr.map(rows, (row) =>
			Rec.fromEntries(
				Arr.filter(Rec.toEntries(row), ([key]) => key === "bucket" || !isHidden(key, hidden)),
			),
		)
	}
	const fieldMap = transform.fieldMap
	if (fieldMap !== undefined)
		rows = Arr.map(rows, (row) => ({
			...row,
			...Rec.fromEntries(Arr.map(Rec.toEntries(fieldMap), ([target, source]) => [target, row[source]])),
		}))
	const sortBy = transform.sortBy
	if (sortBy !== undefined)
		rows = Arr.sort(rows, (a: Row, b: Row) => {
			const aValue = a[sortBy.field] ?? 0
			const bValue = b[sortBy.field] ?? 0
			const cmp = cellText(aValue) === cellText(bValue) ? 0 : aValue < bValue ? -1 : 1
			return sortBy.direction === "desc" ? Ordering.reverse(cmp) : cmp
		})
	if (transform.limit !== undefined && transform.limit > 0) rows = rows.slice(0, transform.limit)
	const flatten = transform.flattenSeries
	if (flatten !== undefined)
		rows = Arr.flatMap(rows, (row) => {
			const series = row.series
			if (!isRow(series)) return []
			const { series: _series, ...rest } = row
			return Arr.map(Rec.toEntries(series), ([key, value]) => ({
				...rest,
				name: key,
				[flatten.valueField]: value,
			}))
		})
	const ratio = transform.computeRatio
	if (ratio !== undefined) {
		const byName = new Map(Arr.map(rows, (row) => [cellText(row.name ?? ""), Number(row.value ?? 0)]))
		const numerator = byName.get(ratio.numeratorName) ?? 0
		const denominator = Arr.reduce(ratio.denominatorNames, 0, (sum, name) =>
			Num.sum(sum, byName.get(name) ?? 0),
		)
		return { _tag: "Value", value: denominator > 0 ? Num.divideUnsafe(numerator, denominator) : 0 }
	}
	if (transform.reduceToValue !== undefined)
		return { _tag: "Value", value: reduce(rows, transform.reduceToValue) }
	return { _tag: "Rows", rows }
}

export { dataSourceTransform }
