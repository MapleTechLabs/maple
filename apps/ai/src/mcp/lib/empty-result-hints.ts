import { Effect, Schema, Array as Arr, Option } from "effect"
import { QueryEngineService } from "@maple/backend-core/warehouse/QueryEngineService"
import { exploreAttributeKeys } from "@maple/query-engine/observability"
import { QueryEngineExecuteRequest, QuerySpec } from "@maple/domain/query-engine"
import { queryWarehouse, withTenantExecutor } from "./query-warehouse"
import { CurrentMcpTenant } from "../tenant"
import { missingFilterHints, type KnownValues, type RequestedFilters } from "./filter-suggestions"

// services_facets caps each facet at 50 rows; logs_facets caps services at 200 and environments at 100.
const FACET_CAP = 50
const LOGS_SERVICE_FACET_CAP = 200
const LOGS_ENV_FACET_CAP = 100
const decodeQuerySpec = Schema.decodeUnknownEffect(QuerySpec)

interface Window {
	readonly startTime: string
	readonly endTime: string
}

interface FacetRow {
	readonly facetType: string
	readonly name: string
}

interface LogFacetRow {
	readonly facetType: string
	readonly serviceName: string
	readonly deploymentEnv: string
}

const logFacets = (window: Window) =>
	queryWarehouse<LogFacetRow>("logs_facets", {
		start_time: window.startTime,
		end_time: window.endTime,
	}).pipe(
		Effect.map(({ data }): KnownValues => {
			const services = Arr.filter(
				Arr.map(
					Arr.filter(data, (r) => r.facetType === "service"),
					(r) => r.serviceName,
				),
				(name) => name !== "",
			)
			const environments = Arr.filter(
				Arr.map(
					Arr.filter(data, (r) => r.facetType === "deploymentEnv"),
					(r) => r.deploymentEnv,
				),
				(name) => name !== "",
			)
			return {
				signal: "logs",
				services,
				servicesComplete: services.length < LOGS_SERVICE_FACET_CAP,
				environments,
				environmentsComplete: environments.length < LOGS_ENV_FACET_CAP,
			}
		}),
	)

const facets = (window: Window) =>
	queryWarehouse<FacetRow>("services_facets", {
		start_time: window.startTime,
		end_time: window.endTime,
	}).pipe(
		Effect.map(({ data }): KnownValues => {
			const of = (type: string) =>
				Arr.map(
					Arr.filter(data, (r) => r.facetType === type),
					(r) => r.name,
				)
			const services = of("service")
			const environments = of("environment")
			return {
				signal: "traces",
				services,
				servicesComplete: services.length < FACET_CAP,
				environments,
				environmentsComplete: environments.length < FACET_CAP,
			}
		}),
	)

const attributeKeys = (window: Window, service: string | undefined) =>
	Effect.forEach(["span", "resource"] as const, (scope) =>
		withTenantExecutor(
			exploreAttributeKeys({
				source: "traces",
				scope,
				...Option.match(Option.fromUndefinedOr(service), {
					onNone: () => undefined,
					onSome: (service) => ({ service }),
				}),
				timeRange: window,
				limit: 500,
			}),
		),
	).pipe(Effect.map((lists): KnownValues => ({ attributeKeys: Arr.map(lists.flat(), (k) => k.key) })))

const spanNames = (window: Window, service: string | undefined) =>
	Effect.gen(function* () {
		const query = yield* decodeQuerySpec({
			kind: "breakdown",
			source: "traces",
			metric: "count",
			groupBy: "span_name",
			limit: 100,
			...Option.match(Option.fromUndefinedOr(service), {
				onNone: () => undefined,
				onSome: (service) => ({ filters: { serviceName: service } }),
			}),
		})
		const tenant = yield* CurrentMcpTenant
		const engine = yield* QueryEngineService
		const response = yield* engine.execute(tenant, new QueryEngineExecuteRequest({ ...window, query }))
		const names = response.result.kind === "breakdown" ? Arr.map(response.result.data, (d) => d.name) : []
		return { spanNames: names } satisfies KnownValues
	})

/**
 * Hints for the filters of an empty result whose value does not exist in the
 * window. Best effort: a lookup that fails contributes no hint, never an error.
 */
export const emptyResultHints = Effect.fn("McpTool.emptyResultHints")(function* (
	requested: RequestedFilters,
	window: Window,
	options: { readonly traceKeys?: boolean; readonly source?: "traces" | "logs" } = {},
) {
	const soft = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
		effect.pipe(Effect.orElseSucceed((): KnownValues => ({})))
	const needsFacets = requested.service !== undefined || (requested.environments?.length ?? 0) > 0
	const facetsLookup = options.source === "logs" ? logFacets(window) : facets(window)
	const lookups = Arr.filter(
		[
			needsFacets ? soft(facetsLookup) : undefined,
			requested.attributeKey !== undefined && options.traceKeys !== false
				? soft(attributeKeys(window, undefined))
				: undefined,
			requested.spanName !== undefined ? soft(spanNames(window, requested.service)) : undefined,
		],
		(lookup) => lookup !== undefined,
	)
	const known = yield* Effect.all(lookups, { concurrency: "unbounded" })
	const none: KnownValues = {}
	return missingFilterHints(
		requested,
		Arr.reduce(known, none, (acc, values) => ({ ...acc, ...values })),
	)
})
