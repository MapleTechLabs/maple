/**
 * Server-side widget data.
 *
 * Turns "this widget, over this window, with these variable values" into rows,
 * building the query **from the stored dashboard document** rather than from
 * anything the caller supplied.
 *
 * That inversion is the whole point. In the browser, a widget's query is
 * compiled client-side and posted as a `QuerySpec` — fine when the caller is
 * already an authenticated member of the org, since they could issue the query
 * directly anyway. A share link is different: it is a credential anyone may
 * hold, so accepting a query from its holder would turn the link into a full
 * read credential for the org's warehouse. Here the caller names a widget; the
 * server decides what that widget means.
 *
 * What a caller may still choose — because a viewer is allowed to change them —
 * is the time window and the dashboard variable values. Both are bounded before
 * anything executes: `resolveShareWindow` for the window, and the variable
 * checks in `share-variables.ts` for the values.
 *
 * From there the request is built by the same two functions the signed-in
 * browser runs — `toWidgetRequest` to lower the stored source, then
 * `planWidgetRequest` for the window (a pinned tile beats the board), the time
 * macros, the variables and the fetch strategy — and executed by the same
 * runners. This service adds nothing of its own to the query; it only decides
 * *which* widget the caller may ask about and confines a list scan to the cap.
 * That is what makes a shared board show the numbers the board shows.
 */
import {
	type DashboardDocument,
	type DashboardVariable,
	OrgId,
	ShareRangeInvalidError,
	ShareUnsupportedWidgetError,
	ShareVariableInvalidError,
	ShareWidgetExecutionError,
	ShareWidgetNotFoundError,
	type ShareWidgetDataOutcome,
	UserId,
	type TenantContext,
} from "@maple/domain/http"
import { QuerySetSchema } from "@maple/query-model"
import {
	MAX_LIST_RANGE_SECONDS,
	collectWhereClauses,
	computeBucketSecondsForRange,
	dashboardVariableOptionsFromResult,
	dashboardVariableOptionsQuery,
	formatWarehouseDateTime,
	parseWarehouseDateTime,
	planWidgetRequest,
	rawSqlRowsForDisplay,
	type PlannedWidgetRequest,
	type VariableValues,
} from "@maple/query-engine"
import { QueryEngineExecuteRequest } from "@maple/domain/query-engine"
import { QuerySetNoDataError, fallbackStrategyFromWire, runQuerySet } from "@maple/query-engine/query-set"
import { makeExecuteRawSql } from "@maple/query-engine/runtime"
import type { WarehouseExecutionError } from "@maple/query-engine/execution"
import type { RawSqlValidationError } from "@maple/domain/http"
import * as Policy from "@maple/domain/policy"
import { Number as Num, Context, Effect, Layer, Option, Schema, Array as Arr, Record as Rec } from "effect"
import { QueryEngineService } from "@maple/backend-core/warehouse/QueryEngineService"
import { WarehouseQueryService } from "@maple/backend-core/warehouse/WarehouseQueryService"
import { makeServerQuerySetExecutor } from "./server-query-set-executor"
import type { RouteEndpointContext } from "./route-endpoint-plans"
import { resolveShareVariables } from "./share-variables"
import { resolveShareWindow } from "./share-window"
import {
	readPathFamilies,
	sourceReadFamilies,
	type TelemetryReadFamily,
	type WidgetReadPath,
	widgetReadPath,
} from "./widget-read-families"
import { systemTenant } from "@maple/backend-core/auth/system-tenant"
import { PromqlQueryService } from "@maple/backend-core/promql/PromqlQueryService"

// Shares and the API's widget data read both land here, so the wording names neither.
const UNSUPPORTED_WIDGET_MESSAGE = "This widget type can't be read outside the dashboard yet."
const EXECUTION_FAILED_MESSAGE = "This widget couldn't be loaded. Try again shortly."

/**
 * A widget's query ran and failed.
 *
 * Logs the cause before mapping. Without this the share surface was the one
 * place in the API where a warehouse failure vanished entirely — the tile said
 * "not available in shared views" and nothing on the server recorded why, so a
 * broken shared board looked identical to a deliberately unsupported one.
 */
