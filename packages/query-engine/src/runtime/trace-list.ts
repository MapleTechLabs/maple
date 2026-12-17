import { QueryEngineExecuteResponse, type TracesListQuery } from "@maple/domain/query-engine"
import { QueryEngineValidationError } from "@maple/domain/http/query-engine"
import { parseProjectedAttributes } from "@maple/query-client"
import { Number as Num, Array as Arr, DateTime, Effect, Option } from "effect"
import { attributeIndexMode } from "../capabilities"
import * as CH from "../ch"
import { formatWarehouseDateTime, parseUtc } from "../datetime"
import type { QueryContext, QueryTenant } from "./ports"
import { extractTracesOpts } from "./trace-options"
import { validateTraceIndexRange } from "./validation"
import { executeCHQuery } from "./warehouse"

/**
 * The time span of the rows already selected for this page. The services lookup
 * pads it ±1h itself, as for every trace-id read.
 */
function pageTimeWindow(
	rows: ReadonlyArray<{ readonly timestamp: DateTime.Utc }>,
	fallback: { readonly startTime: string; readonly endTime: string },
): { readonly startTime: string; readonly endTime: string } {
	const pageTimes = Arr.map(rows, (row) => DateTime.toEpochMillis(row.timestamp))

	if (pageTimes.length === 0) return fallback

	return {
		startTime: formatWarehouseDateTime(Num.ReducerMin.combineAll(pageTimes)),
		endTime: formatWarehouseDateTime(Num.ReducerMax.combineAll(pageTimes)),
	}
}

/** First start to last end of a grouped page's traces. */
function pageExtent(
	rows: ReadonlyArray<{ readonly startTime: DateTime.Utc; readonly endTime: DateTime.Utc }>,
): { readonly startTime: string; readonly endTime: string } {
	return {
		startTime: formatWarehouseDateTime(
			Num.ReducerMin.combineAll(Arr.map(rows, (row) => DateTime.toEpochMillis(row.startTime))),
		),
		endTime: formatWarehouseDateTime(
			Num.ReducerMax.combineAll(Arr.map(rows, (row) => DateTime.toEpochMillis(row.endTime))),
		),
	}
}

function servicesForTraceRow(
	rowServiceName: string,
	enrichedServices: readonly string[] | undefined,
): string[] {
	const services = [...(enrichedServices ?? [])]
	if (rowServiceName && !services.includes(rowServiceName)) services.push(rowServiceName)
	return services
}

