/**
 * Server-side implementations of the `route`-kind widget data sources.
 *
 * A `route` data source stores `{ endpoint, params }` — a name and an opaque
 * bag. In the browser that name indexes `serverFunctionMap`, and the function
 * behind it builds a `QuerySpec` and posts it. A shared dashboard's viewer
 * cannot be trusted to do that, so the same names have to resolve to something
 * the *server* can run.
 *
 * Rather than reimplementing those queries, each plan decodes the stored params
 * against the endpoint's existing request schema and runs the existing query
 * definition from `@maple/query-engine/registry` — the same definition, profile
 * and cache policy the authenticated route uses. A shared board and a signed-in
 * board therefore execute byte-identical SQL.
 *
 * Identical SQL was not enough on its own: the browser's server function for
 * each endpoint also *shapes* the rows before the tile sees them (for
 * `service_overview`, `spanCount` becomes a per-second, sampling-corrected
 * `throughput`), and a plan that returned raw rows gave a shared "Traffic" stat
 * 24.4M where the board showed 5.6K. Every plan now ends in the same shaper
 * (`@maple/query-engine` `route-rows.ts`) the browser calls, so what the tile
 * receives is the same object on both hosts.
 *
 * The registry is intentionally a closed allowlist. An endpoint absent from it
 * is not "unimplemented, fall through to something generic" — it is a widget the
 * share surface refuses to render, reported as `ShareUnsupportedWidgetError` and
 * drawn as a muted tile. Adding an entry here is the deliberate act of deciding
 * a widget is safe to serve without a session.
 */
import {
	ErrorsByTypeRequest,
	ErrorsSummaryRequest,
	ListLogsRequest,
	ProductEventsFunnelBreakdownRequest,
	ProductEventsFunnelLeaversRequest,
	ProductEventsFunnelRequest,
	ProductEventsFunnelTimingRequest,
	ProductEventsPathsRequest,
	ServiceOverviewRequest,
	ServiceUsageRequest,
	type TenantContext,
} from "@maple/domain/http"
import {
	DEFAULT_PATHS_BRANCHES,
	DEFAULT_PATHS_DEPTH,
	funnelBreakdownLimit,
	ProductEventsFunnelWidgetParams,
	ProductEventsPathsWidgetParams,
	funnelStepDetails,
	funnelWidgetBreakdownRows,
	funnelWidgetRows,
	funnelWidgetRowsWithDetails,
	type PathsWidgetRow,
} from "@maple/query-model"
import { PRODUCT_EVENTS_FUNNEL_ENDPOINT, PRODUCT_EVENTS_PATHS_ENDPOINT } from "@maple/widgets/dashboard"
import { TELEMETRY_READ_FAMILIES } from "@maple/domain/http/v2"
import { Number as Num, Effect, Schema, Array as Arr, Record as Rec, String as Str, identity } from "effect"
import {
	coerceErrorsByTypeRows,
	coerceErrorsSummary,
	coerceLogRows,
	coerceServiceOverviewRows,
	coerceServiceUsageRows,
	serviceOverviewParams,
	serviceUsagePreviousTotals,
	windowDurationSeconds,
} from "@maple/query-engine"
import {
	Queries,
	productEventsFunnelOpts,
	productEventsPathsOpts,
	type QueryDefinition,
} from "@maple/query-engine/registry"
import { validateFunnelDefinition, validatePathsDefinition } from "@maple/backend-core/queries/query-helpers"
import { makeQueryRunners } from "@maple/backend-core/queries/query-runner"
import type { QueryEngineServiceApi } from "@maple/backend-core/warehouse/QueryEngineService"
import type { WarehouseQueryServiceApi } from "@maple/backend-core/warehouse/WarehouseQueryService"

export interface RouteEndpointContext {
	readonly tenant: TenantContext
	readonly queryEngine: QueryEngineServiceApi
	readonly warehouse: WarehouseQueryServiceApi
	readonly window: { readonly startTime: string; readonly endTime: string }
}

export type TelemetryReadFamily = (typeof TELEMETRY_READ_FAMILIES)[number]

const ALL_FAMILIES: ReadonlyArray<TelemetryReadFamily> = TELEMETRY_READ_FAMILIES

export interface RouteEndpointPlan {
	/** The telemetry families the plan reads, so a scoped key is refused what it could not query. */
	readonly families: ReadonlyArray<TelemetryReadFamily>
	readonly run: (
		params: Record<string, unknown>,
		context: RouteEndpointContext,
	) => Effect.Effect<unknown, unknown>
}

interface RouteEndpointPlanRegistry {
	readonly [endpoint: string]: RouteEndpointPlan
}

/** Own keys only, so a stored endpoint like "constructor" finds no plan instead of `Object`. */
export const routeEndpointPlan = (endpoint: string): RouteEndpointPlan | undefined =>
	Rec.has<string, RouteEndpointPlan>(ROUTE_ENDPOINT_PLANS, endpoint)
		? ROUTE_ENDPOINT_PLANS[endpoint]
		: undefined

