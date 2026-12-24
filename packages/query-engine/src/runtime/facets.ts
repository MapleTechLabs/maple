import type { OrgId } from "@maple/domain"
import {
	QueryEngineExecuteResponse,
	type QuerySpec,
	type TracesFilters,
	type TracesStatsQuery,
} from "@maple/domain/query-engine"
import { QueryEngineValidationError } from "@maple/domain/http/query-engine"
import * as Datasources from "@maple/domain/tinybird/datasources"
import { Array as Arr, Effect } from "effect"
import {
	hasWarehouseTable,
	isMissingWarehouseTable,
	logEnvironmentSource,
	traceReadModes,
} from "../capabilities"
import * as CH from "../ch"
import { logsQueryOptions } from "../logs-filters"
import type { QueryContext, QueryTenant } from "./ports"
import { extractTracesFacetsOpts, extractTracesDurationStatsOpts, extractTracesOpts } from "./trace-options"
import { validateTraceIndexRange } from "./validation"
import { executeCHQuery, executeCHUnionQuery } from "./warehouse"

/**
 * `trace_facets_hourly` ships in a `requiredForIngest: false` migration (0034),
 * so a BYO cluster may not have it yet; the sidebar then reads `trace_list_mv`.
 * The capability probe skips it up front; this retry covers an unprobed cluster.
 */
