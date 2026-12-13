import { ceil } from "@maple/math"
import { Number as Num, Array as Arr, Effect } from "effect"
import { DataSourceLimitError, type QueryPlanSummary } from "@maple/domain/data-sources"
import { MAX_TIME_BUCKETS } from "../limits"
import type { QueryRequest } from "../port"
import { type Bucket, bucketCount, bucketsFor, describeGranularity } from "./time"
import type { ResourceDefinition } from "./types"
import type { ValidatedQuery } from "./validate"

export type ResourcePlan =
	/**
	 * One total call in all, or for time groups one total over the window, then whichever is
	 * fewer calls: reading the matching rows (at most `scanPages`) or one total per bucket.
	 */
	| {
			readonly _tag: "count"
			readonly count: NonNullable<ResourceDefinition["count"]>
			readonly buckets: ReadonlyArray<Bucket> | null
			readonly scanPages: number
	  }
	/**
	 * Page through server-filtered rows; `estimate` first when the result needs every matching row.
	 * `knownTotal` is a total already fetched; without any total one extra page proves the end.
	 */
	| {
			readonly _tag: "scan"
			readonly estimate: boolean
			readonly knownTotal: number | null
			readonly maxPages: number
			readonly stopAt: number | null
	  }

export interface PlannedQuery {
	readonly plan: ResourcePlan
	readonly summary: Extract<QueryPlanSummary, { readonly _tag: "resource" }>
}

const DAY = 86_400

/** Server-side fields as a list for "filter on ..." fixes. */
export const serverFieldList = (query: ValidatedQuery): string =>
	Arr.join(
		Arr.map(
			Arr.filter(query.def.fields, (f) => f.capabilities.filter === "server"),
			(f) => `\`${f.name}\``,
		),
		", ",
	)

/** Too many buckets to count one by one, and too many rows to read instead. */
export const tooManyBuckets = (
	query: ValidatedQuery,
	request: QueryRequest,
	bucketCalls: number,
	total?: number,
): DataSourceLimitError => {
	const { window, limits } = request
	const width = describeGranularity(window.granularitySeconds)
	const coarser = window.granularitySeconds < DAY ? "group by day instead of hour" : "group by week"
	const rows =
		total === undefined
			? ""
			: ` and ~${total} matching ${query.def.noun.many} are too many to read (budget ${limits.maxScanRows})`
	return new DataSourceLimitError({
		message: `Counting ${query.def.noun.many} per ${width} over this window needs ${bucketCalls} API calls (one per bucket), over the budget of ${limits.maxCalls}${rows}. Fix: ${coarser}, or narrow the window.`,
	})
}

