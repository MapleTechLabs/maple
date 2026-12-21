import { Number as Num, Effect, Array as Arr, Order, Result, String as Str, Option } from "effect"
import { WarehouseExecutor } from "./WarehouseExecutor"
import type {
	CompareLogPatternsInput,
	CompareLogPatternsOutput,
	LogPatternChange,
	LogPatternDiff,
} from "./types"
import { MIN_COUNT, MIN_RATIO, MIN_Z, zScore } from "./significance"
import {
	incrementCount,
	makeLogTemplateMiner,
	mapToObject,
	type ClusterableLogRow,
} from "./mine-log-patterns"
import { logFilterParams } from "./search-logs"
import { rowText } from "@maple/query-client"

const DEFAULT_SAMPLE_SIZE = 5_000
const DEFAULT_LIMIT = 30

/** A sampled log; `timestamp` dates the span of time the sample covers. */
export interface SampledLogRow extends ClusterableLogRow {
	readonly timestamp?: unknown
	readonly severityNumber?: unknown
}

export interface LogPatternWindow {
	readonly rows: ReadonlyArray<SampledLogRow>
	/** Every log in the window, not only the sampled ones: scales sample counts to estimates. */
	readonly total: number
}

const ERROR_SEVERITIES = new Set(["ERROR", "FATAL", "CRITICAL", "EMERGENCY", "ALERT", "ERR"])

const isErrorSeverity = (severity: string): boolean => ERROR_SEVERITIES.has(Str.toUpperCase(severity))

interface Cluster {
	template: string
	sample: string
	before: number
	after: number
	/** Clustered by the error miner: error-level by text or by severity number. */
	isError: boolean
	severityCounts: Map<string, number>
	serviceCounts: Map<string, number>
}

interface Side {
	/** Rows read, empty bodies included: the denominator that scales to the window's count. */
	read: number
	/** Rows with a body, clustered: the denominator for shares. */
	sampled: number
	from: string | undefined
	to: string | undefined
}

const classify = (
	c: Cluster,
	nBefore: number,
	nAfter: number,
): { change: LogPatternChange; ratio?: number; z: number } | undefined => {
	if (Num.ReducerMax.combine(c.before, c.after) < MIN_COUNT) return undefined
	const z = zScore(c.after, nAfter, c.before, nBefore)
	if (Math.abs(z) < MIN_Z) return undefined
	if (c.before === 0) return { change: "new", z }
	if (c.after === 0) return { change: "gone", z }
	const ratio = Num.divideUnsafe(Num.divideUnsafe(c.after, nAfter), Num.divideUnsafe(c.before, nBefore))
	if (ratio >= MIN_RATIO) return { change: "up", ratio, z }
	if (ratio <= Num.divideUnsafe(1, MIN_RATIO)) return { change: "down", ratio, z }
	return undefined
}

/** Emerging errors first, then anything emerging, then what faded; strongest change first in each. */
type Ranked = { readonly change: LogPatternChange; readonly isError: boolean; readonly z: number }

const rank = (d: Ranked): number => (d.change === "new" || d.change === "up" ? (d.isError ? 0 : 1) : 2)

const byRank = Order.combine(
	Order.mapInput(Order.Number, rank),
	Order.mapInput(Order.Number, (d: Ranked) => -Math.abs(d.z)),
)

const coverage = (side: Side) =>
	side.from === undefined || side.to === undefined ? undefined : { startTime: side.from, endTime: side.to }

/**
 * The templates whose share of the logs changed between two windows.
 *
 * Both samples go through the same Drain miners, so a template means the same thing on both
 * sides; mining each window alone yields templates that differ by a masked token and never
 * match. Error-level logs get a miner of their own: Drain would otherwise fold a new
 * `payment failed for order 7` into an old `payment ok for order 7` template and hide it.
 * Changes compare each template's share of its window's sample, which holds steady when
 * traffic or the window length changes; estimates scale that share by the window's log count.
 */