const withTraceFacetsFallback = <A, E, R>(
	orgId: OrgId,
	usesRollup: boolean,
	run: (rawOnly: boolean) => Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> =>
	usesRollup
		? run(false).pipe(
				Effect.catchIf(isMissingWarehouseTable(Datasources.traceFacetsHourly), () =>
					Effect.gen(function* () {
						yield* Effect.logWarning(
							"trace_facets_hourly is absent on this cluster; reading trace_list_mv. Apply ClickHouse schema to restore the fast path.",
						).pipe(Effect.annotateLogs({ orgId }))
						yield* Effect.annotateCurrentSpan("query.rollup.fallback", true)
						return yield* run(true)
					}),
				),
			)
		: run(true)

/**
 * The `root` facet: traces of the window by whether their root span is stored. It reads the
 * trace index, which knows a trace's services and nothing else, so any other filter is refused.
 */
const executeTraceRootFacet = Effect.fnUntraced(function* <T extends QueryTenant>(
	{ warehouse, tenant, request, range }: QueryContext<T>,
	filters: TracesFilters | undefined,
) {
	const opts = extractTracesOpts(filters)
	const rootOnlyFilters = CH.traceListRootOnlyFilters({ ...opts, root: "any" })
	if (rootOnlyFilters.length > 0) {
		return yield* new QueryEngineValidationError({
			message: "Unsupported filters for the root facet",
			details: [
				`The root facet applies only service filters; remove: ${Arr.join(rootOnlyFilters, ", ")}`,
			],
		})
	}
	yield* validateTraceIndexRange(range, "The root facet")
	const rows = yield* executeCHQuery(
		warehouse,
		tenant,
		CH.traceRootFacetQuery(opts),
		{ orgId: tenant.orgId, startTime: request.startTime, endTime: request.endTime },
		"tracesFacets:root",
		"list",
	)
	return new QueryEngineExecuteResponse({
		result: {
			kind: "facets",
			source: "traces",
			data: Arr.map(rows, (row) => ({ facetType: "root", name: row.name, count: row.count })),
		},
	})
})

export const executeFacets = Effect.fnUntraced(function* <T extends QueryTenant>(
	{ warehouse, tenant, request, range }: QueryContext<T>,
	query: Extract<QuerySpec, { kind: "facets" }>,
) {
	const baseParams = { orgId: tenant.orgId, startTime: request.startTime, endTime: request.endTime }

	if (query.source === "traces") {
		const facet = query.facet
		if (facet === "root")
			return yield* executeTraceRootFacet({ warehouse, tenant, request, range }, query.filters)
		const opts = extractTracesFacetsOpts(query.filters)
		const rows = yield* withTraceFacetsFallback(
			tenant.orgId,
			CH.canUseTraceFacetsRollup(opts),
			(rawOnly) =>
				executeCHUnionQuery(
					warehouse,
					tenant,
					(capabilities) =>
						CH.tracesFacetsQuery({
							...opts,
							...traceReadModes(capabilities),
							facet,
							rawOnly:
								rawOnly || !hasWarehouseTable(capabilities, Datasources.traceFacetsHourly),
						}),
					baseParams,
					facet ? `tracesFacets:${facet}` : "tracesFacets",
					"discovery",
				),
		)
		return new QueryEngineExecuteResponse({
			result: {
				kind: "facets",
				source: "traces",
				data: Arr.map(rows, (row) => ({
					facetType: row.facetType,
					name: row.name,
					count: row.count,
				})),
			},
		})
	}

	if (query.source === "logs") {
		const filters = query.filters
		const options = logsQueryOptions(filters)
		const facet = query.facet
		const rows = yield* executeCHUnionQuery(
			warehouse,
			tenant,
			(capabilities) =>
				CH.logsFacetsQuery(
					{
						environmentSource: logEnvironmentSource(capabilities),
						serviceName: options.serviceName,
						severity: options.severity,
						eventNames: options.eventNames,
						environments: options.environments,
						namespaces: options.namespaces,
						matchModes: options.matchModes,
						attributeFilters: options.attributeFilters,
						resourceAttributeFilters: options.resourceAttributeFilters,
					},
					facet,
				),
			baseParams,
			facet ? `logsFacets:${facet}` : "logsFacets",
			"discovery",
		)
		return new QueryEngineExecuteResponse({
			result: {
				kind: "facets",
				source: "logs",
				data: Arr.map(rows, (row) => ({
					facetType: row.facetType,
					name:
						row.facetType === "severity"
							? row.severityText
							: row.facetType === "deploymentEnv"
								? row.deploymentEnv
								: row.facetType === "namespace"
									? row.namespace
									: row.serviceName,
					count: row.count,
				})),
			},
		})
	}

	if (query.source === "errors") {
		const rows = yield* executeCHUnionQuery(
			warehouse,
			tenant,
			CH.errorsFacetsQuery(query.filters ?? {}),
			baseParams,
			"errorsFacets",
			// "list" (1.5 GB), not "discovery" (512 MB): the error-type facet groups
			// error_events by a variable-length ErrorLabel key, which tips just over
			// the discovery cap (~490 MiB observed in production).
			"list",
		)
		return new QueryEngineExecuteResponse({
			result: {
				kind: "facets",
				source: "errors",
				data: Arr.map(rows, (row) => ({
					facetType: row.facetType,
					name: row.name,
					count: row.count,
				})),
			},
		})
	}

	const rows = yield* executeCHQuery(
		warehouse,
		tenant,
		CH.servicesFacetsQuery(),
		baseParams,
		"servicesFacets",
		"discovery",
	)
	return new QueryEngineExecuteResponse({
		result: {
			kind: "facets",
			source: "services",
			data: Arr.map(rows, (row) => ({
				facetType: row.facetType,
				name: row.name,
				count: row.count,
			})),
		},
	})
})

export const executeTracesStats = Effect.fnUntraced(function* <T extends QueryTenant>(
	{ warehouse, tenant, request }: QueryContext<T>,
	query: TracesStatsQuery,
) {
	const opts = extractTracesDurationStatsOpts(query.filters)
	const rows = yield* withTraceFacetsFallback(tenant.orgId, CH.canUseTraceFacetsRollup(opts), (rawOnly) =>
		executeCHQuery(
			warehouse,
			tenant,
			(capabilities) =>
				CH.tracesDurationStatsQuery({
					...opts,
					rawOnly: rawOnly || !hasWarehouseTable(capabilities, Datasources.traceFacetsHourly),
				}),
			{ orgId: tenant.orgId, startTime: request.startTime, endTime: request.endTime },
			"tracesDurationStats",
		),
	)
	const row = rows[0]
	return new QueryEngineExecuteResponse({
		result: {
			kind: "stats",
			source: "traces",
			data:
				row !== undefined
					? {
							minDurationMs: row.minDurationMs,
							maxDurationMs: row.maxDurationMs,
							p50DurationMs: row.p50DurationMs,
							p95DurationMs: row.p95DurationMs,
						}
					: { minDurationMs: 0, maxDurationMs: 0, p50DurationMs: 0, p95DurationMs: 0 },
		},
	})
})