const executionFailed = (widgetId: string, kind: string) => (cause: unknown) =>
	Effect.logError("shared widget data failed", cause).pipe(
		Effect.annotateLogs({ "maple.widget.id": widgetId, "maple.widget.kind": kind }),
		Effect.andThen(
			Effect.fail(new ShareWidgetExecutionError({ message: EXECUTION_FAILED_MESSAGE, widgetId })),
		),
	)

/**
 * Route both failures and defects for one widget into the per-widget envelope.
 *
 * Defects included, deliberately. "One broken tile must not blank its
 * neighbours" is this endpoint's design property, and a defect — a driver
 * throwing on an unexpected row shape, say — blanks the entire batch with a 500
 * if it escapes, which is precisely the outcome the envelope exists to prevent.
 * Interruption still propagates: `catch` and `catchDefect` leave it alone, which
 * is why neither is `catchCause`.
 */
const asWidgetOutcomeFailure =
	(widgetId: string, kind: string) =>
	<A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, ShareWidgetExecutionError, R> =>
		effect.pipe(
			Effect.catch(executionFailed(widgetId, kind)),
			Effect.catchDefect(executionFailed(widgetId, kind)),
		)

const decodeUserIdSync = Schema.decodeUnknownSync(UserId)
const encodeJsonSync = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))

/**
 * The identity a shared dashboard's queries execute under.
 *
 * A system tenant, not a bypass: `validateTenantScope` still refuses any
 * compiled query that lacks a top-level `OrgId` predicate, so this widens
 * nothing — it only supplies the org whose data the share points at, for a
 * viewer who has no account of their own.
 */
export const shareViewerTenant = (orgId: OrgId): TenantContext =>
	systemTenant(orgId, decodeUserIdSync("system-share-viewer"))

export interface ResolvedWindow {
	readonly startTime: string
	readonly endTime: string
}

export interface WidgetDataRequest {
	readonly widgetId: string
	/** Which data source on the widget — the tile itself, or its sparkline. */
	readonly source: "primary" | "sparkline"
	/**
	 * The tile's rendered width in points, as the signed-in board sends. Handed
	 * to `planWidgetRequest`, which attaches it to timeseries requests only.
	 */
	readonly maxDataPoints?: number
}

export interface WidgetDataOutcome {
	readonly widgetId: string
	readonly source: WidgetDataRequest["source"]
	readonly data: unknown
	/**
	 * Set when the requested window was wider than the widget's shape allows and
	 * the server narrowed it. The tile says "showing the last N days" rather than
	 * silently displaying a different window than the picker shows.
	 */
	readonly narrowedToSeconds?: number
}

/** Every widget on a document, including those nested in sections and tabs. */
const findWidget = (document: DashboardDocument, widgetId: string) =>
	Arr.findFirst(document.widgets, (widget) => widget.id === widgetId)

/** The data source a request reads: the widget's own, or its sparkline's. */
const requestDataSource = (document: DashboardDocument, request: WidgetDataRequest) =>
	Option.match(findWidget(document, request.widgetId), {
		onNone: () => undefined,
		onSome: (widget) =>
			request.source === "sparkline" ? widget.display?.sparkline?.dataSource : widget.dataSource,
	})

/** The families a read path requires that the caller may not read, empty when it may read them all. */
const unreadableFamilies = (
	path: WidgetReadPath,
	canRead: (family: TelemetryReadFamily) => boolean,
): ReadonlyArray<TelemetryReadFamily> => Arr.filter(readPathFamilies(path), (family) => !canRead(family))

const scopeNotAllowedMessage = (missing: ReadonlyArray<TelemetryReadFamily>) =>
	`This widget requires the ${Arr.join(
		Arr.map(missing, (family) => `"${family}:read"`),
		", ",
	)} scope${missing.length === 1 ? "" : "s"}.`

/** Widgets of one batch resolved at once; each is its own warehouse query. */
const WIDGET_BATCH_CONCURRENCY = 4

/**
 * The interpolated query-set params, read back as typed values.
 *
 * `planWidgetRequest` returns an untyped bag (interpolation rebuilds every
 * object), so this is the boundary check — the same one the browser's
 * `getQueryBuilderTimeseries` performs on the identical payload before running
 * the same runner.
 */