export const diffLogPatterns = (
	before: LogPatternWindow,
	after: LogPatternWindow,
	limit: number = DEFAULT_LIMIT,
) => {
	const miners = { error: makeLogTemplateMiner(), other: makeLogTemplateMiner() }
	const clusters = new Map<string, Cluster>()
	const emptySide = (): Side => ({ read: 0, sampled: 0, from: undefined, to: undefined })
	const sides = { before: emptySide(), after: emptySide() }

	const add = (row: SampledLogRow, sideName: "before" | "after") => {
		const side = sides[sideName]
		side.read = Num.increment(side.read)
		const ts = rowText(row.timestamp)
		if (ts.length > 0) {
			if (side.from === undefined || ts < side.from) side.from = ts
			if (side.to === undefined || ts > side.to) side.to = ts
		}
		const body = rowText(row.body)
		if (body.length === 0) return
		side.sampled = Num.increment(side.sampled)
		const severity = rowText(row.severityText, "UNKNOWN")
		// OTel severity numbers 17 and up are ERROR and FATAL, whatever the text says.
		const level = isErrorSeverity(severity) || Number(row.severityNumber) >= 17 ? "error" : "other"
		const mined = miners[level].addLogMessage(body)
		const key = `${level}:${mined.clusterId}`
		const cluster = clusters.get(key) ?? {
			template: mined.templateMined,
			sample: body,
			before: 0,
			after: 0,
			isError: level === "error",
			severityCounts: new Map<string, number>(),
			serviceCounts: new Map<string, number>(),
		}
		cluster.template = mined.templateMined
		cluster[sideName] = Num.increment(cluster[sideName])
		// The sample shows the side that defines the change: a new template's first log, not an old one.
		if (sideName === "after" && cluster.after === 1) cluster.sample = body
		incrementCount(cluster.severityCounts, severity)
		incrementCount(cluster.serviceCounts, rowText(row.serviceName, "unknown"))
		clusters.set(key, cluster)
	}
	for (const row of before.rows) add(row, "before")
	for (const row of after.rows) add(row, "after")

	const summary = {
		sampledBefore: sides.before.sampled,
		sampledAfter: sides.after.sampled,
		coverageBefore: coverage(sides.before),
		coverageAfter: coverage(sides.after),
	}
	if (sides.before.sampled === 0 || sides.after.sampled === 0) {
		// Nothing was compared, so nothing counts as unchanged either.
		return { ...summary, patterns: [], changedCount: 0, unchanged: 0 }
	}

	// The count query can trail the sample by a few late rows; never estimate below what was read.
	const estimate = (count: number, side: Side, total: number) =>
		Num.round(
			Num.multiply(Num.divideUnsafe(count, side.read), Num.ReducerMax.combine(total, side.read)),
			0,
		)

	const changed = Arr.filterMap(Array.from(clusters.values()), (c) => {
		const verdict = classify(c, sides.before.sampled, sides.after.sampled)
		if (verdict === undefined) return Result.failVoid
		return Result.succeed({
			template: c.template,
			sample: c.sample,
			change: verdict.change,
			before: { sampled: c.before, estimated: estimate(c.before, sides.before, before.total) },
			after: { sampled: c.after, estimated: estimate(c.after, sides.after, after.total) },
			...Option.match(Option.fromUndefinedOr(verdict.ratio), {
				onNone: () => undefined,
				onSome: (ratio) => ({ ratio: Num.divideUnsafe(Num.round(Num.multiply(ratio, 100), 0), 100) }),
			}),
			severityCounts: mapToObject(c.severityCounts),
			serviceCounts: mapToObject(c.serviceCounts),
			z: verdict.z,
			isError: c.isError,
		})
	})

	const patterns: LogPatternDiff[] = Arr.map(
		Arr.take(Arr.sort(changed, byRank), limit),
		({ z: _z, isError: _isError, ...diff }) => diff,
	)
	return {
		...summary,
		patterns,
		changedCount: changed.length,
		unchanged: Num.subtract(clusters.size, changed.length),
	}
}

/**
 * What changed in the logs between two windows, e.g. the hour before a deploy and the hour after.
 *
 * Reads a sample and the total count of each window (four queries, in parallel), then diffs
 * the templates in process. The samples are the logs nearest the boundary between the windows:
 * the before window's newest and the after window's oldest. Memory is O(2 × sampleSize).
 */
export const compareLogPatterns = Effect.fn("Observability.compareLogPatterns")(function* (
	input: CompareLogPatternsInput,
) {
	const executor = yield* WarehouseExecutor
	const sampleSize = input.sampleSize ?? DEFAULT_SAMPLE_SIZE
	const filters = logFilterParams(input)
	const window = (range: CompareLogPatternsInput["before"]) => ({
		start_time: range.startTime,
		end_time: range.endTime,
		...filters,
	})

	const [beforeRows, afterRows, beforeCount, afterCount] = yield* Effect.all(
		[
			executor.query(
				"list_log_pattern_samples",
				{ ...window(input.before), limit: sampleSize },
				{ profile: "list" },
			),
			// Oldest first: with the before sample newest first, both sit against the boundary.
			executor.query(
				"list_log_pattern_samples",
				{ ...window(input.after), limit: sampleSize, order: "asc" },
				{ profile: "list" },
			),
			executor.query("logs_count", window(input.before), {
				profile: "aggregation",
			}),
			executor.query("logs_count", window(input.after), {
				profile: "aggregation",
			}),
		],
		{ concurrency: "unbounded" },
	)

	const totalOf = (rows: ReadonlyArray<{ readonly total: number | string }>) => Number(rows[0]?.total ?? 0)
	const totals = { before: totalOf(beforeCount.data), after: totalOf(afterCount.data) }
	const diff = diffLogPatterns(
		{ rows: beforeRows.data, total: totals.before },
		{ rows: afterRows.data, total: totals.after },
		input.limit ?? DEFAULT_LIMIT,
	)

	yield* Effect.annotateCurrentSpan({
		"result.sampledBefore": diff.sampledBefore,
		"result.sampledAfter": diff.sampledAfter,
		"result.changedCount": diff.patterns.length,
		"result.unchangedCount": diff.unchanged,
	})

	return {
		before: {
			timeRange: input.before,
			totalLogs: totals.before,
			sampled: diff.sampledBefore,
			...Option.match(Option.fromUndefinedOr(diff.coverageBefore), {
				onNone: () => undefined,
				onSome: (coverageBefore) => ({ sampleCoverage: coverageBefore }),
			}),
		},
		after: {
			timeRange: input.after,
			totalLogs: totals.after,
			sampled: diff.sampledAfter,
			...Option.match(Option.fromUndefinedOr(diff.coverageAfter), {
				onNone: () => undefined,
				onSome: (coverageAfter) => ({ sampleCoverage: coverageAfter }),
			}),
		},
		sampleSize,
		patterns: diff.patterns,
		changed: diff.changedCount,
		unchanged: diff.unchanged,
	} satisfies CompareLogPatternsOutput
})
