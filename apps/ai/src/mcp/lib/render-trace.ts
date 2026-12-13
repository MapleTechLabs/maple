import { isRedundantTreeAttribute, type SpanNode } from "@maple/query-engine/observability"
import type { InspectTraceOutput, TraceSpanOutput } from "@maple/domain/mcp-outputs"
import { formatDurationFromMs, logAttributeLines, toSecondTimestamp, untrustedText } from "./format"
import { selectOverviewSpans, type OverviewOptions } from "./span-tree"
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
	/** Max spans to render before collapsing the rest (see `selectOverviewSpans`). */
	readonly budget: number
	readonly options?: OverviewOptions
	/** The `timestamp` hint the scan was narrowed around, echoed for follow-up calls. */
	readonly timestamp?: string
	readonly scanned?: Output["scanned"]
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
		omitted: Arr.map([...overview.omittedByParent], ([parentSpanId, omitted]) => ({
			parentSpanId,
			...omitted,
		})),
		errorsOnly: input.options?.errorsOnly === true,
		...(input.timestamp === undefined ? undefined : { timestamp: input.timestamp }),
		...(input.scanned === undefined ? undefined : { scanned: input.scanned }),
		...(overview.truncated ? { rollup: rollupSpanNames(input.spans) } : undefined),
	}
}

const renderTree = (output: Output): string => {
	const omittedByParent = new Map(Arr.map(output.omitted, (entry) => [entry.parentSpanId, entry]))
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
			...(node.rawSpanName === undefined ? [] : [`span_name="${node.rawSpanName}"`]),
			...(node.durationMs === 0 && children.length > 0 ? ["duration not recorded"] : []),
		]
		if (notes.length > 0) lines.push(`${detailPrefix}    ${Arr.join(notes, ", ")}`)
		if (node.statusCode === "Error" && node.statusMessage) {
			lines.push(`${detailPrefix}    Status: ${untrustedText(node.statusMessage, 100)}`)
		}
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

const renderLogs = (logs: Output["logs"]): string =>
	Arr.join(
		[
			`Related Logs (${logs.length}):`,
			...Arr.map(logs, (log) => {
				const time = Str.split(" ")(log.timestamp)[1] ?? log.timestamp
				const sevUpper = Str.toUpperCase(log.severityText)
				const marker = sevUpper === "ERROR" || sevUpper === "FATAL" ? "●" : " "
				const spanRef = log.spanId ? ` span=${log.spanId}` : ""
				return `${marker} ${time} [${Str.padEnd(5)(log.severityText)}] ${log.serviceName}: ${untrustedText(log.body, 100)}${spanRef}${logAttributeLines(log.keyAttributes, "    ")}`
			}),
		],
		"\n",
	)

const isErrorSpan = (span: TraceSpanOutput): boolean => span.statusCode === "Error"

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
			doc.heading(`Span names across all ${output.spanCount} spans (by total time)`),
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
	if (output.logs.length > 0) blocks.push(doc.untrusted(renderLogs(output.logs)))
	const services = [...new Set(Arr.map(output.spans, (span) => span.serviceName))]
	const focus = Option.getOrElse(Arr.findFirst(output.spans, isErrorSpan), () => output.spans[0])
	return {
		title: `Trace ${output.traceId} (${output.serviceCount} services, ${output.spanCount} spans, ${formatDurationFromMs(output.rootDurationMs)})`,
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
								timestamp:
									focus.startTime === undefined
										? undefined
										: toSecondTimestamp(focus.startTime),
							},
							focus.statusCode === "Error"
								? "every attribute of the first error span"
								: "every attribute of the root span",
						),
					]),
			...(Arr.some(output.spans, isErrorSpan)
				? [doc.next("search_logs", { trace_id: output.traceId }, "see all logs for this trace")]
				: []),
			...Arr.map(services.slice(0, 2), (service) =>
				doc.next("diagnose_service", { service }, "investigate this service"),
			),
		],
	}
}
