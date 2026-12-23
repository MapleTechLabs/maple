import { dashboardPage } from "./dashboard-page"
import { CH } from "@maple/query-engine"
import { isRedundantTreeAttribute, type SpanNode } from "@maple/query-engine/observability"
import type { InspectTraceOutput, TraceSpanOutput } from "@maple/mcp-outputs"
import { formatDurationFromMs, logAttributeLines, toSecondTimestamp, untrustedText } from "./format"
import { logTimes } from "./format-query-result"
import { oneIn } from "./span-detail-fields"
import { selectOverviewSpans, type OverviewOptions } from "./span-tree"
import { logWindowAround } from "./time"
import { doc, type DocBlock, type ToolDoc } from "./tool-doc"
import { Number as Num, Array as Arr, Option, Record as Rec, String as Str } from "effect"

export interface TraceOverviewLog {
	readonly timestamp: string
	readonly severityText: string
	readonly serviceName: string
	readonly body: string
	readonly spanId: string
	/** Cause-bearing attributes (`log.error`, `exception.*`, ...), when the log has any. */
	readonly keyAttributes?: Readonly<Record<string, string>>
}

export interface TraceOverviewInput {
	readonly traceId: string
	readonly serviceCount: number
	readonly spanCount: number
	readonly rootDurationMs: number
	readonly spans: ReadonlyArray<SpanNode>
	readonly logs: ReadonlyArray<TraceOverviewLog>
	readonly logsTruncated?: boolean
	/** Max spans to render before collapsing the rest (see `selectOverviewSpans`). */
	readonly budget: number
	readonly options?: OverviewOptions
	/** The `timestamp` hint the scan was narrowed around, echoed for follow-up calls. */
	readonly timestamp?: string
	readonly scanned?: Output["scanned"]
	/** True when the trace stores more spans than the read carried (`spanCount` is the cap). */
	readonly capped?: boolean
	/** True when a capped read kept the spans around the hint rather than the earliest. */
	readonly keptHintWindow?: boolean
	/** True when a hinted read could not confirm the trace fits the window read. */
	readonly boundsUnchecked?: boolean
	/** Spans the trace stores, when `capped` and the count finished. */
	readonly storedSpanCount?: number
	/** False when event counts and sample rates could not be read. */
	readonly signalsRead?: boolean
}

type Output = typeof InspectTraceOutput.Type
type Rollup = NonNullable<Output["rollup"]>[number]

const ROLLUP_ROWS = 15

/** Per (span name, service) totals over every span, longest total first. */
export function rollupSpanNames(roots: ReadonlyArray<SpanNode>): Array<Rollup> {
	const byKey = new Map<string, Rollup>()
	const stack = [...roots]
	for (let node = stack.pop(); node !== undefined; node = stack.pop()) {
		stack.push(...node.children)
		const key = `${node.serviceName}\u0000${node.spanName}`
		const prev = byKey.get(key)
		byKey.set(key, {
			spanName: node.spanName,
			serviceName: node.serviceName,
			count: Num.increment(prev?.count ?? 0),
			totalDurationMs: Num.sum(prev?.totalDurationMs ?? 0, node.durationMs),
			maxDurationMs: Num.ReducerMax.combine(prev?.maxDurationMs ?? 0, node.durationMs),
			errorCount: Num.sum(prev?.errorCount ?? 0, node.statusCode === "Error" ? 1 : 0),
		})
	}
	return [...byKey.values()]
		.sort((a, b) => Num.subtract(b.totalDurationMs, a.totalDurationMs))
		.slice(0, ROLLUP_ROWS)
}

interface TraceMarks {
	readonly spans: number
	readonly eventSpans: number
	readonly events: number
	readonly exceptions: number
	readonly sampled: number
	readonly minRate: number
	readonly maxRate: number
}

const NO_MARKS: TraceMarks = {
	spans: 0,
	eventSpans: 0,
	events: 0,
	exceptions: 0,
	sampled: 0,
	minRate: Number.POSITIVE_INFINITY,
	maxRate: 0,
}

