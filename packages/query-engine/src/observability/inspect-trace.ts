import {
	Number as Num,
	Array as Arr,
	Clock,
	Effect,
	HashMap,
	HashSet,
	Option,
	Schema,
	pipe,
	Record as Rec,
	String as Str,
} from "effect"
import { TraceId, SpanId } from "@maple/primitives"
import { WarehouseExecutor, type WarehouseExecutorApi } from "./WarehouseExecutor"
import type { InspectTraceOutput, SpanNode, TimeRange } from "./types"
import { toLogEntry } from "./row-mappers"
import { withKeyLogAttributes } from "./search-logs"
import { parseProjectedAttributes } from "@maple/query-client"
import {
	TRACE_LOOKUP_MAX_HOURS,
	completeTraceBounds,
	locateTrace,
	traceBoundsWithin,
	type TraceBounds,
} from "./locate-trace"
import * as CH from "../ch"

import { formatWarehouseDateTime, parseWarehouseDateTime } from "../datetime"
const SKIP_ATTR_PREFIXES = ["http.request.header.", "http.response.header.", "signoz."]
const SKIP_ATTR_KEYS = HashSet.fromIterable([
	"http.request.method",
	"url.scheme",
	"url.full",
	"url.path",
	"http.route",
	"http.response.status_code",
	"user_agent.original",
	"server.address",
	"server.port",
	"client.address",
])

/** Keys the trace tree drops by default: the span name already shows them, or they are header noise. */
export const isRedundantTreeAttribute = (key: string): boolean =>
	HashSet.has(SKIP_ATTR_KEYS, key) || Arr.some(SKIP_ATTR_PREFIXES, (p) => Str.startsWith(p)(key))

const treeAttributes = (raw: string | undefined, keepAll: boolean): Record<string, string> => {
	const parsed = parseProjectedAttributes(raw)
	return keepAll ? parsed : Rec.filter(parsed, (_, key) => !isRedundantTreeAttribute(key))
}

type MutableSpanNode = SpanNode & { children: MutableSpanNode[] }

export interface InspectTraceOptions {
	/**
	 * Approximate timestamp for the trace. When provided, the underlying
	 * `span_hierarchy` and `list_logs` queries are bounded to a window around
	 * it so ClickHouse can prune partitions instead of scanning the full
	 * retention window. Strongly recommended for traces older than the
	 * default fallback window.
	 */
	readonly timestampHint?: Date
	/** Padding around the hint, or around the located trace's bounds. Defaults to 1h. */
	readonly rangeHours?: number
	/** An explicit window to read the trace from; wins over `timestampHint`. */
	readonly timeRange?: TimeRange
	/**
	 * How far back `trace_index` is searched when there is no hint (or the hint
	 * missed); the tree is then read from the trace's own bounds. The org's traces
	 * read horizon where the caller knows it, else the longest retention (730 days).
	 */
	readonly widenedLookbackHours?: number
	/**
	 * Keep every projected span attribute, including the HTTP method, route,
	 * status and URL keys the default view drops as redundant with the span name.
	 */
	readonly includeAttributes?: boolean
}

const decodeSpanId = Schema.decodeUnknownOption(SpanId)
const DEFAULT_RANGE_HOURS = 1
/** How far below a hint the trace index is searched when the hint misses. */
const HINT_LOOKBACK_SLACK_HOURS = 24
const HOUR_MS = Num.multiply(Num.multiply(60, 60), 1000)
/** How far either side of a hinted window the index is checked for more of the trace. */
const HINT_CHECK_REACH_MS = Num.multiply(24, HOUR_MS)
// The wider read and the span count are extras: they share what is left of this budget, so a
// slow warehouse answers with the spans in hand, not past the caller's deadline (MCP: 120 s).
const EXTRAS_DEADLINE_MS = 100_000

interface QueryRange {
	readonly start_time: string
	readonly end_time: string
}

const windowAround = (centerMs: number, halfWidthHours: number): QueryRange => ({
	start_time: formatWarehouseDateTime(Num.subtract(centerMs, Num.multiply(halfWidthHours, HOUR_MS))),
	end_time: formatWarehouseDateTime(Num.sum(centerMs, Num.multiply(halfWidthHours, HOUR_MS))),
})

const queryRangeToScan = (range: QueryRange) => ({ startTime: range.start_time, endTime: range.end_time })

