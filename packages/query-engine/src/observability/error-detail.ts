import { Number as Num, Array as Arr, DateTime, Effect, pipe, String as Str, Option } from "effect"
import type { ErrorDetailTracesRow, ListLogsRow } from "../ch/pipe-rows"
import { parseWarehouseDateTime, formatWarehouseDateTime, warehouseDateTimeToIso } from "../datetime"
import * as CH from "../ch"
import { WarehouseExecutor } from "./WarehouseExecutor"
import { isUnlabelledError, spanErrorLabel } from "./fingerprint-labels"
import { withKeyLogAttributes } from "./search-logs"
import type { TimeRange } from "./types"

const LOG_WINDOW_HALF_WIDTH_MS = Num.multiply(Num.multiply(60, 60), 1000)

/**
 * ±1h window around a trace's start time. A trace's logs share its timestamps,
 * so bounding `list_logs` lets ClickHouse prune partitions — without a range,
 * pipe-dispatch falls back to an all-time sentinel window (2023→2099) and the
 * lookup scans full retention (mined at p95 ~5s on busy orgs).
 */
const logRangeAround = (traceStartTime: string): { start_time: string; end_time: string } | undefined => {
	const ms = parseWarehouseDateTime(traceStartTime)
	if (Number.isNaN(ms)) return undefined
	return {
		start_time: formatWarehouseDateTime(Num.subtract(ms, LOG_WINDOW_HALF_WIDTH_MS)),
		end_time: formatWarehouseDateTime(Num.sum(ms, LOG_WINDOW_HALF_WIDTH_MS)),
	}
}

/** The span that failed, with the handful of attributes that identify what it was doing. */
export interface ErrorDetailSpan {
	readonly spanId: string
	readonly name: string
	readonly serviceName: string
	readonly statusMessage: string
	readonly attributes: Readonly<Record<string, string>>
}

export interface ErrorDetailTrace {
	readonly traceId: string
	readonly rootSpanName: string
	readonly durationMs: number
	readonly spanCount: number
	readonly services: readonly string[]
	readonly startTime: string
	readonly errorMessage: string
	readonly errorSpan: ErrorDetailSpan | undefined
	readonly logs: ReadonlyArray<{
		timestamp: string
		severityText: string
		body: string
		/** Cause-bearing attributes (`log.error`, `exception.*`, ...), when the log has any. */
		keyAttributes?: Readonly<Record<string, string>>
	}>
}

const errorSpanOf = (t: ErrorDetailTracesRow): ErrorDetailSpan | undefined => {
	if (!t.errorSpanId) return undefined
	const attributes: Record<string, string> = {}
	const attr = (key: string, value: string | undefined) => {
		if (value) attributes[key] = value
	}
	attr("gen_ai.request.model", t.errorModel)
	attr("gen_ai.tool.name", t.errorToolName)
	attr("http.request.method", t.errorHttpMethod)
	attr("http.route", t.errorHttpRoute)
	attr("http.response.status_code", t.errorHttpStatus)
	attr("query.context", t.errorQueryContext)
	attr("error.type", t.errorType)
	return {
		spanId: t.errorSpanId,
		name: t.errorSpanName ?? "",
		serviceName: t.errorServiceName ?? "",
		statusMessage: t.errorMessage ?? "",
		attributes,
	}
}

/** The error a fingerprint stands for, as its most recent sampled occurrence recorded it. */
export interface ErrorDetailIdentity {
	readonly label: string
	readonly exceptionType: string
	readonly message: string
	readonly serviceName: string
}

/** The fingerprint across its whole lookback, from error_events alone. */
export interface ErrorDetailSummary {
	readonly timeRange: TimeRange
	readonly occurrences: number
	readonly firstSeen: string
	readonly lastSeen: string
	readonly services: readonly string[]
	readonly serviceCount: number
	/** Occurrences that recorded no exception: a span with status Error and nothing else. */
	readonly noExceptionCount: number
}