/** Event and sampling totals over every span read, collapsed ones included. */
export function traceMarks(roots: ReadonlyArray<SpanNode>): TraceMarks {
	let marks = NO_MARKS
	const stack = [...roots]
	for (let node = stack.pop(); node !== undefined; node = stack.pop()) {
		stack.push(...node.children)
		const rate = node.sampleRate
		marks = {
			spans: Num.increment(marks.spans),
			eventSpans: Num.sum(marks.eventSpans, node.events === undefined ? 0 : 1),
			events: Num.sum(marks.events, node.events?.count ?? 0),
			exceptions: Num.sum(marks.exceptions, node.events?.exceptionCount ?? 0),
			sampled: Num.sum(marks.sampled, rate === undefined ? 0 : 1),
			minRate: rate === undefined ? marks.minRate : Num.ReducerMin.combine(marks.minRate, rate),
			maxRate: rate === undefined ? marks.maxRate : Num.ReducerMax.combine(marks.maxRate, rate),
		}
	}
	return marks
}

/** The tree as a flat pre-order list with depths, so the output's JSON nesting is constant. */
export function flattenSpanTree(roots: ReadonlyArray<SpanNode>): Array<TraceSpanOutput> {
	const out: Array<TraceSpanOutput> = []
	const stack = Arr.map(roots, (node) => ({ node, depth: 0 })).reverse()
	for (let entry = stack.pop(); entry !== undefined; entry = stack.pop()) {
		const { children, ...span } = entry.node
		out.push({ ...span, depth: entry.depth })
		const depth = Num.increment(entry.depth)
		stack.push(...Arr.map(children, (node) => ({ node, depth })).reverse())
	}
	return out
}

interface TreeNode {
	readonly span: TraceSpanOutput
	readonly children: Array<TreeNode>
}

/** Rebuild the tree from the pre-order list: a span's parent is the last span one level up. */
export function spanTreeOf(spans: ReadonlyArray<TraceSpanOutput>): Array<TreeNode> {
	const roots: Array<TreeNode> = []
	const path: Array<TreeNode> = []
	for (const span of spans) {
		const node: TreeNode = { span, children: [] }
		path.length = Num.ReducerMin.combine(span.depth, path.length)
		const parent = path[Num.decrement(path.length)]
		if (parent === undefined) roots.push(node)
		else parent.children.push(node)
		path.push(node)
	}
	return roots
}

/**
 * Bound a trace to its overview: the output mirrors the rendered tree, not the full
 * (up to 5_000-span) tree, which keeps the response bounded.
 */
export function buildTraceOverview(input: TraceOverviewInput): Output {
	const overview = selectOverviewSpans(input.spans, input.budget, input.options)
	const marks = traceMarks(input.spans)
	const orphans = Arr.filter(input.spans, (root) => root.orphan === true).length
	return {
		traceId: input.traceId,
		serviceCount: input.serviceCount,
		spanCount: input.spanCount,
		rootDurationMs: input.rootDurationMs,
		spans: flattenSpanTree(overview.roots),
		renderedSpanCount: overview.renderedCount,
		totalSpanCount: overview.totalCount,
		truncated: overview.truncated,
		logs: input.logs,
		...(input.logsTruncated === true ? { logsTruncated: true } : undefined),
		omitted: Arr.map([...overview.omittedByParent], ([parentSpanId, omitted]) => ({
			parentSpanId,
			...omitted,
		})),
		errorsOnly: input.options?.errorsOnly === true,
		...Option.match(Option.fromUndefinedOr(input.timestamp), {
			onNone: () => undefined,
			onSome: (timestamp) => ({ timestamp }),
		}),
		...Option.match(Option.fromUndefinedOr(input.scanned), {
			onNone: () => undefined,
			onSome: (scanned) => ({ scanned }),
		}),
		...(overview.truncated ? { rollup: rollupSpanNames(input.spans) } : undefined),
		...(input.capped === true
			? {
					spanCap: {
						readSpanCount: input.spanCount,
						kept: input.keptHintWindow === true ? "hinted_window" : "earliest",
						maxSpans: CH.SPAN_HIERARCHY_MAX_SPANS,
						...Option.match(Option.fromUndefinedOr(input.storedSpanCount), {
							onNone: () => undefined,
							onSome: (storedSpanCount) => ({ storedSpanCount }),
						}),
					},
				}
			: undefined),
		...(marks.sampled > 0
			? {
					sampling: {
						sampledSpanCount: marks.sampled,
						minSampleRate: marks.minRate,
						maxSampleRate: marks.maxRate,
					},
				}
			: undefined),
		...(marks.eventSpans > 0
			? {
					events: {
						spanCount: marks.eventSpans,
						eventCount: marks.events,
						exceptionCount: marks.exceptions,
					},
				}
			: undefined),
		...Option.match(Option.fromUndefinedOr(input.signalsRead), {
			onNone: () => undefined,
			onSome: (signalsRead) => ({ signalsRead }),
		}),
		...(orphans > 0 ? { orphanSpanCount: orphans } : undefined),
		// Every root shown names a parent that was not read: the trace's real root is not among them.
		...(orphans > 0 && orphans === input.spans.length ? { rootMissing: true } : undefined),
		...(input.boundsUnchecked === true ? { boundsUnchecked: true } : undefined),
	}
}