const PlannedQuerySetParams = Schema.Struct({
	...QuerySetSchema.fields,
	defaultLimit: Schema.optionalKey(Schema.Number),
	limit: Schema.optionalKey(Schema.Number),
	columns: Schema.optionalKey(Schema.Array(Schema.String)),
	strategy: Schema.optionalKey(
		Schema.Struct({
			enableEmptyRangeFallback: Schema.optionalKey(Schema.Boolean),
			fallbackWindowSeconds: Schema.optionalKey(Schema.Array(Schema.Number)),
			maxFallbackRangeSeconds: Schema.optionalKey(Schema.Number),
		}),
	),
	maxDataPoints: Schema.optionalKey(Schema.Number),
})
const decodePlannedQuerySet = Schema.decodeUnknownEffect(PlannedQuerySetParams)

const PlannedRawSqlParams = Schema.Struct({
	sql: Schema.String,
	displayType: Schema.optionalKey(Schema.String),
	granularitySeconds: Schema.optionalKey(Schema.Number),
})
const decodePlannedRawSql = Schema.decodeUnknownEffect(PlannedRawSqlParams)

const PlannedPromqlParams = Schema.Struct({
	promql: Schema.String,
	legendFormat: Schema.optionalKey(Schema.String),
	minStepSeconds: Schema.optionalKey(Schema.Number),
	displayType: Schema.optionalKey(Schema.String),
	maxDataPoints: Schema.optionalKey(Schema.Number),
})
const decodePlannedPromql = Schema.decodeUnknownEffect(PlannedPromqlParams)
const isShareWidgetExecutionError = Schema.is(ShareWidgetExecutionError)
const isQuerySetNoDataError = Schema.is(QuerySetNoDataError)

/** The list cap applied to a window that exceeds it: last `MAX_LIST_RANGE_SECONDS` up to its end. */
const narrowToListCap = (window: ResolvedWindow): ResolvedWindow => ({
	startTime: formatWarehouseDateTime(
		Num.subtract(parseWarehouseDateTime(window.endTime), Num.multiply(MAX_LIST_RANGE_SECONDS, 1000)),
	),
	endTime: window.endTime,
})

export interface DashboardWidgetDataServiceApi {
	/**
	 * The option lists of the document's `query` variables over a window — the
	 * same facet / attribute-value queries the signed-in provider runs, so the
	 * share's "first option" and "All" expansion are the board's. A source that
	 * fails to list resolves to no options, as it does in the browser. A variable
	 * whose source the caller may not read is not listed: its options are telemetry.
	 */
	readonly variableOptions: (
		orgId: OrgId,
		definitions: ReadonlyArray<DashboardVariable>,
		window: ResolvedWindow,
		canRead: (family: TelemetryReadFamily) => boolean,
	) => Effect.Effect<Readonly<Record<string, ReadonlyArray<string>>>>
	readonly resolve: (
		orgId: OrgId,
		document: DashboardDocument,
		request: WidgetDataRequest,
		window: ResolvedWindow,
		variableValues: VariableValues,
	) => Effect.Effect<
		WidgetDataOutcome,
		ShareWidgetNotFoundError | ShareUnsupportedWidgetError | ShareWidgetExecutionError
	>
	/**
	 * A batch of widgets over one requested window: bounds the window, resolves
	 * the variable ladder, then one outcome per request. Shared by the share
	 * page and the signed-in `widget_data` route.
	 */
	readonly resolveBatch: (
		orgId: OrgId,
		document: DashboardDocument,
		input: WidgetDataBatchInput,
	) => Effect.Effect<WidgetDataBatchResult, ShareRangeInvalidError | ShareVariableInvalidError>
}

export interface WidgetDataBatchInput {
	readonly requests: ReadonlyArray<WidgetDataRequest>
	/** The caller's window, still unvalidated; `resolveShareWindow` bounds it. */
	readonly window: ResolvedWindow
	readonly variableValues: Readonly<Record<string, string>>
	/** A widget-scoped share answers for this widget and nothing else. */
	readonly onlyWidgetId?: string
	/**
	 * Whether the caller may read a telemetry family. Required so every caller decides: every
	 * widget runs as the org, and a widget whose families the caller cannot read is refused.
	 */
	readonly canRead: (family: TelemetryReadFamily) => boolean
	/** Whether the caller may run a raw SQL widget (`query:sql`). Required for the same reason. */
	readonly canRunRawSql: boolean
}

export interface WidgetDataBatchResult {
	readonly results: ReadonlyArray<ShareWidgetDataOutcome>
	/** The value each variable resolved to (`$__all` for All), for title interpolation. */
	readonly variables: Readonly<Record<string, string>>
}