/** The cheapest plan within the limits, or a refusal with a concrete fix. Makes no calls. */
export const planResourceQuery = (
	query: ValidatedQuery,
	request: QueryRequest,
): Effect.Effect<PlannedQuery, DataSourceLimitError> => {
	const { def } = query
	const { limits, window } = request
	const count = def.count
	// Buckets are allocated one object each, so a too-fine grid is refused before any are built.
	const buckets = bucketCount(window.startMs, window.endMs, window.granularitySeconds)
	if (query.timeGroup !== null && buckets > MAX_TIME_BUCKETS) {
		return Effect.fail(
			new DataSourceLimitError({
				message: `Grouping by ${describeGranularity(window.granularitySeconds)} over this window makes ${buckets} time buckets, over the limit of ${MAX_TIME_BUCKETS}. Fix: use a coarser granularity or narrow the window.`,
			}),
		)
	}
	if (
		query.measure?.fn === "count" &&
		query.groupField === null &&
		query.clientFilters.length === 0 &&
		count !== undefined
	) {
		if (query.timeGroup === null) {
			return Effect.succeed({
				plan: { _tag: "count", count, buckets: null, scanPages: 0 },
				summary: {
					_tag: "resource",
					strategy: "count",
					calls: 1,
					maxRows: 0,
					description: `One total call for matching ${def.noun.many}; no rows fetched.`,
				},
			})
		}
		const bucketCalls = buckets
		const width = describeGranularity(window.granularitySeconds)
		const scanPages = Num.ReducerMax.combine(
			0,
			Num.ReducerMin.combine(
				Num.decrement(limits.maxCalls),
				ceil(Num.divideUnsafe(limits.maxScanRows, def.pageSize)),
			),
		)
		const countsFit = bucketCalls <= Num.decrement(limits.maxCalls)
		if (!countsFit && scanPages < 1) return Effect.fail(tooManyBuckets(query, request, bucketCalls))
		const calls = Num.sum(1, countsFit ? bucketCalls : scanPages)
		return Effect.succeed({
			plan: {
				_tag: "count",
				count,
				buckets: bucketsFor(window.startMs, window.endMs, window.granularitySeconds),
				scanPages,
			},
			summary: {
				_tag: "resource",
				strategy: "count",
				calls,
				maxRows: Num.multiply(scanPages, def.pageSize),
				description:
					`One total call over the window, then whichever needs fewer calls: reading the matching ${def.noun.many} ` +
					`(up to ${scanPages} pages) and grouping them per ${width} in Maple, or one total call per ${width} bucket of ` +
					`\`${query.timeGroup.name}\` (${bucketCalls} calls).`,
			},
		})
	}
	// List mode with only server filters reads just enough pages for `limit`.
	if (query.measure === null && query.clientFilters.length === 0) {
		const pages = ceil(Num.divideUnsafe(query.limit, def.pageSize))
		// A limit that fills whole pages needs one row past it to know whether more exist.
		const calls = Num.sum(pages, Num.remainder(query.limit, def.pageSize) === 0 ? 1 : 0)
		if (calls > limits.maxCalls) {
			const fits = Num.ReducerMax.combine(1, Num.multiply(Num.decrement(limits.maxCalls), def.pageSize))
			return Effect.fail(
				new DataSourceLimitError({
					message: `Listing ${query.limit} ${def.noun.many} needs ${calls} API calls, over the budget of ${limits.maxCalls}. Fix: set limit to ${fits} or fewer, or filter on ${serverFieldList(query)}.`,
				}),
			)
		}
		return Effect.succeed({
			plan: { _tag: "scan", estimate: false, knownTotal: null, maxPages: pages, stopAt: query.limit },
			summary: {
				_tag: "resource",
				strategy: "scan",
				calls,
				maxRows: query.limit,
				description: `Lists up to ${query.limit} ${def.noun.many}, filtered and sorted by the API.`,
			},
		})
	}
	const estimate = def.count !== undefined
	// Without a total, an aggregate keeps one call to prove the last full page was the end.
	const probe = !estimate && query.measure !== null ? 1 : 0
	const pageBudget = Num.ReducerMin.combine(
		Num.subtract(Num.subtract(limits.maxCalls, estimate ? 1 : 0), probe),
		ceil(Num.divideUnsafe(limits.maxScanRows, def.pageSize)),
	)
	if (pageBudget < 1) {
		return Effect.fail(
			new DataSourceLimitError({
				message: `The call budget of ${limits.maxCalls} is too small to scan ${def.noun.many}`,
			}),
		)
	}
	const clientSide = Arr.join(Arr.dedupe(Arr.map(query.clientFilters, (f) => `\`${f.field}\``)), ", ")
	return Effect.succeed({
		plan: {
			_tag: "scan",
			estimate,
			knownTotal: null,
			maxPages: pageBudget,
			stopAt: query.measure === null ? query.limit : null,
		},
		summary: {
			_tag: "resource",
			strategy: "scan",
			calls: Num.sum(Num.sum(pageBudget, estimate ? 1 : 0), probe),
			maxRows: Num.ReducerMin.combine(limits.maxScanRows, Num.multiply(pageBudget, def.pageSize)),
			description:
				`Reads ${def.noun.many} the API filters (${estimate ? "after a total call to size the scan" : "no total available"}), ` +
				`then ${clientSide === "" ? "groups" : `filters on ${clientSide} and groups`} them in Maple. Refused if more than ${limits.maxScanRows} rows match.`,
		},
	})
}