/** How many of a span's event names the tree prints. */
const TREE_EVENT_NAMES = 4

/** A span's `events:` line and, when it recorded one, its first exception. */
const eventLines = (events: NonNullable<TraceSpanOutput["events"]>, indent: string): Array<string> => {
	const distinct = Arr.dedupe(events.names)
	const names = Arr.take(distinct, TREE_EVENT_NAMES)
	const more = distinct.length > names.length || events.count > events.names.length
	const exception = events.exception
	// The names can be missing (an undecodable column): the count still stands.
	const list =
		names.length === 0
			? ""
			: ` [${Arr.join(
					Arr.map(names, (name) => untrustedText(name, 40)),
					", ",
				)}${more ? ", …" : ""}]`
	return [
		`${indent}events: ${events.count}${list}`,
		...(exception === undefined
			? []
			: [
					`${indent}exception${events.exceptionCount > 1 ? ` (first of ${events.exceptionCount})` : ""}: ${exception.type === "" ? "(no type)" : untrustedText(exception.type, 80)}: ${untrustedText(exception.message, 160)}`,
				]),
	]
}

/** Not every span read carries the same weight, so the tree says which ones do. */
const hasMixedSampling = (output: Output): boolean =>
	output.sampling !== undefined &&
	(output.sampling.minSampleRate !== output.sampling.maxSampleRate ||
		output.sampling.sampledSpanCount < (output.totalSpanCount ?? output.spanCount))