const WIDGET_NOT_ON_DASHBOARD = "That widget is not on this dashboard."

/** Every where-clause the board could interpolate a variable into: data sources, sparklines, list displays. */
const boardWhereClauses = (document: DashboardDocument): ReadonlyArray<string> =>
	Arr.flatMap(document.widgets, (widget) =>
		collectWhereClauses({ dataSource: widget.dataSource, display: widget.display }),
	)

export class DashboardWidgetDataService extends Context.Service<
	DashboardWidgetDataService,
	DashboardWidgetDataServiceApi
>()("@maple/backend/services/DashboardWidgetDataService", {
	make: Effect.gen(function* () {
		const queryEngine = yield* QueryEngineService
		const warehouse = yield* WarehouseQueryService
		const promql = yield* PromqlQueryService

		const resolve = Effect.fn("DashboardWidgetDataService.resolve")(function* (
			orgId: OrgId,
			document: DashboardDocument,
			request: WidgetDataRequest,
			window: ResolvedWindow,
			variableValues: VariableValues,
		) {
			yield* Effect.annotateCurrentSpan({
				orgId,
				"maple.dashboard.id": document.id,
				"maple.widget.id": request.widgetId,
				"maple.widget.source": request.source,
			})

			const found = findWidget(document, request.widgetId)
			if (Option.isNone(found)) {
				return yield* new ShareWidgetNotFoundError({
					message: "That widget is not on this dashboard.",
					widgetId: request.widgetId,
				})
			}
			const widget = found.value

			const dataSource =
				request.source === "sparkline" ? widget.display?.sparkline?.dataSource : widget.dataSource
			if (dataSource === undefined) {
				return yield* new ShareWidgetNotFoundError({
					message: "That widget is not on this dashboard.",
					widgetId: request.widgetId,
				})
			}

			const tenant = shareViewerTenant(orgId)

			// A markdown/static tile has nothing to fetch. It is a success with no
			// data, not an unsupported widget — the renderer draws it from the
			// document alone.
			const path = widgetReadPath(dataSource)
			if (path._tag === "Static") {
				return {
					widgetId: request.widgetId,
					source: request.source,
					data: null,
				} satisfies WidgetDataOutcome
			}
			if (path._tag === "Unservable") {
				return yield* new ShareUnsupportedWidgetError({
					message: UNSUPPORTED_WIDGET_MESSAGE,
					widgetId: request.widgetId,
					kind: path.request.endpoint,
				})
			}
			const lowered = path.request

			// The signed-in browser's exact planning pass. A pinned tile
			// (`widget.timeRange`) resolves against the same clock and snap grid
			// the browser uses; the batch window is the fallback, not the rule.
			const plan = planWidgetRequest({
				request: lowered,
				dashboardWindow: window,
				...Option.match(Option.fromUndefinedOr(widget.timeRange), {
					onNone: () => undefined,
					onSome: (timeRange) => ({ widgetTimeRange: timeRange }),
				}),
				variableValues,
				...Option.match(Option.fromUndefinedOr(request.maxDataPoints), {
					onNone: () => undefined,
					onSome: (maxDataPoints) => ({ maxDataPoints }),
				}),
			})
			if (plan.kind === "disabled") {
				return yield* new ShareWidgetExecutionError({
					message:
						plan.reason === "metric_not_selected"
							? "This widget has no metric selected."
							: "This widget's own time range couldn't be resolved.",
					widgetId: request.widgetId,
				})
			}

			// A pinned range is the author's, not the viewer's, but it still has to
			// respect the share ceiling — a 90-day tile is refused here for the same
			// reason a 90-day batch window is refused at the route.
			if (widget.timeRange !== undefined) {
				yield* resolveShareWindow(plan.window).pipe(
					Effect.mapError(
						(error) =>
							new ShareWidgetExecutionError({
								message: error.message,
								widgetId: request.widgetId,
							}),
					),
				)
			}

			// Clamp before executing. A list-shaped tile scans raw rows, so a viewer
			// dragging the picker to 30 days would otherwise issue a scan the signed-in
			// UI refuses. The authed app offers an opt-in "narrow" button; a chrome-less
			// viewer has nowhere to put one, so the server narrows and says so — by
			// re-planning over the capped window, exactly what that button does.
			const executed: PlannedWidgetRequest = plan.exceedsListCap
				? (() => {
						const narrowed = planWidgetRequest({
							request: lowered,
							dashboardWindow: narrowToListCap(plan.window),
							variableValues,
							...Option.match(Option.fromUndefinedOr(request.maxDataPoints), {
								onNone: () => undefined,
								onSome: (maxDataPoints) => ({ maxDataPoints }),
							}),
						})
						return narrowed.kind === "request" ? narrowed : plan
					})()
				: plan
			const narrowedFields = plan.exceedsListCap
				? { narrowedToSeconds: MAX_LIST_RANGE_SECONDS }
				: undefined
			const outcome = (data: unknown): WidgetDataOutcome => ({
				widgetId: request.widgetId,
				source: request.source,
				data,
				...narrowedFields,
			})

			// `{ data: rows }` in every branch — the envelope the browser's server
			// functions return, which the shared `toReadyData` unwraps on
			// the client for both paths alike.
			// Branches on the same path the scope gate classified, never on the stored shape.
			if (path._tag === "QuerySet") {
				const rows = yield* Effect.gen(function* () {
					const params = yield* decodePlannedQuerySet(executed.params)
					// @effect-diagnostics-next-line anyUnknownInErrorContext:off -- the shared server executor is QuerySetExecutor<unknown>; asWidgetOutcomeFailure catches it all
					const result = yield* runQuerySet(makeServerQuerySetExecutor(tenant, queryEngine), {
						querySet: {
							queries: params.queries,
							...Option.match(Option.fromUndefinedOr(params.formulas), {
								onNone: () => undefined,
								onSome: (formulas) => ({ formulas }),
							}),
							...Option.match(Option.fromUndefinedOr(params.comparison), {
								onNone: () => undefined,
								onSome: (comparison) => ({ comparison }),
							}),
						},
						resultShape: path.querySet.resultShape,
						startTime: executed.window.startTime,
						endTime: executed.window.endTime,
						...Option.match(Option.fromUndefinedOr(params.defaultLimit), {
							onNone: () => undefined,
							onSome: (defaultLimit) => ({ defaultLimit }),
						}),
						...Option.match(Option.fromUndefinedOr(params.limit), {
							onNone: () => undefined,
							onSome: (limit) => ({ limit }),
						}),
						...Option.match(Option.fromUndefinedOr(params.columns), {
							onNone: () => undefined,
							onSome: (columns) => ({ columns }),
						}),
						fallback: fallbackStrategyFromWire(params.strategy),
						...Option.match(Option.fromUndefinedOr(params.maxDataPoints), {
							onNone: () => undefined,
							onSome: (maxDataPoints) => ({ maxDataPoints }),
						}),
					})
					return result.rows
				}).pipe(
					// Every query ran and matched nothing: an empty tile, as on the board. `details`
					// names a query that failed, and stays a failure.
					Effect.catchIf(
						(error) => isQuerySetNoDataError(error) && error.details.length === 0,
						() => Effect.succeed([]),
					),
					// A query set that fails still rides inside the batch — one broken
					// tile on a shared board must not blank its neighbours — but as a
					// retryable failure, not as "unsupported". The query set is supported;
					// this run of it did not work.
					asWidgetOutcomeFailure(request.widgetId, "query"),
				)
				return outcome({ data: rows })
			}

			if (path._tag === "RawSql") {
				// The SQL is the dashboard author's, never the viewer's — it comes off
				// the stored document and no share payload can influence it beyond
				// the variable values, which the planner interpolated as escaped SQL
				// literals. It still goes through `makeExecuteRawSql`, the same
				// macro-expanding, org-filter-enforcing path the signed-in route uses,
				// with the same `$__interval_s` policy and the same time-series
				// reshaping, so the tile is byte-identical to the board's.
				const rows = yield* Effect.gen(function* () {
					const params = yield* decodePlannedRawSql(executed.params)
					const executeRawSql = makeExecuteRawSql<
						TenantContext,
						WarehouseExecutionError | RawSqlValidationError
					>(warehouse)
					const result = yield* executeRawSql(tenant, {
						sql: params.sql,
						orgId: tenant.orgId,
						startTime: executed.window.startTime,
						endTime: executed.window.endTime,
						granularitySeconds:
							params.granularitySeconds ??
							computeBucketSecondsForRange(
								executed.window.startTime,
								executed.window.endTime,
								"rawSql",
							),
						workload: "interactive",
						context: "rawSql",
					})
					return rawSqlRowsForDisplay(result.rows, params.displayType)
				}).pipe(asWidgetOutcomeFailure(request.widgetId, "raw_sql"))
				return outcome({ data: rows })
			}

			if (path._tag === "Promql") {
				// The author's PromQL, variables already filled by the planner. A query that does
				// not parse or cannot run says why, so the tile shows the parser's message.
				const { rows, warnings } = yield* Effect.gen(function* () {
					const params = yield* decodePlannedPromql(executed.params)
					const result = yield* promql.widget(tenant, {
						query: params.promql,
						startTime: executed.window.startTime,
						endTime: executed.window.endTime,
						...Option.match(Option.fromUndefinedOr(params.legendFormat), {
							onNone: () => undefined,
							onSome: (legendFormat) => ({ legendFormat }),
						}),
						...Option.match(Option.fromUndefinedOr(params.minStepSeconds), {
							onNone: () => undefined,
							onSome: (minStepSeconds) => ({ minStepSeconds }),
						}),
						...Option.match(Option.fromUndefinedOr(params.maxDataPoints), {
							onNone: () => undefined,
							onSome: (maxDataPoints) => ({ maxDataPoints }),
						}),
						...Option.match(Option.fromUndefinedOr(params.displayType), {
							onNone: () => undefined,
							onSome: (displayType) => ({ displayType }),
						}),
					})
					return { rows: result.rows, warnings: result.warnings }
				}).pipe(
					Effect.catchTags({
						"@maple/backend/promql/PromqlBadQueryError": (error) =>
							Effect.fail(
								new ShareWidgetExecutionError({
									message: `Invalid PromQL: ${error.message}`,
									widgetId: request.widgetId,
								}),
							),
						"@maple/backend/promql/PromqlExecutionError": (error) =>
							Effect.fail(
								new ShareWidgetExecutionError({
									message: error.message,
									widgetId: request.widgetId,
								}),
							),
					}),
					Effect.catchIf(
						(error) => !isShareWidgetExecutionError(error),
						executionFailed(request.widgetId, "promql"),
					),
					Effect.catchDefect(executionFailed(request.widgetId, "promql")),
				)
				// The tile shows these hints in its empty state, or as a header warning beside data.
				return outcome(warnings.length === 0 ? { data: rows } : { data: rows, warnings })
			}

			const context: RouteEndpointContext = {
				tenant,
				queryEngine,
				warehouse,
				window: executed.window,
			}

			// A route with no plan was refused as unsupported above; a plan that fails is a run that failed.
			// @effect-diagnostics-next-line anyUnknownInErrorContext:off -- RouteEndpointPlan.run is typed Effect<unknown, unknown>; asWidgetOutcomeFailure catches it all
			const data = yield* path.plan
				.run(executed.params, context)
				.pipe(asWidgetOutcomeFailure(request.widgetId, executed.endpoint))

			return outcome(data)
		})

		const variableOptions = Effect.fn("DashboardWidgetDataService.variableOptions")(function* (
			orgId: OrgId,
			definitions: ReadonlyArray<DashboardVariable>,
			window: ResolvedWindow,
			canRead: (family: TelemetryReadFamily) => boolean,
		) {
			const tenant = shareViewerTenant(orgId)
			// Several variables sharing a source share one query, as the browser's
			// atom family dedupes them by input.
			const byQuery = new Map<
				string,
				{ query: NonNullable<ReturnType<typeof dashboardVariableOptionsQuery>>; names: string[] }
			>()
			for (const definition of definitions) {
				const query = dashboardVariableOptionsQuery(definition)
				// Unlisted, the variable falls back to free text, so a value is never checked against rows.
				if (query === null || !Arr.every(sourceReadFamilies(query.source), canRead)) continue
				const key = encodeJsonSync(query)
				const entry = byQuery.get(key) ?? { query, names: [] }
				entry.names.push(definition.name)
				byQuery.set(key, entry)
			}

			const listed = yield* Effect.forEach(
				[...byQuery.values()],
				({ query, names }) =>
					queryEngine
						.execute(
							tenant,
							new QueryEngineExecuteRequest({
								startTime: window.startTime,
								endTime: window.endTime,
								query,
							}),
						)
						.pipe(
							Effect.map((response) =>
								dashboardVariableOptionsFromResult(query, response.result),
							),
							Effect.tapError((cause) =>
								Effect.logWarning("shared dashboard variable options failed", cause).pipe(
									Effect.annotateLogs({ "maple.variable.names": Arr.join(names, ",") }),
								),
							),
							// No options is a state the browser reaches too (a failed
							// facet fetch); the ladder then falls through to "" as it
							// does there. Never fail the batch over a dropdown.
							Effect.orElseSucceed((): string[] => []),
							Effect.catchDefect(() => Effect.succeed<string[]>([])),
							Effect.map((options) => ({ names, options })),
						),
				{ concurrency: 4 },
			)

			const byName: Record<string, ReadonlyArray<string>> = {}
			for (const { names, options } of listed) {
				for (const name of names) byName[name] = options
			}
			return byName
		})

		const failed = (
			widgetId: string,
			reason: "unsupported" | "not_found" | "failed",
			message: string,
		): ShareWidgetDataOutcome => ({ widgetId, ok: false, reason, message })

		const resolveBatch = Effect.fn("DashboardWidgetDataService.resolveBatch")(function* (
			orgId: OrgId,
			document: DashboardDocument,
			input: WidgetDataBatchInput,
		) {
			const window = yield* resolveShareWindow(input.window)

			// Query-variable options are listed over the same window, so the board's
			// ladder (selection, default, All, first option) resolves as it does there.
			const definitions = document.variables ?? []
			const queryOptions = yield* variableOptions(orgId, definitions, window, input.canRead)
			const variableValues = yield* resolveShareVariables(
				definitions,
				input.variableValues,
				queryOptions,
				boardWhereClauses(document),
			)

			const results = yield* Effect.forEach(
				input.requests,
				(request) => {
					if (input.onlyWidgetId !== undefined && request.widgetId !== input.onlyWidgetId) {
						return Effect.succeed(failed(request.widgetId, "not_found", WIDGET_NOT_ON_DASHBOARD))
					}
					const dataSource = requestDataSource(document, request)
					const path = widgetReadPath(dataSource)
					const missing = unreadableFamilies(path, input.canRead)
					if (missing.length > 0) {
						return Effect.succeed(
							failed(request.widgetId, "unsupported", scopeNotAllowedMessage(missing)),
						)
					}
					if (!input.canRunRawSql && path._tag === "RawSql") {
						return Effect.succeed(
							failed(request.widgetId, "unsupported", Policy.denialFor("query:sql").message),
						)
					}
					return resolve(orgId, document, request, window, variableValues).pipe(
						Effect.map(({ data, narrowedToSeconds }): ShareWidgetDataOutcome =>
							narrowedToSeconds === undefined
								? { widgetId: request.widgetId, ok: true, data }
								: { widgetId: request.widgetId, ok: true, data, narrowedToSeconds },
						),
						// Per-widget failures ride inside the batch: one tile that cannot
						// be served must not blank its neighbours. `failed` is retryable.
						Effect.catchTags({
							"@maple/http/errors/ShareWidgetNotFoundError": (error) =>
								Effect.succeed(failed(request.widgetId, "not_found", error.message)),
							"@maple/http/errors/ShareUnsupportedWidgetError": (error) =>
								Effect.succeed(failed(request.widgetId, "unsupported", error.message)),
							"@maple/http/errors/ShareWidgetExecutionError": (error) =>
								Effect.succeed(failed(request.widgetId, "failed", error.message)),
						}),
					)
				},
				{ concurrency: WIDGET_BATCH_CONCURRENCY },
			)

			const variables = Rec.fromEntries(
				Arr.flatMap(Rec.toEntries(variableValues), ([name, resolved]): Array<[string, string]> =>
					resolved === undefined ? [] : [[name, resolved.value]],
				),
			)
			return { results, variables } satisfies WidgetDataBatchResult
		})

		return { variableOptions, resolve, resolveBatch } satisfies DashboardWidgetDataServiceApi
	}),
}) {
	static readonly layer = Layer.effect(this, this.make).pipe(
		Layer.provide(
			Layer.mergeAll(WarehouseQueryService.layer, QueryEngineService.layer, PromqlQueryService.layer),
		),
	)
}

export type { DashboardVariable }