/**
 * An occurrence with no span, as its error row recorded it: there is no trace to
 * sample it by, so it is read from error_events and carries no span facts.
 */
export interface ErrorDetailSpanlessOccurrence {
	readonly timestamp: string
	readonly serviceName: string
	readonly label: string
	readonly exceptionType: string
	readonly message: string
	/** Set when the record carried trace context; the trace may still not be stored. */
	readonly traceId?: string
}

/** Another fingerprint raised in the same sampled traces, e.g. the cause a wrapper wraps. */
export interface ErrorDetailRelated {
	readonly fingerprintHash: string
	readonly label: string
	readonly serviceName: string
	readonly traces: number
}

export interface ErrorDetailOutput {
	readonly fingerprintHash: string
	readonly timeRange: TimeRange
	readonly summary?: ErrorDetailSummary
	/** True when the sample window was moved to end at the fingerprint's last occurrence. */
	readonly anchored?: boolean
	readonly related?: ReadonlyArray<ErrorDetailRelated>
	/** Absent when no sampled trace was found in the window. */
	readonly error?: ErrorDetailIdentity
	readonly traces: ReadonlyArray<ErrorDetailTrace>
	/** The newest occurrences with no span in the sample window; absent when there are none. */
	readonly spanlessOccurrences?: ReadonlyArray<ErrorDetailSpanlessOccurrence>
	readonly timeseries?: ReadonlyArray<{ bucket: string; count: number }>
}

/** "{}" is what some SDKs put in a status message when they had nothing to say. */
const meaningful = (text: string | undefined): string => {
	const trimmed = Str.trim(text ?? "")
	return trimmed === "{}" || trimmed === "[]" || trimmed === "null" ? "" : trimmed
}

interface SummaryIdentity {
	readonly errorLabel: string
	readonly exceptionType: string
	readonly exceptionMessage: string
	readonly statusMessage: string
	readonly services: readonly string[]
}

/** Newest sampled occurrence first, then the error_events summary for whatever it lacks. */
const identityOf = (
	head: ErrorDetailTracesRow | undefined,
	summary: SummaryIdentity | undefined,
): ErrorDetailIdentity | undefined => {
	if (head === undefined && summary === undefined) return undefined
	const label =
		head?.errorLabel || summary?.errorLabel || head?.exceptionType || summary?.exceptionType || ""
	const spanLabel =
		head === undefined
			? ""
			: spanErrorLabel({
					spanName: head.errorSpanName ?? "",
					httpMethod: head.errorHttpMethod ?? "",
					httpRoute: head.errorHttpRoute ?? "",
					httpStatus: head.errorHttpStatus ?? "",
				})
	return {
		label: isUnlabelledError(label) && spanLabel !== "" ? spanLabel : label,
		exceptionType: head?.exceptionType || summary?.exceptionType || "",
		message:
			meaningful(head?.exceptionMessage) ||
			meaningful(head?.errorMessage) ||
			meaningful(summary?.exceptionMessage) ||
			meaningful(summary?.statusMessage),
		serviceName: head?.errorServiceName || summary?.services[0] || "",
	}
}

const SEVERITY_RANK: ReadonlyMap<string, number> = new Map([
	["FATAL", 0],
	["ERROR", 1],
	["WARN", 2],
	["WARNING", 2],
])
const severityRank = (severity: string): number => SEVERITY_RANK.get(Str.toUpperCase(severity)) ?? 3

/** Error-level logs first (then newest first): a trace's last Info line is rarely the clue. */
export const errorFirstLogs = <L extends { readonly severityText: string; readonly timestamp: string }>(
	logs: ReadonlyArray<L>,
): ReadonlyArray<L> =>
	[...logs].sort((a, b) => {
		const bySeverity = Num.subtract(severityRank(a.severityText), severityRank(b.severityText))
		if (bySeverity !== 0) return bySeverity
		return a.timestamp < b.timestamp ? 1 : a.timestamp > b.timestamp ? -1 : 0
	})

