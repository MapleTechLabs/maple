import * as CH from "@maple/query-engine/ch"
import type { TimeBounds } from "../../lib/time"
import { Effect, Option, Array as Arr, Record as Rec, Struct } from "effect"
import { localParams, queryRows } from "../../data/local-query"
import { durationBoundsOf, spanMatchOf, type TraceFilters } from "./filters"
import type { DurationStats, FacetOption, TraceFacets } from "./rows"

// The trace facets: every section counts under all the other
// filters but not its own: one union for the rest, one single-branch query per picked dimension.

type FacetDimension = NonNullable<CH.TracesFacetsOpts["facet"]>

const DIMENSIONS: ReadonlyArray<{
	readonly dimension: FacetDimension
	readonly facetType: string
	readonly isActive: (filters: TraceFilters) => boolean
	readonly without: (opts: CH.TracesFacetsOpts, filters: TraceFilters) => CH.TracesFacetsOpts
}> = [
	{
		dimension: "service",
		facetType: "service",
		isActive: (f) => !!f.service,
		without: (opts) => Struct.omit(opts, ["serviceName"]),
	},
	{
		dimension: "spanName",
		facetType: "spanName",
		isActive: (f) => !!f.span,
		// Dropping the facet pick falls back to the toolbar search, if any.
		without: (opts, f) => ({
			...Struct.omit(opts, ["spanName", "matchModes"]),
			...(f.search && { spanName: f.search, matchModes: { spanName: "contains" as const } }),
		}),
	},
	{
		dimension: "httpMethod",
		facetType: "httpMethod",
		isActive: (f) => !!f.method,
		without: (opts) => Struct.omit(opts, ["httpMethod"]),
	},
	{
		dimension: "httpStatus",
		facetType: "httpStatus",
		isActive: (f) => !!f.status,
		without: (opts) => Struct.omit(opts, ["httpStatusCode"]),
	},
	{
		dimension: "deploymentEnv",
		facetType: "deploymentEnv",
		isActive: (f) => !!f.env,
		without: (opts) => Struct.omit(opts, ["deploymentEnv"]),
	},
	{
		dimension: "serviceNamespace",
		facetType: "serviceNamespace",
		isActive: (f) => !!f.ns,
		without: (opts) => Struct.omit(opts, ["namespace"]),
	},
]

export const facetOpts = (filters: TraceFilters): CH.TracesFacetsOpts => ({
	...Option.match(Option.fromUndefinedOr(filters.service), {
		onNone: () => undefined,
		onSome: (service) => ({ serviceName: service }),
	}),
	...spanMatchOf(filters),
	...(filters.errorsOnly && { hasError: true }),
	...Option.match(Option.fromUndefinedOr(filters.method), {
		onNone: () => undefined,
		onSome: (method) => ({ httpMethod: method }),
	}),
	...Option.match(Option.fromUndefinedOr(filters.status), {
		onNone: () => undefined,
		onSome: (status) => ({ httpStatusCode: status }),
	}),
	...Option.match(Option.fromUndefinedOr(filters.env), {
		onNone: () => undefined,
		onSome: (env) => ({ deploymentEnv: env }),
	}),
	...Option.match(Option.fromUndefinedOr(filters.ns), {
		onNone: () => undefined,
		onSome: (ns) => ({ namespace: ns }),
	}),
	...durationBoundsOf(filters),
})

/** An empty window yields a zero/NaN aggregate row; drop the stats instead of bogus hints. */
const toDurationStats = (row: CH.TracesDurationStatsOutput | undefined): Option.Option<DurationStats> => {
	if (!row) return Option.none()
	const stats = {
		minDurationMs: row.minDurationMs,
		maxDurationMs: row.maxDurationMs,
		p50DurationMs: row.p50DurationMs,
		p95DurationMs: row.p95DurationMs,
	}
	const values = Rec.values(stats)
	return Arr.some(values, (v) => !Number.isFinite(v)) || stats.maxDurationMs <= 0
		? Option.none()
		: Option.some(stats)
}

export const fetchTraceFacets = (filters: TraceFilters, bounds: TimeBounds, apiBase: string) =>
	Effect.gen(function* () {
		const params = localParams(bounds)
		const opts = facetOpts(filters)
		const active = Arr.filter(DIMENSIONS, (d) => d.isActive(filters))
		const [mainRows, statsRows, ownRows] = yield* Effect.all(
			[
				queryRows(CH.compileUnion(CH.tracesFacetsQuery(opts), params), apiBase),
				queryRows(
					CH.compile(
						CH.tracesDurationStatsQuery(Struct.omit(opts, ["minDurationMs", "maxDurationMs"])),
						params,
					),
					apiBase,
				),
				Effect.forEach(
					active,
					(d) =>
						queryRows(
							CH.compileUnion(
								CH.tracesFacetsQuery({ ...d.without(opts, filters), facet: d.dimension }),
								params,
							),
							apiBase,
						),
					{ concurrency: "unbounded" },
				),
			],
			{ concurrency: "unbounded" },
		)
		const rowsFor = (facetType: string): Array<FacetOption> => {
			const rows = Option.match(
				Arr.findFirstIndex(active, (d) => d.facetType === facetType),
				{ onNone: () => mainRows, onSome: (index) => ownRows[index] ?? [] },
			)
			return Arr.map(
				Arr.filter(rows, (row) => row.facetType === facetType && row.name !== ""),
				(row) => ({ name: row.name, count: row.count }),
			)
		}
		const facets: TraceFacets = {
			services: rowsFor("service"),
			spanNames: rowsFor("spanName"),
			httpMethods: rowsFor("httpMethod"),
			httpStatusCodes: rowsFor("httpStatus"),
			deploymentEnvs: rowsFor("deploymentEnv"),
			namespaces: rowsFor("serviceNamespace"),
			errorCount: Option.match(
				Arr.findFirst(mainRows, (row) => row.facetType === "errorCount"),
				{ onNone: () => 0, onSome: (row) => row.count },
			),
			maybeDurationStats: toDurationStats(statsRows[0]),
		}
		return facets
	})