/**
 * What a plan hands the tile: the browser's server function's return value for
 * the same endpoint, `{ data, …extras }`. The client unwraps `data` through the
 * one `toReadyData` in `apps/web/src/page/dashboards/kit/widget-data.ts` for both paths.
 * (Renderers do NOT unwrap it themselves: that assumption once left every chart on a shared
 * board holding an object where an array belongs.)
 */
export interface RouteEndpointResponse {
	readonly data: unknown
	readonly [extra: string]: unknown
}

type RouteEndpointRowMapper<Payload, Row> = (
	rows: ReadonlyArray<Row>,
	payload: Payload,
	context: RouteEndpointContext,
) => RouteEndpointResponse

/**
 * Build a plan from a request schema, a registry query definition and the row
 * mapper the browser applies to that definition's rows.
 */
const readModelPlan = <Payload, Row>(
	families: ReadonlyArray<TelemetryReadFamily>,
	payloadSchema: Schema.Codec<Payload, unknown>,
	definition: QueryDefinition<Payload, Row>,
	toResponse: RouteEndpointRowMapper<Payload, Row>,
	readParams: (params: Record<string, unknown>) => Record<string, unknown> = identity,
): RouteEndpointPlan => {
	const decode = Schema.decodeUnknownEffect(payloadSchema)
	return {
		families,
		run: (params, context) =>
			Effect.gen(function* () {
				// Decoding is the boundary check, not a formality: a stored params bag
				// is only as trustworthy as the author who wrote it, and after variable
				// interpolation it contains viewer-influenced strings.
				const payload = yield* decode({
					...readParams(params),
					startTime: context.window.startTime,
					endTime: context.window.endTime,
				})
				const { runQuery } = makeQueryRunners({
					warehouse: context.warehouse,
					queryEngine: context.queryEngine,
				})
				const rows = yield* runQuery(definition, context.tenant, payload)
				return toResponse(rows, payload, context)
			}),
	}
}

const asRows = <Row>(rows: ReadonlyArray<Row>): ReadonlyArray<Record<string, unknown>> =>
	// SAFETY: registry rows are decoded records; the shapers read them field by
	// field with `?? 0` / `String(...)` defaults exactly as the browser does.
	rows as ReadonlyArray<Record<string, unknown>>

const decodeProductEventsFunnel = Schema.decodeUnknownEffect(ProductEventsFunnelRequest)
const decodeProductEventsFunnelBreakdown = Schema.decodeUnknownEffect(ProductEventsFunnelBreakdownRequest)
const decodeProductEventsFunnelWidgetParams = Schema.decodeUnknownEffect(ProductEventsFunnelWidgetParams)
const decodeProductEventsFunnelTiming = Schema.decodeUnknownEffect(ProductEventsFunnelTimingRequest)
const decodeProductEventsFunnelLeavers = Schema.decodeUnknownEffect(ProductEventsFunnelLeaversRequest)
const decodeProductEventsPathsWidgetParams = Schema.decodeUnknownEffect(ProductEventsPathsWidgetParams)
const decodeProductEventsPaths = Schema.decodeUnknownEffect(ProductEventsPathsRequest)