const ANCHOR_SLACK_MS = Num.multiply(60, 1000)
const RELATED_SLACK_MS = Num.multiply(Num.multiply(5, 60), 1000)

/** The same width as `range`, ending just after `lastSeen`. */
const rangeEndingAt = (range: TimeRange, lastSeen: DateTime.Utc): TimeRange | undefined => {
	const lastMs = DateTime.toEpochMillis(lastSeen)
	const width = Num.subtract(parseWarehouseDateTime(range.endTime), parseWarehouseDateTime(range.startTime))
	if (Number.isNaN(width)) return undefined
	return {
		startTime: formatWarehouseDateTime(Num.subtract(lastMs, width)),
		endTime: formatWarehouseDateTime(Num.sum(lastMs, ANCHOR_SLACK_MS)),
	}
}

export const errorDetail = Effect.fn("Observability.errorDetail")(function* (input: {
	readonly fingerprintHash: string
	readonly timeRange: TimeRange
	/**
	 * When set, the summary reads this (longer) range and the samples move to a window of
	 * `timeRange`'s width ending at the last occurrence: a default "last 6h" missed every
	 * fingerprint that had gone quiet, and agents read that as "no traces".
	 */
	readonly anchorWithin?: TimeRange
	readonly service?: string
	readonly includeTimeseries?: boolean
	readonly limit?: number
}) {
	const executor = yield* WarehouseExecutor
	const limit = input.limit ?? 5

	yield* Effect.annotateCurrentSpan({
		"maple.error_detail.fingerprint_hash": input.fingerprintHash,
		"maple.query.service": input.service ?? "all",
	})

	if (executor.warmRoute !== undefined) {
		yield* executor.warmRoute
	}

	const summaryRange = input.anchorWithin ?? input.timeRange
	const fetchSummary = executor
		.compiledQuery(
			CH.compile(
				CH.errorFingerprintSummaryQuery({
					fingerprintHash: input.fingerprintHash,
					services: input.service ? [input.service] : undefined,
				}),
				{ orgId: executor.orgId, startTime: summaryRange.startTime, endTime: summaryRange.endTime },
			),
			{ profile: "list", context: "errorFingerprintSummary" },
		)
		.pipe(Effect.map((rows) => Arr.findFirst(rows, (row) => row.occurrences > 0)))

	const fetchTracesAndCorrelated = (sampleRange: TimeRange) =>
		Effect.gen(function* () {
			const tracesResult = yield* executor.query(
				"error_detail_traces",
				{
					fingerprint_hash: input.fingerprintHash,
					start_time: sampleRange.startTime,
					end_time: sampleRange.endTime,
					...(input.service && { services: input.service }),
					limit,
				},
				{ profile: "list" },
			)
			const traces = tracesResult.data
			const [logsResults, related] = yield* Effect.all(
				[
					pipe(
						traces,
						Arr.take(3),
						Effect.forEach(
							(t) =>
								executor.query(
									"list_logs",
									{
										trace_id: t.traceId,
										// Wider than the 5 shown, so error-level lines can be picked out of it.
										limit: 20,
										...(logRangeAround(t.startTime) ?? {
											start_time: sampleRange.startTime,
											end_time: sampleRange.endTime,
										}),
									},
									{ profile: "list" },
								),
							{ concurrency: "unbounded" },
						),
					),
					relatedFingerprints(input.fingerprintHash, traces),
				],
				{ concurrency: 2 },
			)
			return { traces, logsResults, related }
		})

	// Skipped when the summary covers the sample window and counted none, so data that has none pays nothing.
	const fetchSpanless = (sampleRange: TimeRange) =>
		executor
			.compiledQuery(
				CH.compile(
					CH.errorDetailSpanlessOccurrencesQuery({
						fingerprintHash: input.fingerprintHash,
						services: input.service ? [input.service] : undefined,
						limit,
					}),
					{ orgId: executor.orgId, startTime: sampleRange.startTime, endTime: sampleRange.endTime },
				),
				{ profile: "list", context: "errorDetailSpanlessOccurrences" },
			)
			.pipe(
				Effect.map(
					Arr.map((row): ErrorDetailSpanlessOccurrence => ({
						timestamp: DateTime.formatIso(row.timestamp),
						serviceName: row.serviceName,
						label: row.errorLabel,
						exceptionType: row.exceptionType,
						message: meaningful(row.exceptionMessage),
						...Option.match(row.traceId, {
							onNone: () => undefined,
							onSome: (traceId) => ({ traceId }),
						}),
					})),
				),
			)

	const fetchTimeseries = (sampleRange: TimeRange) =>
		input.includeTimeseries
			? executor
					.query(
						"errors_timeseries",
						{
							fingerprint_hash: input.fingerprintHash,
							start_time: sampleRange.startTime,
							end_time: sampleRange.endTime,
							...(input.service && { services: input.service }),
						},
						{ profile: "aggregation" },
					)
					.pipe(
						Effect.map((r) =>
							pipe(
								r.data,
								Arr.map((p) => ({
									bucket: warehouseDateTimeToIso(p.bucket),
									count: p.count,
								})),
							),
						),
					)
			: Effect.undefined

	let summaryRow: Option.Option<{
		readonly occurrences: number
		readonly firstSeen: DateTime.Utc
		readonly lastSeen: DateTime.Utc
		readonly errorLabel: string
		readonly exceptionType: string
		readonly exceptionMessage: string
		readonly statusMessage: string
		readonly serviceCount: number
		readonly services: ReadonlyArray<string>
		readonly noExceptionCount: number
		readonly spanlessCount: number
	}>
	let anchoredRange: TimeRange | undefined
	let sampleRange: TimeRange
	let traces: ReadonlyArray<ErrorDetailTracesRow>
	let logsResults: ReadonlyArray<{ readonly data: ReadonlyArray<ListLogsRow> }>
	let related: ReadonlyArray<ErrorDetailRelated>
	let timeseries: ReadonlyArray<{ bucket: string; count: number }> | undefined

	if (input.anchorWithin !== undefined) {
		summaryRow = yield* fetchSummary
		anchoredRange = Option.isSome(summaryRow)
			? rangeEndingAt(input.timeRange, summaryRow.value.lastSeen)
			: undefined
		sampleRange = anchoredRange ?? input.timeRange
		const [tracesStage, ts] = yield* Effect.all(
			[fetchTracesAndCorrelated(sampleRange), fetchTimeseries(sampleRange)],
			{ concurrency: 2 },
		)
		traces = tracesStage.traces
		logsResults = tracesStage.logsResults
		related = tracesStage.related
		timeseries = ts
	} else {
		sampleRange = input.timeRange
		const [summary, tracesStage, ts] = yield* Effect.all(
			[fetchSummary, fetchTracesAndCorrelated(sampleRange), fetchTimeseries(sampleRange)],
			{ concurrency: 3 },
		)
		summaryRow = summary
		traces = tracesStage.traces
		logsResults = tracesStage.logsResults
		related = tracesStage.related
		timeseries = ts
	}

	yield* Effect.annotateCurrentSpan({
		"maple.error_detail.occurrences": Option.match(summaryRow, {
			onNone: () => 0,
			onSome: (row) => row.occurrences,
		}),
		"maple.error_detail.anchored": anchoredRange !== undefined,
		"result.traceCount": traces.length,
	})

	const summary: ErrorDetailSummary | undefined = Option.match(summaryRow, {
		onNone: () => undefined,
		onSome: (row) => ({
			timeRange: summaryRange,
			occurrences: row.occurrences,
			firstSeen: DateTime.formatIso(row.firstSeen),
			lastSeen: DateTime.formatIso(row.lastSeen),
			services: row.services,
			serviceCount: row.serviceCount,
			noExceptionCount: row.noExceptionCount,
		}),
	})

	// The summary's count only speaks for its own window, and an anchored sample can start before
	// it. Its end is not compared: it overshoots by the anchor slack alone, past the last occurrence.
	const summaryCoversSample =
		parseWarehouseDateTime(sampleRange.startTime) >= parseWarehouseDateTime(summaryRange.startTime)
	const mayHaveSpanless = !summaryCoversSample || Option.exists(summaryRow, (row) => row.spanlessCount > 0)
	const spanlessOccurrences = mayHaveSpanless ? yield* fetchSpanless(sampleRange) : []

	const error = identityOf(traces[0], Option.getOrUndefined(summaryRow))
	const output: ErrorDetailOutput = {
		fingerprintHash: input.fingerprintHash,
		timeRange: sampleRange,
		...Option.match(Option.fromUndefinedOr(summary), {
			onNone: () => undefined,
			onSome: (summary) => ({ summary }),
		}),
		anchored: anchoredRange !== undefined,
		related,
		...Option.match(Option.fromUndefinedOr(error), {
			onNone: () => undefined,
			onSome: (error) => ({ error }),
		}),
		traces: pipe(
			traces,
			Arr.map((t, i): ErrorDetailTrace => ({
				traceId: t.traceId,
				rootSpanName: t.rootSpanName,
				// No `Number(...)` / `String(...)`: the row already decoded through
				// the compiled query's schema, which is what coerces the wire form.
				durationMs: Num.divideUnsafe(t.durationMicros, 1000),
				spanCount: t.spanCount,
				services: t.services,
				startTime: t.startTime,
				errorMessage: t.errorMessage ?? "",
				errorSpan: errorSpanOf(t),
				logs: pipe(
					errorFirstLogs(
						Arr.map(logsResults[i]?.data ?? [], (l) => ({
							timestamp: l.timestamp,
							severityText: l.severityText || "INFO",
							body: l.body,
							...withKeyLogAttributes(l),
						})),
					),
					Arr.take(5),
				),
			})),
		),
		...(spanlessOccurrences.length > 0 && { spanlessOccurrences }),
		...(timeseries !== undefined && { timeseries }),
	}
	return output
})