export const executeTraceList = Effect.fnUntraced(function* <T extends QueryTenant>(
	{ warehouse, tenant, request, range }: QueryContext<T>,
	query: TracesListQuery,
) {
	const opts = extractTracesOpts(query.filters)
	const requestedColumns = query.columns

	if (query.groupByTrace) {
		const listOpts: CH.TraceListOpts = {
			...opts,
			// Stage 1 pins `ParentSpanId = ''` itself; the broader
			// entry-point predicate would only widen the OR for nothing.
			// (`rootOnly` compiles via `whenTrue`, so `false` = no clause.)
			rootOnly: false,
			// The root-only predicate is as selective as the clamp's
			// "indexed filter" tier, so grouped pages keep the 200 cap.
			limit: Num.ReducerMin.combine(query.limit ?? 25, 200),
			offset: query.offset,
			sortBy: query.sortBy,
			sortDir: query.sortDir,
			root: query.root,
			minSpanCount: query.minSpanCount,
			maxSpanCount: query.maxSpanCount,
		}
		// The trace index knows a trace's span count and whether its root is stored, nothing
		// about the root span itself: say what it cannot answer instead of ignoring it.
		if (CH.traceListReadsIndex(listOpts)) {
			const rootOnlyFilters = CH.traceListRootOnlyFilters(listOpts)
			const details = [
				...(query.sortBy === "durationMs"
					? [
							"`sortBy: durationMs` is not available with `root`, a span count bound or the `spanCount` sort",
						]
					: []),
				...(rootOnlyFilters.length > 0
					? [
							`With \`root: ${query.root}\` only service filters apply; remove: ${Arr.join(rootOnlyFilters, ", ")}`,
						]
					: []),
			]
			if (details.length > 0) {
				return yield* new QueryEngineValidationError({
					message: "Unsupported trace list options",
					details,
				})
			}
			yield* validateTraceIndexRange(
				range,
				"A trace list with `root`, a span count bound or the `spanCount` sort",
			)
		}
		const rows = yield* executeCHQuery(
			warehouse,
			tenant,
			(capabilities) =>
				CH.traceListQuery({
					...listOpts,
					attributeIndexMode: attributeIndexMode(capabilities, "traces"),
				}),
			{ orgId: tenant.orgId, startTime: request.startTime, endTime: request.endTime },
			"traceList",
			"list",
		)

		// Models, tokens and cost of the page's traces that hold GenAI spans. Read for the ids
		// already in hand; best effort, so a store or a role that cannot read the index lists as before.
		const genAiRows: ReadonlyArray<CH.TraceGenAiMeasuresOutput> =
			rows.length === 0
				? []
				: yield* executeCHQuery(
						warehouse,
						tenant,
						CH.traceGenAiMeasuresQuery({ traceIds: Arr.map(rows, (row) => row.traceId) }),
						{ orgId: tenant.orgId, ...CH.paddedGenAiWindow(pageExtent(rows)) },
						"traceListGenAi",
						"list",
					).pipe(
						Effect.catch((error) =>
							Effect.logWarning("Trace-list GenAI enrichment failed; listing without it").pipe(
								Effect.annotateLogs({
									"maple.query_engine.error_tag": error._tag,
									"error.message": error.message,
								}),
								Effect.as([] as ReadonlyArray<CH.TraceGenAiMeasuresOutput>),
							),
						),
					)
		const genAiByTraceId = CH.toTraceGenAiMeasures(genAiRows)

		return new QueryEngineExecuteResponse({
			result: {
				kind: "list",
				source: "traces",
				data: Arr.map(rows, (row) => ({
					traceId: row.traceId,
					// Present only on a trace that holds GenAI spans.
					...(genAiByTraceId[row.traceId] === undefined
						? undefined
						: { genAi: genAiByTraceId[row.traceId] }),
					startTime: DateTime.formatIso(row.startTime),
					endTime: DateTime.formatIso(row.endTime),
					durationMs: Num.divideUnsafe(row.durationMicros, 1000),
					spanCount: row.spanCount,
					services: Arr.map(row.services, String),
					rootSpanName: row.rootSpanName,
					rootSpanKind: row.rootSpanKind,
					rootSpanStatusCode: row.rootSpanStatusCode,
					rootSpanAttributes: parseProjectedAttributes(row.rootSpanAttributes),
					hasError: row.hasError === 1,
					// No root span is stored: the `rootSpan*` fields describe the earliest span.
					rootless: row.rootless === 1,
				})),
			},
		})
	}

	const sortBy = query.sortBy
	if (
		sortBy === "spanCount" ||
		query.root !== undefined ||
		query.minSpanCount !== undefined ||
		query.maxSpanCount !== undefined
	) {
		return yield* new QueryEngineValidationError({
			message: "Unsupported trace list options",
			details: ["`root`, `minSpanCount`, `maxSpanCount` and `sortBy: spanCount` need `groupByTrace`"],
		})
	}

	// Graceful limit clamping: cap at 200, auto-reduce to 50 when no indexed filters
	const hasIndexedFilter = !!(
		opts.serviceName ||
		opts.spanName ||
		(opts.serviceNames !== undefined && opts.serviceNames.length > 0) ||
		(opts.spanNames !== undefined && opts.spanNames.length > 0) ||
		opts.errorsOnly ||
		opts.rootOnly
	)
	const maxLimit = hasIndexedFilter ? 200 : 50
	const clampedLimit = Num.ReducerMin.combine(query.limit ?? 25, maxLimit)
	const cursor = query.cursor === undefined ? Option.none() : Option.some(parseUtc(query.cursor))
	if (Option.isSome(cursor) && Option.isNone(cursor.value)) {
		return yield* new QueryEngineValidationError({
			message: "Invalid traces list cursor",
			details: ["`cursor` must be a timestamp from a previous page's last row"],
		})
	}

	const rows = yield* executeCHQuery(
		warehouse,
		tenant,
		(capabilities) =>
			CH.tracesListQuery({
				...opts,
				attributeIndexMode: attributeIndexMode(capabilities, "traces"),
				limit: clampedLimit,
				offset: query.offset,
				cursor: Option.getOrUndefined(Option.flatten(cursor)),
				sortBy,
				sortDir: query.sortDir,
				columns: requestedColumns,
			}),
		{ orgId: tenant.orgId, startTime: request.startTime, endTime: request.endTime },
		"tracesList",
		"list",
	)

	const traceIds = Array.from(
		new Set(
			Arr.filter(
				Arr.map(rows, (row) => row.traceId),
				(traceId) => traceId.length > 0,
			),
		),
	)
	const wantsTraceServices = requestedColumns?.includes("services") === true
	const serviceRows: ReadonlyArray<CH.TraceServicesByTraceIdsOutput> =
		wantsTraceServices && traceIds.length > 0
			? yield* executeCHQuery(
					warehouse,
					tenant,
					CH.traceServicesByTraceIdsQuery({ traceIds }),
					{
						orgId: tenant.orgId,
						...pageTimeWindow(rows, {
							startTime: request.startTime,
							endTime: request.endTime,
						}),
					},
					"traceListServices",
					"list",
				).pipe(
					Effect.catch((error) =>
						Effect.logWarning("Trace-list service enrichment failed; using row services").pipe(
							Effect.annotateLogs({
								"maple.query_engine.error_tag": error._tag,
								"error.message": error.message,
							}),
							Effect.as([] as ReadonlyArray<CH.TraceServicesByTraceIdsOutput>),
						),
					),
				)
			: []
	const servicesByTraceId = new Map(
		Arr.map(serviceRows, (row) => [row.traceId, Arr.map(row.services, String)] as const),
	)

	return new QueryEngineExecuteResponse({
		result: {
			kind: "list",
			source: "traces",
			data: Arr.map(rows, (row) => ({
				traceId: row.traceId,
				timestamp: DateTime.formatIso(row.timestamp),
				spanId: row.spanId,
				// Empty for a root span. Lets the traces list tell a child-span row
				// apart from a root one and deep-link `?spanId=` only for children.
				parentSpanId: row.parentSpanId,
				serviceName: row.serviceName,
				spanName: row.spanName,
				durationMs: row.durationMs,
				statusCode: row.statusCode,
				spanKind: row.spanKind,
				hasError: row.hasError === 1,
				services: servicesForTraceRow(row.serviceName, servicesByTraceId.get(row.traceId)),
				spanAttributes: row.spanAttributes ?? {},
				resourceAttributes: row.resourceAttributes ?? {},
			})),
		},
	})
})
