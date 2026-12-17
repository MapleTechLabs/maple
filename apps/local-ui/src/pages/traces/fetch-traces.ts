import * as CH from "@maple/query-engine/ch"
import type { TimeBounds } from "../../lib/time"
import { parseAttributes } from "@maple/ui/lib/span-tree"
import { Number as Num, type DateTime, Effect, Array as Arr, Option } from "effect"
import { localParams, queryRows } from "../../data/local-query"
import { facetOpts } from "./fetch-facets"
import { durationBoundsOf, spanMatchOf, type TraceFilters } from "./filters"
import type { TraceRow } from "./rows"

// The traces list: keyset-paged on (root timestamp, TraceId).

export const PAGE_SIZE = 25

export interface TraceCursor {
	readonly timestamp: DateTime.Utc
	readonly traceId: string
}

const rootScopedPage = (
	filters: TraceFilters,
	bounds: TimeBounds,
	cursor: TraceCursor | undefined,
	apiBase: string,
) => {
	// HTTP method/status have no first-class list opts; the web app filters them as attributes too.
	const attributeFilters = [
		...(filters.method ? [{ key: "http.method", value: filters.method, mode: "equals" as const }] : []),
		...(filters.status
			? [{ key: "http.status_code", value: filters.status, mode: "equals" as const }]
			: []),
	]
	const compiled = CH.compile(
		CH.traceListQuery({
			limit: PAGE_SIZE,
			...Option.match(Option.fromUndefinedOr(cursor), {
				onNone: () => undefined,
				onSome: (cursor) => ({ cursor }),
			}),
			...Option.match(Option.fromUndefinedOr(filters.service), {
				onNone: () => undefined,
				onSome: (service) => ({ serviceName: service }),
			}),
			...spanMatchOf(filters),
			// `errorsOnly: false` means "only non-errored" in the engine; off means "no filter".
			...(filters.errorsOnly && { errorsOnly: true }),
			...(filters.env && { environments: [filters.env] }),
			...(filters.ns && { namespaces: [filters.ns] }),
			...durationBoundsOf(filters),
			...(attributeFilters.length > 0 && { attributeFilters }),
		}),
		localParams(bounds),
	)
	return Effect.map(queryRows(compiled, apiBase), (rows) =>
		Arr.map(rows, (row): TraceRow => ({
			traceId: row.traceId,
			startTime: row.startTime,
			durationMs: Num.divideUnsafe(row.durationMicros, 1000),
			spanCount: row.spanCount,
			services: row.services,
			rootSpanName: row.rootSpanName,
			rootSpanKind: row.rootSpanKind,
			rootSpanAttributes: parseAttributes(row.rootSpanAttributes),
			hasError: row.hasError === 1,
		})),
	)
}

const httpAttributes = (row: CH.TraceSummaryOutput): Record<string, string> => {
	const attrs: Record<string, string> = {}
	if (row.httpMethod) attrs["http.method"] = row.httpMethod
	if (row.httpRoute) attrs["http.route"] = row.httpRoute
	if (row.httpStatusCode) attrs["http.status_code"] = row.httpStatusCode
	return attrs
}

/** Span mode: the summaries read the roots-only MV, so counts and services come from a follow-up. */
const spanScopedPage = (
	filters: TraceFilters,
	bounds: TimeBounds,
	cursor: TraceCursor | undefined,
	apiBase: string,
) =>
	Effect.gen(function* () {
		const params = localParams(bounds)
		const summaries = yield* queryRows(
			CH.compile(
				CH.traceSummariesQuery({
					limit: PAGE_SIZE,
					...Option.match(Option.fromUndefinedOr(cursor), {
						onNone: () => undefined,
						onSome: (cursor) => ({ cursor }),
					}),
					...facetOpts(filters),
				}),
				params,
			),
			apiBase,
		)
		const traceIds = Arr.map(summaries, (row) => row.traceId)
		const stats =
			traceIds.length === 0
				? []
				: yield* queryRows(
						CH.compile(CH.traceSpanStatsByTraceIdsQuery({ traceIds }), params),
						apiBase,
					)
		const statsByTrace = new Map(Arr.map(stats, (row) => [row.traceId, row]))
		return Arr.map(summaries, (row): TraceRow => ({
			traceId: row.traceId,
			startTime: row.startTime,
			durationMs: row.durationMs,
			spanCount: statsByTrace.get(row.traceId)?.spanCount ?? null,
			services: statsByTrace.get(row.traceId)?.services ?? [row.rootServiceName],
			rootSpanName: row.rootSpanName,
			rootSpanKind: row.rootSpanKind,
			rootSpanAttributes: httpAttributes(row),
			hasError: row.hasError > 0,
		}))
	})

/** One page of either scope. */
export const fetchTracePage = (
	filters: TraceFilters,
	bounds: TimeBounds,
	cursor: TraceCursor | undefined,
	apiBase: string,
) =>
	filters.scope === "spans"
		? spanScopedPage(filters, bounds, cursor, apiBase)
		: rootScopedPage(filters, bounds, cursor, apiBase)

/** Only a full page asks for another. */
export const nextCursor = (page: ReadonlyArray<TraceRow>): TraceCursor | undefined => {
	const last = page.length === PAGE_SIZE ? page[Num.decrement(page.length)] : undefined
	return last ? { timestamp: last.startTime, traceId: last.traceId } : undefined
}