const renderTree = (output: Output): string => {
	const omittedByParent = new Map(Arr.map(output.omitted, (entry) => [entry.parentSpanId, entry]))
	const mixedSampling = hasMixedSampling(output)
	const lines: Array<string> = []
	// Resource attributes are per service; print them once, on its first span.
	const servicesWithResource = new Set<string>()
	const renderNode = ({ span: node, children }: TreeNode, prefix: string, isLast: boolean): void => {
		const connector = prefix === "" ? "" : isLast ? "└── " : "├── "
		const status = node.statusCode === "Error" ? " [Error]" : node.statusCode === "Ok" ? " [Ok]" : ""
		// Full span id at the END of the line: readable label first, copyable id
		// last for `inspect_span` / `search_logs` follow-ups.
		lines.push(
			`${prefix}${connector}${node.spanName} — ${node.serviceName} (${formatDurationFromMs(node.durationMs)})${status}  span=${node.spanId}`,
		)
		const detailPrefix = `${prefix}${prefix === "" ? "" : isLast ? "    " : "│   "}`
		// Filters match the stored name, not the display rewrite. A 0 duration on a
		// parent is what the SDK reported (e.g. a frozen clock), not a render bug.
		const notes = [
			...(node.orphan === true
				? [`orphan: parent span=${untrustedText(node.parentSpanId, 32)} not found`]
				: []),
			...(node.rawSpanName === undefined ? [] : [`span_name="${node.rawSpanName}"`]),
			...(node.durationMs === 0 && children.length > 0 ? ["duration not recorded"] : []),
			...(mixedSampling && node.sampleRate !== undefined ? [`sampled ${oneIn(node.sampleRate)}`] : []),
		]
		if (notes.length > 0) lines.push(`${detailPrefix}    ${Arr.join(notes, ", ")}`)
		if (node.statusCode === "Error" && node.statusMessage) {
			lines.push(`${detailPrefix}    Status: ${untrustedText(node.statusMessage, 100)}`)
		}
		if (node.events !== undefined) lines.push(...eventLines(node.events, `${detailPrefix}    `))
		const attrs = Arr.filter(Rec.toEntries(node.attributes), ([k]) => !isRedundantTreeAttribute(k)).slice(
			0,
			5,
		)
		if (attrs.length > 0) {
			lines.push(
				`${detailPrefix}    {${Arr.join(
					Arr.map(attrs, ([k, v]) => `${k}=${untrustedText(v, 60)}`),
					", ",
				)}}`,
			)
		}
		const resourceAttrs = servicesWithResource.has(node.serviceName)
			? []
			: Rec.toEntries(node.resourceAttributes).slice(0, 5)
		if (resourceAttrs.length > 0) {
			servicesWithResource.add(node.serviceName)
			lines.push(
				`${detailPrefix}    resource: {${Arr.join(
					Arr.map(resourceAttrs, ([k, v]) => `${k}=${untrustedText(v, 60)}`),
					", ",
				)}}`,
			)
		}
		const omitted = omittedByParent.get(node.spanId)
		Arr.forEach(children, (child, i) => {
			renderNode(child, detailPrefix, i === Num.decrement(children.length) && omitted === undefined)
		})
		if (omitted !== undefined) {
			const omittedConnector = detailPrefix === "" ? "" : "└── "
			const label = omitted.count === 1 ? "span" : "spans"
			lines.push(
				`${detailPrefix}${omittedConnector}… +${omitted.count} more ${label} (${formatDurationFromMs(omitted.totalDurationMs)} total)`,
			)
		}
	}
	Arr.forEach(spanTreeOf(output.spans), (root) => renderNode(root, "", true))
	return Arr.join(lines, "\n")
}

const renderLogs = ({ logs, logsTruncated }: Output): string => {
	const times = logTimes(Arr.map(logs, (log) => log.timestamp))
	return Arr.join(
		[
			logsTruncated === true
				? `Related Logs (the newest ${logs.length}; the trace has more):`
				: `Related Logs (${logs.length}):`,
			...Arr.map(logs, (log, index) => {
				const time = times[index] ?? log.timestamp
				const sevUpper = Str.toUpperCase(log.severityText)
				const marker = sevUpper === "ERROR" || sevUpper === "FATAL" ? "●" : " "
				const spanRef = log.spanId ? ` span=${log.spanId}` : ""
				return `${marker} ${time} [${Str.padEnd(5)(log.severityText)}] ${log.serviceName}: ${untrustedText(log.body, 100)}${spanRef}${logAttributeLines(log.keyAttributes, "    ")}`
			}),
		],
		"\n",
	)
}

const isErrorSpan = (span: TraceSpanOutput): boolean => span.statusCode === "Error"

const plural = (count: number, noun: string): string => `${count} ${noun}${count === 1 ? "" : "s"}`

/** "5000 of 81234 spans read", or how the title counts a trace that fits one read. */
const spanCountText = (output: Output): string => {
	const cap = output.spanCap
	if (cap === undefined) return `${output.spanCount} spans`
	return cap.storedSpanCount === undefined
		? `${cap.readSpanCount} spans read, more stored`
		: `${cap.readSpanCount} of ${cap.storedSpanCount} spans read`
}

const capNotice = (output: Output, cap: NonNullable<Output["spanCap"]>): string => {
	const stored =
		cap.storedSpanCount === undefined
			? `This trace stores more spans than the ${cap.maxSpans} one read carries, and the total could not be counted`
			: `This trace stores ${cap.storedSpanCount} spans, more than the ${cap.maxSpans} one read carries`
	const from = output.scanned === undefined ? "" : ` from ${output.scanned.startTime} on`
	const were = cap.readSpanCount === 1 ? "was" : "were"
	const read =
		cap.kept === "hinted_window"
			? `only the ${plural(cap.readSpanCount, "span")} within an hour of \`timestamp\` ${were} read`
			: `the earliest ${plural(cap.readSpanCount, "span")}${from} ${were} read`
	return `${stored}: ${read}. The tree, the rollup and every count below cover only the spans read, not the whole trace.`
}