const readTrace = (executor: WarehouseExecutorApi, traceId: string, range: QueryRange) =>
	Effect.all(
		[
			executor.query("span_hierarchy", { trace_id: traceId, ...range }, { profile: "list" }),
			executor.query("list_logs", { trace_id: traceId, limit: 50, ...range }, { profile: "list" }),
		],
		{ concurrency: "unbounded" },
	)

type TraceRows = Effect.Success<ReturnType<typeof readTrace>>

const NO_TRACE: TraceRows = [{ data: [] }, { data: [] }]

interface TraceWindowRead {
	readonly result: TraceRows
	readonly scanned: { readonly startTime: string; readonly endTime: string; readonly widened: boolean }
	/** The wider window whose read hit the span cap, when the hinted spans were kept instead. */
	readonly cappedIn?: QueryRange
	/** The trace runs past the window read and the wider read gave no answer: these are not all its spans. */
	readonly partial?: true
}

const overCap = (read: TraceWindowRead) => read.result[0].data.length > CH.SPAN_HIERARCHY_MAX_SPANS

export const inspectTrace = Effect.fn("Observability.inspectTrace")(function* (
	traceId: string,
	options?: InspectTraceOptions,
) {
	const executor = yield* WarehouseExecutor
	yield* Effect.annotateCurrentSpan("maple.trace.id", traceId)
	const decodedTraceId = yield* Schema.decodeEffect(TraceId)(traceId)

	const nowMs = yield* Clock.currentTimeMillis
	const rangeHours = options?.rangeHours ?? DEFAULT_RANGE_HOURS
	const hintMs = options?.timestampHint?.getTime()
	const widenedHours = options?.widenedLookbackHours ?? TRACE_LOOKUP_MAX_HOURS
	const oldestMs = Num.ReducerMin.combine(
		Num.subtract(nowMs, Num.multiply(widenedHours, HOUR_MS)),
		hintMs === undefined ? nowMs : Num.subtract(hintMs, Num.multiply(HINT_LOOKBACK_SLACK_HOURS, HOUR_MS)),
	)
	const probed = { startTime: formatWarehouseDateTime(oldestMs), endTime: formatWarehouseDateTime(nowMs) }
	yield* Effect.annotateCurrentSpan(
		"maple.query.narrow_by_time",
		options?.timeRange != null || hintMs !== undefined,
	)

	const read = (range: QueryRange, widened: boolean) =>
		Effect.map(readTrace(executor, traceId, range), (result): TraceWindowRead => ({
			result,
			scanned: { ...queryRangeToScan(range), widened },
		}))
	// The trace's own bounds, padded like a hint so logs written after the last span start stay in.
	const locateThenRead = (widened: boolean, onMiss: TraceWindowRead) =>
		Effect.flatMap(locateTrace(traceId, { nowMs, oldestMs }), (found) => {
			switch (found._tag) {
				case "Missing":
					return Effect.succeed(onMiss)
				// A tier ran past its budget before the trace was found: read the whole lookback
				// window rather than report a miss; that read's own budget error surfaces as itself.
				case "Incomplete":
					return read({ start_time: probed.startTime, end_time: probed.endTime }, widened)
				case "Found":
					return read(
						{
							start_time: formatWarehouseDateTime(
								Num.subtract(found.bounds.startMs, Num.multiply(rangeHours, HOUR_MS)),
							),
							end_time: formatWarehouseDateTime(
								Num.sum(found.bounds.endMs, Num.multiply(rangeHours, HOUR_MS)),
							),
						},
						widened,
					)
			}
		})

	// The hinted range grown to the trace's index bounds, when the trace runs past it: a day either
	// side is checked, then each side the trace reaches is walked on. None when it fits or the check
	// failed: it never fails the read. Spans a whole empty day from the rest are not seen.
	const widerRange = (range: QueryRange) => {
		const startMs = parseWarehouseDateTime(range.start_time)
		const endMs = parseWarehouseDateTime(range.end_time)
		const hinted = { startMs, endMs }
		const checked = {
			startMs: Num.subtract(startMs, HINT_CHECK_REACH_MS),
			endMs: Num.sum(endMs, HINT_CHECK_REACH_MS),
		}
		const fits = (bounds: TraceBounds) => bounds.startMs >= startMs && bounds.endMs <= endMs
		return traceBoundsWithin(traceId, checked).pipe(
			Effect.map(Option.filter((bounds) => !fits(bounds))),
			Effect.flatMap((past) =>
				Effect.transposeOption(
					Option.map(past, (seen) =>
						completeTraceBounds(traceId, seen, hinted, checked, { oldestMs, newestMs: nowMs }),
					),
				),
			),
			Effect.map(
				Option.map((bounds): QueryRange => ({
					start_time: formatWarehouseDateTime(
						Num.ReducerMin.combine(
							startMs,
							Num.subtract(bounds.startMs, Num.multiply(rangeHours, HOUR_MS)),
						),
					),
					end_time: formatWarehouseDateTime(
						Num.ReducerMax.combine(
							endMs,
							Num.sum(bounds.endMs, Num.multiply(rangeHours, HOUR_MS)),
						),
					),
				})),
			),
			Effect.tapError((error) => Effect.logWarning("trace window check failed", error)),
			Effect.orElseSucceed((): Option.Option<QueryRange> => Option.none()),
		)
	}

	// `extra` until the shared budget runs out: None then, and the caller keeps what it has.
	const withinBudget = <A, E, R>(extra: Effect.Effect<Option.Option<A>, E, R>, step: string) =>
		Effect.flatMap(Clock.currentTimeMillis, (currentMs) =>
			extra.pipe(
				Effect.timeoutOption(
					Num.ReducerMax.combine(0, Num.subtract(Num.sum(nowMs, EXTRAS_DEADLINE_MS), currentMs)),
				),
				Effect.tap((answer) =>
					Option.isNone(answer) ? Effect.logWarning(`${step} ran out of time`) : Effect.void,
				),
				Effect.map(Option.flatten),
			),
		)

	// An explicit window is read as given. A hint reads the hour around it, locating the trace
	// in `trace_index` only on a miss. Without either, the trace is located first: reading a
	// default day of spans and logs to find it cost seconds on a busy org.
	const readWindow = Effect.gen(function* () {
		if (options?.timeRange != null)
			return yield* read(
				{ start_time: options.timeRange.startTime, end_time: options.timeRange.endTime },
				false,
			)
		if (hintMs === undefined)
			return yield* locateThenRead(false, { result: NO_TRACE, scanned: { ...probed, widened: false } })
		const hinted = windowAround(hintMs, rangeHours)
		// One index probe beside the hinted read tells a trace that ran past the hint's window.
		const [first, wider] = yield* Effect.all([read(hinted, false), widerRange(hinted)], {
			concurrency: "unbounded",
		})
		if (first.result[0].data.length === 0)
			return yield* locateThenRead(true, { ...first, scanned: { ...probed, widened: true } })
		if (Option.isNone(wider)) return first
		// Past the cap already: a wider read could only be past it too, so only the count is needed.
		if (overCap(first)) return { ...first, cappedIn: wider.value }
		// The hinted spans are already in hand: a failed wide read must not lose them.
		const wide = yield* withinBudget(
			read(wider.value, true).pipe(
				Effect.tapError((error) => Effect.logWarning("widened trace read failed", error)),
				Effect.option,
			),
			"widened trace read",
		)
		if (Option.isNone(wide)) return { ...first, partial: true }
		// Past the cap the wide read holds only the trace's earliest spans, which may leave out
		// the ones around the hint: keep those, and count the trace over the wider window.
		return overCap(wide.value) ? { ...first, cappedIn: wider.value } : wide.value
	})
	const {
		result: [spansResult, logsResult],
		scanned,
		cappedIn,
		partial,
	} = yield* readWindow

	// The pipe reads one sentinel row past the cap: more rows than the cap means a truncated trace.
	const truncated = spansResult.data.length > CH.SPAN_HIERARCHY_MAX_SPANS || cappedIn !== undefined
	const countedWindow = cappedIn === undefined ? scanned : queryRangeToScan(cappedIn)
	const spans = Arr.take(spansResult.data, CH.SPAN_HIERARCHY_MAX_SPANS)

	const droppedParentByRawId = new Map<string, string>()

	const toSpanNode = (span: (typeof spans)[number]): Option.Option<MutableSpanNode> => {
		const decoded = decodeSpanId(Str.trim(span.spanId))
		if (Option.isNone(decoded)) {
			if (span.spanId !== "" && span.parentSpanId !== "") {
				droppedParentByRawId.set(span.spanId, span.parentSpanId)
			}
			return Option.none()
		}
		const attributes = treeAttributes(span.spanAttributes, options?.includeAttributes === true)
		const resourceAttributes = parseProjectedAttributes(span.resourceAttributes)
		return Option.some({
			spanId: decoded.value,
			parentSpanId:
				Str.trim(span.parentSpanId) !== "" ? Str.trim(span.parentSpanId) : span.parentSpanId,
			spanName: span.spanName,
			...(span.rawSpanName !== undefined && span.rawSpanName !== span.spanName
				? { rawSpanName: span.rawSpanName }
				: undefined),
			serviceName: span.serviceName,
			spanKind: span.spanKind,
			durationMs: span.durationMs,
			startTime: span.startTime,
			statusCode: span.statusCode,
			statusMessage: span.statusMessage,
			attributes,
			resourceAttributes,
			children: [],
		})
	}

	const nodes: MutableSpanNode[] = Arr.getSomes(Arr.map(spans, toSpanNode))

	// Index by spanId (use string keys for parentSpanId lookup compatibility)
	const nodeMap = HashMap.fromIterable(
		pipe(
			nodes,
			Arr.map((n) => [n.spanId as string, n] as const),
		),
	)

	// Re-parent across any dropped intermediate span so its children stay attached
	// to its own surviving ancestor instead of being promoted to extra trace roots.
	const findParent = (parentSpanId: string): Option.Option<MutableSpanNode> => {
		let current: string | undefined = parentSpanId
		const seen = new Set<string>()
		while (current && !seen.has(current)) {
			seen.add(current)
			const direct = HashMap.get(nodeMap, current)
			if (Option.isSome(direct)) return direct
			const trimmed = Str.trim(current)
			if (trimmed !== current && trimmed !== "") {
				const trimmedHit = HashMap.get(nodeMap, trimmed)
				if (Option.isSome(trimmedHit)) return trimmedHit
			}
			current = droppedParentByRawId.get(current)
		}
		return Option.none()
	}

	// Link children and collect roots, rejecting any edge that would close a cycle.
	const parentOf = new Map<MutableSpanNode, MutableSpanNode>()
	const createsCycle = (child: MutableSpanNode, candidateParent: MutableSpanNode): boolean => {
		let cur: MutableSpanNode | undefined = candidateParent
		while (cur !== undefined) {
			if (cur === child) return true
			cur = parentOf.get(cur)
		}
		return false
	}
	const roots = pipe(
		nodes,
		Arr.filter((node) => {
			if (node.parentSpanId) {
				const parent = findParent(node.parentSpanId)
				if (Option.isSome(parent) && !createsCycle(node, parent.value)) {
					parent.value.children.push(node)
					parentOf.set(node, parent.value)
					return false
				}
				return true
			}
			return true
		}),
	)

	const serviceCount = pipe(
		nodes,
		Arr.map((s) => s.serviceName),
		Arr.dedupe,
	).length

	// Counted over the window the spans were read from; a failed or late count leaves it unknown,
	// and so does a partial read, whose spans are not the trace's total.
	const totalSpanCount = truncated
		? yield* withinBudget(
				executor
					.compiledQueryFirst(
						CH.compile(CH.traceSpanCountQuery({ traceId, narrowByTime: true }), {
							orgId: executor.orgId,
							startTime: countedWindow.startTime,
							endTime: countedWindow.endTime,
						}),
						{ profile: "list", context: "traceSpanCount" },
					)
					.pipe(
						Effect.map(Option.map((row) => row.spanCount)),
						Effect.tapError((error) => Effect.logWarning("trace span count failed", error)),
						Effect.orElseSucceed(() => Option.none<number>()),
					),
				"trace span count",
			)
		: partial === true
			? Option.none<number>()
			: Option.some(spans.length)

	yield* Effect.annotateCurrentSpan({
		"result.spanCount": nodes.length,
		"result.serviceCount": serviceCount,
		"result.truncated": truncated,
	})

	return {
		traceId: decodedTraceId,
		serviceCount,
		spanCount: nodes.length,
		truncated,
		...(Option.isSome(totalSpanCount) ? { totalSpanCount: totalSpanCount.value } : undefined),
		rootDurationMs: roots[0]?.durationMs ?? 0,
		spans: roots,
		scanned,
		logs: pipe(
			logsResult.data,
			Arr.take(20),
			Arr.map((row) => ({ ...toLogEntry(row), ...withKeyLogAttributes(row) })),
		),
	} satisfies InspectTraceOutput
})