/** Fingerprints that fired inside the sampled traces too, read over just those traces' span. */
const relatedFingerprints = Effect.fn("Observability.relatedFingerprints")(function* (
	fingerprintHash: string,
	traces: ReadonlyArray<ErrorDetailTracesRow>,
) {
	if (traces.length === 0) return []
	const starts = Arr.filter(
		Arr.map(traces, (t) => parseWarehouseDateTime(t.startTime)),
		(ms) => !Number.isNaN(ms),
	)
	if (starts.length === 0) return []
	const maxDurationMs = Num.ReducerMax.combineAll(
		Arr.map(traces, (t) => Num.divideUnsafe(t.durationMicros, 1000)),
	)
	const executor = yield* WarehouseExecutor
	const rows = yield* executor.compiledQuery(
		CH.compile(
			CH.errorCooccurringFingerprintsQuery({
				fingerprintHash,
				traceIds: Arr.map(traces, (t) => t.traceId),
			}),
			{
				orgId: executor.orgId,
				startTime: formatWarehouseDateTime(
					Num.subtract(Num.ReducerMin.combineAll(starts), RELATED_SLACK_MS),
				),
				endTime: formatWarehouseDateTime(
					Num.sum(Num.sum(Num.ReducerMax.combineAll(starts), maxDurationMs), RELATED_SLACK_MS),
				),
			},
		),
		{ profile: "list", context: "errorCooccurringFingerprints" },
	)
	return Arr.map(rows, (row): ErrorDetailRelated => ({
		fingerprintHash: row.fingerprintHash,
		label: row.errorLabel,
		serviceName: row.serviceName,
		traces: row.traces,
	}))
})