/** The read may not hold the whole trace, so a root it lacks may still be stored. */
const rootNotRead = (output: Output): boolean =>
	output.spanCap !== undefined || output.boundsUnchecked === true

/** What a reader must know before the tree: what it does not cover, and how to weigh it. */
const traceNotices = (output: Output): Array<string> => {
	const cap = output.spanCap
	const sampling = output.sampling
	const orphans = output.orphanSpanCount ?? 0
	const unchecked =
		output.boundsUnchecked === true && output.scanned !== undefined
			? ` Only ${output.scanned.startTime} to ${output.scanned.endTime} was read and the trace's own bounds could not be checked, so the parent may be stored outside that window: call again without \`timestamp\` to read the whole trace.`
			: ""
	const beyond = cap === undefined ? unchecked : " The parent may be among the spans that were not read."
	return [
		...(cap === undefined ? [] : [capNotice(output, cap)]),
		...(sampling === undefined
			? []
			: [
					hasMixedSampling(output)
						? `Sampled: ${plural(sampling.sampledSpanCount, "span")} of those read ${sampling.sampledSpanCount === 1 ? "carries" : "carry"} a sampling weight, from ${oneIn(sampling.minSampleRate)} to ${oneIn(sampling.maxSampleRate)} (marked per span). Span counts here are stored spans, not weighted estimates.`
						: `Sampled ${oneIn(sampling.maxSampleRate)}: this trace was kept by sampling and stands for about ${Number(sampling.maxSampleRate.toFixed(2))} like it. Span counts here are stored spans, not weighted estimates.`,
				]),
		...(output.rootMissing === true
			? [
					`${rootNotRead(output) ? "No span read is a trace root" : "The root span is missing: no span read is a trace root"}. The ${plural(orphans, "top-level span")} shown ${orphans === 1 ? "is an orphan" : "are orphans"}, each marked with the parent span id that was not found, and the trace has no root duration.${beyond}`,
				]
			: orphans > 0
				? [
						`${plural(orphans, "span")} ${orphans === 1 ? "names" : "name"} a parent that was not found among the spans read. ${orphans === 1 ? "It is shown as an extra root" : "They are shown as extra roots"} and marked \`orphan\`.${beyond}`,
					]
				: []),
		...(output.signalsRead === false
			? [
					"Span events and sampling could not be read for this trace, so no span is marked with them: their absence here means unknown. `inspect_span` still lists one span's events.",
				]
			: []),
	]
}

/**
 * The trace as a bounded span tree (+ related logs). Pure, from the output alone, so the exact
 * text (span-id suffixes, the "Showing N of M" note, `… +K more` markers) is unit-testable.
 */