// Error events derive from spans and logs. Product events sit outside the three
// families, so they need all of them.
export const ROUTE_ENDPOINT_PLANS: RouteEndpointPlanRegistry = {
	errors_by_type: readModelPlan(["traces", "logs"], ErrorsByTypeRequest, Queries.errorsByType, (rows) => ({
		data: coerceErrorsByTypeRows(asRows(rows)),
	})),
	// One row, rendered as a scalar object — the browser's `getErrorsSummary`
	// returns `data: summary | null`, never a one-row list.
	errors_summary: readModelPlan(
		["traces", "logs"],
		ErrorsSummaryRequest,
		Queries.errorsSummary,
		(rows) => ({
			data: coerceErrorsSummary(asRows(rows)[0]),
		}),
	),
	service_overview: readModelPlan(
		["traces"],
		ServiceOverviewRequest,
		Queries.serviceOverview,
		(rows, _payload, context) => ({
			data: coerceServiceOverviewRows(
				asRows(rows),
				windowDurationSeconds(context.window.startTime, context.window.endTime),
			),
		}),
		serviceOverviewParams,
	),
	service_usage: readModelPlan(ALL_FAMILIES, ServiceUsageRequest, Queries.serviceUsage, (rows, payload) => {
		const usageRows = asRows(rows)
		if (usageRows.length === 0) return { data: [] }
		const wantsPrevious = payload.previousStartTime != null && payload.previousEndTime != null
		return {
			previousTotals: wantsPrevious ? serviceUsagePreviousTotals(usageRows) : undefined,
			data: coerceServiceUsageRows(usageRows),
		}
	}),
	list_logs: readModelPlan(["logs"], ListLogsRequest, Queries.listLogs, (rows, payload) => {
		const logs = coerceLogRows(asRows(rows))
		const limit = payload.limit
		const last = logs.at(-1)
		const cursor = logs.length === limit && last !== undefined ? last.timestamp : null
		return { data: logs, meta: { limit, cursor } }
	}),
	// The product-event funnel widget. The stored params are the flat
	// `ProductEventsFunnelWidgetParams` bag (`steps`, optional `keyBy` /
	// `windowSeconds` / `breakdownBy`, population filters); the defaults and the
	// `{ name, value[, group] }` row shape match the browser's
	// `getProductEventsFunnelWidget` exactly, so a shared funnel tile draws the
	// same bars as the signed-in one.
	[PRODUCT_EVENTS_FUNNEL_ENDPOINT]: {
		families: ALL_FAMILIES,
		run: (params, context) =>
			Effect.gen(function* () {
				const widgetParams = yield* decodeProductEventsFunnelWidgetParams(params)
				// No steps yet: the empty state, not a 400 from the builder.
				if (widgetParams.steps.length === 0) return { data: [] }
				const { breakdownBy, breakdownLimit, details, ...rest } = widgetParams
				const request = {
					keyBy: "person",
					windowSeconds: Num.multiply(24, 3600),
					...rest,
					startTime: context.window.startTime,
					endTime: context.window.endTime,
				}
				const payload = yield* decodeProductEventsFunnel(request)
				const { runQuery } = makeQueryRunners({
					warehouse: context.warehouse,
					queryEngine: context.queryEngine,
				})
				if (breakdownBy !== undefined) {
					const breakdownPayload = yield* decodeProductEventsFunnelBreakdown({
						...request,
						breakdownBy,
						limit: funnelBreakdownLimit(breakdownLimit),
					})
					yield* validateFunnelDefinition({
						...productEventsFunnelOpts(breakdownPayload),
						breakdownBy: breakdownPayload.breakdownBy,
						limit: breakdownPayload.limit,
					})
					const rows = yield* runQuery(
						Queries.productEventsFunnelBreakdown,
						context.tenant,
						breakdownPayload,
					)
					return {
						data: funnelWidgetBreakdownRows(
							payload.steps,
							Arr.map(rows, (row) => ({
								group: row.group,
								step: row.step,
								count: row.count,
							})),
						),
					}
				}
				yield* validateFunnelDefinition(productEventsFunnelOpts(payload))
				const rows = yield* runQuery(Queries.productEventsFunnel, context.tenant, payload)
				const counts = Arr.map(rows, (row) => ({ step: row.step, count: row.count }))
				// The drop-off view's extras. A one-step funnel has no "between"
				// and no leavers, so it draws with counts alone.
				if (details !== true || payload.steps.length < 2) {
					return { data: funnelWidgetRows(payload.steps, counts) }
				}
				const timingPayload = yield* decodeProductEventsFunnelTiming(request)
				const leaversPayload = yield* decodeProductEventsFunnelLeavers(request)
				const [timing, leavers] = yield* Effect.all(
					[
						runQuery(Queries.productEventsFunnelTiming, context.tenant, timingPayload),
						runQuery(Queries.productEventsFunnelLeavers, context.tenant, leaversPayload),
					],
					{ concurrency: 2 },
				)
				return {
					data: funnelWidgetRowsWithDetails(
						payload.steps,
						counts,
						funnelStepDetails(
							Arr.map(timing, (row) => ({
								step: row.step,
								p50Ms: row.p50Ms,
								p90Ms: row.p90Ms,
								sinceStartP50Ms: row.sinceStartP50Ms,
								sinceStartP90Ms: row.sinceStartP90Ms,
							})),
							Arr.map(leavers, (row) => ({
								step: row.step,
								next: row.next,
								count: row.count,
							})),
						),
					),
				}
			}),
	},
	// The paths widget: the stored `display.paths` definition, flat, with the
	// route's defaults for what is unset — the same defaults the browser's
	// `getProductEventsPathsWidget` applies.
	[PRODUCT_EVENTS_PATHS_ENDPOINT]: {
		families: ALL_FAMILIES,
		run: (params, context) =>
			Effect.gen(function* () {
				const widgetParams = yield* decodeProductEventsPathsWidgetParams(params)
				// No anchor yet (the preset tile, a widget mid-edit): the empty state,
				// not a 400 from the builder — the same guard the browser's server
				// function applies.
				const anchorName =
					widgetParams.anchor.kind === "event"
						? widgetParams.anchor.eventName
						: widgetParams.anchor.pagePath
				if (Str.trim(anchorName) === "") return { data: [] }
				const payload = yield* decodeProductEventsPaths({
					direction: "after",
					depth: DEFAULT_PATHS_DEPTH,
					branches: DEFAULT_PATHS_BRANCHES,
					keyBy: "person",
					windowSeconds: Num.multiply(24, 3600),
					...widgetParams,
					startTime: context.window.startTime,
					endTime: context.window.endTime,
				})
				yield* validatePathsDefinition(productEventsPathsOpts(payload))
				const { runQuery } = makeQueryRunners({
					warehouse: context.warehouse,
					queryEngine: context.queryEngine,
				})
				const rows = yield* runQuery(Queries.productEventsPaths, context.tenant, payload)
				const data: ReadonlyArray<PathsWidgetRow> = Arr.map(rows, (row) => ({
					hop: row.hop,
					fromNode: row.fromNode,
					toNode: row.toNode,
					count: row.count,
				}))
				return { data }
			}),
	},
}