export function renderTraceOverview(output: Output): ToolDoc {
	if (output.spanCount === 0) {
		const scanned = output.scanned
		const where =
			scanned !== undefined
				? ` (scanned ${scanned.startTime} to ${scanned.endTime}${scanned.widened ? ", widened past the first window" : ""})`
				: output.timestamp === undefined
					? " (scanned last 24h)"
					: ` within an hour of ${output.timestamp}`
		return {
			title: `Trace ${output.traceId}`,
			blocks: [],
			empty: {
				message: `No spans found for trace ${output.traceId}${where}.`,
				hints: [
					"Check the trace id is a full 32-hex trace id, not a span id or a prefix.",
					"For an older trace, pass `timestamp` from a search_traces row's Start column.",
				],
			},
		}
	}
	const truncated = output.truncated === true
	const policy = output.errorsOnly ? "error spans and their ancestors only" : "errors and longest first"
	const blocks: Array<DocBlock> = [doc.untrusted(renderTree(output))]
	blocks.push(
		doc.text(
			truncated
				? "Collapsed spans show as `… +K more`. Lines show a trimmed attribute set: `inspect_span` with a `span=` id lists every attribute; `search_traces` finds more."
				: "Lines show a trimmed attribute set: `inspect_span` with a `span=` id lists every attribute.",
		),
	)
	if (output.rollup !== undefined && output.rollup.length > 0) {
		blocks.push(
			doc.heading(
				output.spanCap === undefined
					? `Span names across all ${output.spanCount} spans (by total time)`
					: `Span names across the ${output.spanCount} spans read (by total time)`,
			),
			doc.table(
				["Span Name", "Service", "Count", "Total", "Max", "Errors"],
				Arr.map(output.rollup, (r) => [
					r.spanName,
					r.serviceName,
					String(r.count),
					formatDurationFromMs(r.totalDurationMs),
					formatDurationFromMs(r.maxDurationMs),
					r.errorCount === 0 ? "" : String(r.errorCount),
				]),
			),
		)
	}
	const events = output.events
	if (events !== undefined) {
		blocks.push(
			doc.text(
				`Span events: ${plural(events.spanCount, "span")} of those read recorded ${plural(events.eventCount, "event")} (${plural(events.exceptionCount, "exception")}), collapsed spans included. A span with events shows an \`events:\` line; \`inspect_span\` lists each event with its attributes.`,
			),
		)
	}
	if (output.logs.length > 0) blocks.push(doc.untrusted(renderLogs(output)))
	const services = [...new Set(Arr.map(output.spans, (span) => span.serviceName))]
	const focus = Option.getOrElse(Arr.findFirst(output.spans, isErrorSpan), () => output.spans[0])
	// An exception recorded on a span the first step does not already open.
	const thrower = Arr.findFirst(
		output.spans,
		(span) => (span.events?.exceptionCount ?? 0) > 0 && span.spanId !== focus?.spanId,
	)
	const notices = traceNotices(output)
	return {
		title: `Trace ${output.traceId} (${output.serviceCount} services, ${spanCountText(output)}, ${output.rootMissing !== true ? formatDurationFromMs(output.rootDurationMs) : rootNotRead(output) ? "root span not read" : "root span missing"})`,
		page: dashboardPage(["traces", output.traceId], { t: output.timestamp }),
		...(notices.length > 0 ? { notices } : undefined),
		scope: [
			["Around", output.timestamp],
			[
				"Scanned",
				output.scanned?.widened === true
					? `${output.scanned.startTime} to ${output.scanned.endTime} (widened)`
					: undefined,
			],
		],
		blocks,
		...(truncated
			? {
					truncation: {
						shown: output.renderedSpanCount ?? output.spanCount,
						total: output.spanCount,
						noun: `spans (${policy})`,
					},
				}
			: undefined),
		next: [
			...(focus === undefined
				? []
				: [
						doc.next(
							"inspect_span",
							{
								trace_id: output.traceId,
								span_id: focus.spanId,
								timestamp: Option.getOrUndefined(
									Option.map(Option.fromUndefinedOr(focus.startTime), toSecondTimestamp),
								),
							},
							focus.statusCode === "Error"
								? "every attribute of the first error span"
								: focus.orphan === true
									? "every attribute of the first top-level span"
									: "every attribute of the root span",
						),
					]),
			...Option.match(thrower, {
				onNone: () => [],
				onSome: (span) => [
					doc.next(
						"inspect_span",
						{
							trace_id: output.traceId,
							span_id: span.spanId,
							timestamp: Option.getOrUndefined(
								Option.map(Option.fromUndefinedOr(span.startTime), toSecondTimestamp),
							),
						},
						"the exception event this span recorded, with its attributes",
					),
				],
			}),
			...(output.logsTruncated === true || Arr.some(output.spans, isErrorSpan)
				? [
						doc.next(
							"search_logs",
							{
								trace_id: output.traceId,
								...(output.spans[0]?.startTime === undefined
									? undefined
									: logWindowAround(output.spans[0].startTime, output.rootDurationMs)),
							},
							"see all logs for this trace",
						),
					]
				: []),
			...Arr.map(services.slice(0, 2), (service) =>
				doc.next("diagnose_service", { service }, "investigate this service"),
			),
		],
	}
}
