// Table-mode renderers for the query commands' results. JSON output never
// passes through here; these only shape what `--format table` prints.

import type {
	ErrorDetailOutput,
	ErrorSummary,
	FindSlowTracesOutput,
	InspectTraceOutput,
	LogEntry,
	MetricExemplar,
	MineLogPatternsOutput,
	CompareLogPatternsOutput,
	SearchLogsOutput,
	SearchTracesOutput,
	ServiceEdge,
	ServiceHealthOutput,
	ServiceSummary,
	SpanNode,
	SpanResult,
} from "@maple/query-engine/observability"
import type { CH } from "@maple/query-engine"
import type { McpToolOutput } from "../core/mcp-client"
import {
	type Column,
	type Section,
	type View,
	formatByKey,
	formatCount,
	formatDecimal,
	formatDuration,
	formatPercent,
	formatTimestamp,
	renderFields,
	renderTable,
	timestampMs,
} from "./output"
import { Number as Num, Array as Arr, Option, Record as Rec, String as Str } from "effect"

const right = "right" as const

const logColumns: ReadonlyArray<Column<LogEntry>> = [
	{ header: "TIME", cell: (l) => formatTimestamp(l.timestamp) },
	{ header: "SEVERITY", cell: (l) => l.severityText },
	{ header: "SERVICE", cell: (l) => l.serviceName },
	{ header: "BODY", cell: (l) => l.body, maxWidth: 100 },
]

const attributeColumn: Column<LogEntry> = {
	header: "ATTRIBUTES",
	cell: (l) =>
		Arr.join(
			Arr.map(Rec.toEntries(l.attributes ?? {}), ([k, v]) => `${k}=${v}`),
			" ",
		),
}

const spanColumns: ReadonlyArray<Column<SpanResult>> = [
	{ header: "TRACE ID", cell: (s) => s.traceId },
	{ header: "TIME", cell: (s) => formatTimestamp(s.timestamp) },
	{ header: "SERVICE", cell: (s) => s.serviceName },
	{ header: "SPAN", cell: (s) => s.spanName, maxWidth: 60 },
	{ header: "DURATION", cell: (s) => formatDuration(s.durationMs), align: right },
	{ header: "STATUS", cell: (s) => s.statusCode },
]

export const servicesView = (empty: string): View<ReadonlyArray<ServiceSummary>> => ({
	empty,
	table: (rows) => [
		{
			body: renderTable(
				[
					{ header: "SERVICE", cell: (s) => s.name },
					{ header: "THROUGHPUT", cell: (s) => formatCount(s.throughput), align: right },
					{ header: "ERRORS", cell: (s) => formatCount(s.errorCount), align: right },
					{ header: "ERROR RATE", cell: (s) => formatPercent(s.errorRate), align: right },
					{ header: "P50", cell: (s) => formatDuration(s.p50Ms), align: right },
					{ header: "P95", cell: (s) => formatDuration(s.p95Ms), align: right },
					{ header: "P99", cell: (s) => formatDuration(s.p99Ms), align: right },
				],
				rows,
			),
		},
	],
})

export type ErrorRow = ErrorSummary & { readonly serviceName?: string }

const servicesCell = (e: ErrorRow): string => {
	if (e.serviceName === undefined || e.serviceName === "") return String(e.affectedServicesCount)
	return e.affectedServicesCount > 1
		? `${e.serviceName} +${Num.decrement(e.affectedServicesCount)}`
		: e.serviceName
}

export const errorsView = (empty: string): View<ReadonlyArray<ErrorRow>> => ({
	empty,
	table: (rows) => [
		{
			body: renderTable(
				[
					{ header: "ERROR", cell: (e) => e.label, maxWidth: 40 },
					{ header: "MESSAGE", cell: (e) => e.sampleMessage, maxWidth: 50 },
					{ header: "SERVICE", cell: servicesCell },
					{ header: "COUNT", cell: (e) => formatCount(e.count), align: right },
					{ header: "LAST SEEN", cell: (e) => formatTimestamp(e.lastSeen) },
					{ header: "FINGERPRINT", cell: (e) => e.fingerprintHash },
				],
				rows,
			),
		},
	],
})

const moreNote = (p: { readonly offset: number; readonly limit: number; readonly hasMore: boolean }) =>
	p.hasMore ? [`more results available: rerun with --offset ${Num.sum(p.offset, p.limit)}`] : []

export const tracesView = (empty: string): View<SearchTracesOutput> => ({
	empty,
	isEmpty: (d) => d.spans.length === 0,
	table: (d) => [{ body: renderTable(spanColumns, d.spans) }],
	notes: (d) => moreNote(d.pagination),
})

export const slowTracesView = (empty: string): View<FindSlowTracesOutput> => ({
	empty,
	isEmpty: (d) => d.traces.length === 0,
	table: (d) => {
		const stats = d.stats
		const sections: Array<Section> =
			stats === null
				? []
				: [
						{
							body: renderFields([
								["p50", formatDuration(stats.p50Ms)],
								["p95", formatDuration(stats.p95Ms)],
								["min", formatDuration(stats.minMs)],
								["max", formatDuration(stats.maxMs)],
							]),
						},
					]
		return [...sections, { title: "SLOWEST TRACES", body: renderTable(spanColumns, d.traces) }]
	},
})

interface TreeRow {
	readonly label: string
	readonly span: SpanNode
}

/** Depth-first rows with box-drawing prefixes, so the tree reads top to bottom. */
const flattenTree = (nodes: ReadonlyArray<SpanNode>): ReadonlyArray<TreeRow> => {
	const rows: Array<TreeRow> = []
	const walk = (list: ReadonlyArray<SpanNode>, prefix: string, root: boolean) => {
		Arr.forEach(list, (span, i) => {
			const last = i === Num.decrement(list.length)
			const branch = root ? "" : last ? "└─ " : "├─ "
			rows.push({ label: `${prefix}${branch}${span.spanName}`, span })
			walk(span.children, root ? "" : `${prefix}${last ? "   " : "│  "}`, false)
		})
	}
	walk(nodes, "", true)
	return rows
}

export const traceView: View<InspectTraceOutput & { readonly url?: string }> = {
	isEmpty: (d) => d.spans.length === 0,
	table: (d) => {
		const rows = flattenTree(d.spans)
		const starts = Arr.filter(
			Arr.map(rows, (r) => timestampMs(r.span.startTime)),
			Number.isFinite,
		)
		const traceStartMs = starts.length === 0 ? Number.NaN : Num.ReducerMin.combineAll(starts)
		// Offset from the earliest span, so gaps and overlaps read straight off the column.
		const offset = (r: TreeRow): string => {
			const ms = Num.subtract(timestampMs(r.span.startTime), traceStartMs)
			return Number.isFinite(ms) ? `+${formatDuration(ms)}` : ""
		}
		const summary: Array<readonly [string, string]> = [
			["trace", d.traceId],
			["duration", formatDuration(d.rootDurationMs)],
			["spans", formatCount(d.spanCount)],
			["services", formatCount(d.serviceCount)],
		]
		if (d.url !== undefined) summary.push(["open", d.url])
		const sections: Array<Section> = [
			{ body: renderFields(summary) },
			{
				title: "SPANS",
				body: renderTable<TreeRow>(
					[
						{ header: "SPAN", cell: (r) => r.label, maxWidth: 90 },
						{ header: "SERVICE", cell: (r) => r.span.serviceName },
						{ header: "START", cell: offset, align: right },
						{ header: "DURATION", cell: (r) => formatDuration(r.span.durationMs), align: right },
						{
							header: "STATUS",
							cell: (r) =>
								r.span.statusMessage
									? `${r.span.statusCode}: ${r.span.statusMessage}`
									: r.span.statusCode,
							maxWidth: 60,
						},
					],
					rows,
				),
			},
		]
		if (d.logs.length > 0) {
			sections.push({
				title: "LOGS",
				body: renderTable(
					logColumns,
					Arr.map(d.logs, (l) => ({ ...l, traceId: d.traceId })),
				),
			})
		}
		return sections
	},
}

type SpanInspect = McpToolOutput<"inspect_span">

const attributeSection = (title: string, attrs: Readonly<Record<string, string>>): ReadonlyArray<Section> => {
	const entries = Rec.toEntries(attrs).sort(([a], [b]) => Str.localeCompare(b)(a))
	return entries.length === 0
		? []
		: [{ title: `${title} (${entries.length})`, body: renderFields(entries) }]
}

/** One span: its row, the platform it ran on and both attribute maps. */
export const spanView: View<SpanInspect & { readonly url?: string }> = {
	isEmpty: (d) => !d.found,
	table: (d) => {
		const status =
			d.statusCode === "Error" && d.statusMessage ? `Error: ${d.statusMessage}` : d.statusCode
		const fields: ReadonlyArray<readonly [string, string | undefined]> = [
			["span", d.spanId],
			["trace", d.traceId],
			["name", d.spanName],
			["stored name", d.rawSpanName],
			["service", d.serviceName],
			["kind", d.spanKind],
			[
				"duration",
				Option.getOrUndefined(Option.map(Option.fromUndefinedOr(d.durationMs), formatDuration)),
			],
			[
				"started",
				Option.getOrUndefined(Option.map(Option.fromUndefinedOr(d.startTime), formatTimestamp)),
			],
			["status", status],
			["open", d.url],
		]
		const summary = Arr.filter(
			fields,
			(field): field is readonly [string, string] => field[1] !== undefined && field[1] !== "",
		)
		// The summary is a tagged union with a different field set per platform: read it as a plain record.
		const platformFields: Readonly<Record<string, unknown>> = d.platform ?? {}
		const platform = Arr.filter(
			Arr.map(Rec.toEntries(platformFields), ([key, value]): readonly [string, string] => [
				key,
				formatByKey(key, value),
			]),
			([key, value]) => key !== "_tag" && value !== "",
		)
		return [
			{ body: renderFields(summary) },
			...(platform.length === 0 ? [] : [{ title: "PLATFORM", body: renderFields(platform) }]),
			...attributeSection("SPAN ATTRIBUTES", d.attributes),
			...attributeSection("RESOURCE ATTRIBUTES", d.resourceAttributes),
		]
	},
	// The decode is captured prompt and tool text, many lines long: left to JSON output.
	notes: (d) =>
		d.ai?._tag === "decoded" ? ["AI span: --format json adds its decoded messages and tool calls"] : [],
}

type WarehouseTables = McpToolOutput<"describe_warehouse_tables">

/** The table list, or one section per described table: columns, sorting key, notes. */
export const warehouseTablesView: View<WarehouseTables> = {
	isEmpty: (d) => (d.tables ?? []).length === 0 && (d.described ?? []).length === 0,
	empty: "No tables in the catalog",
	table: (d) => [
		...(d.tables === undefined
			? []
			: [
					{
						body: renderTable(
							[
								{ header: "TABLE", cell: (t) => t.name },
								{ header: "TIME COLUMN", cell: (t) => t.timeColumn ?? "-" },
								{ header: "COLUMNS", cell: (t) => formatCount(t.columnCount), align: right },
								{ header: "DESCRIPTION", cell: (t) => t.description ?? "", maxWidth: 80 },
							],
							d.tables,
						),
					},
				]),
		...Arr.flatMap(d.described ?? [], (t): ReadonlyArray<Section> => [
			{
				title: t.name,
				body: Arr.join(
					[
						...(t.description === undefined ? [] : [t.description]),
						...(t.sortingKey === undefined || t.sortingKey.length === 0
							? []
							: [`sorting key: (${Arr.join(t.sortingKey, ", ")})`]),
						renderTable(
							[
								{ header: "COLUMN", cell: (c) => c.name },
								{ header: "TYPE", cell: (c) => c.type },
							],
							t.columns,
						),
						...Arr.map(t.notes ?? [], (note) => `- ${note}`),
					],
					"\n",
				),
			},
		]),
	],
	notes: (d) => (d.tables === undefined ? [] : ["columns and notes for a table: maple tables <name>"]),
}

type IngestFreshness = McpToolOutput<"ingest_freshness">

const lagText = (seconds: number): string =>
	seconds < 120
		? `${seconds}s`
		: seconds < 7200
			? `${Num.round(Num.divideUnsafe(seconds, 60), 0)}m`
			: `${Num.round(Num.divideUnsafe(seconds, 3600), 0)}h`

/** One row per signal. Never empty: a signal with no data is a row that says so. */
export const freshnessView: View<IngestFreshness> = {
	isEmpty: () => false,
	table: (d) => [
		{
			body: renderFields([
				["window", `${formatTimestamp(d.timeRange.start)} to ${formatTimestamp(d.timeRange.end)}`],
				["exact from", formatTimestamp(d.probeWindow.start)],
			]),
		},
		{
			body: renderTable(
				[
					{ header: "SIGNAL", cell: (s) => s.signal },
					{ header: "STATUS", cell: (s) => (s.status === "none" ? "none in window" : s.status) },
					{ header: "LAST RECEIVED", cell: (s) => formatTimestamp(s.lastSeen ?? "") },
					{
						header: "LAG",
						cell: (s) => (s.lagSeconds === undefined ? "" : lagText(s.lagSeconds)),
						align: right,
					},
					{ header: "LAST HOUR WITH DATA", cell: (s) => formatTimestamp(s.lastHourWithData ?? "") },
					{ header: "EVENTS", cell: (s) => formatCount(s.windowCount), align: right },
				],
				d.signals,
			),
		},
	],
}

export const diagnoseView: View<ServiceHealthOutput> = {
	isEmpty: () => false,
	table: (d) => {
		const h = d.health
		const sections: Array<Section> = [
			{
				body: renderFields([
					["service", d.serviceName],
					["window", `${d.timeRange.startTime} to ${d.timeRange.endTime} UTC`],
					["throughput", formatCount(h.throughput)],
					["errors", `${formatCount(h.errorCount)} (${formatPercent(h.errorRate)})`],
					[
						"p50 / p95 / p99",
						Arr.join(Arr.map([h.p50Ms, h.p95Ms, h.p99Ms], formatDuration), " / "),
					],
					["apdex", h.apdex.toFixed(3)],
				]),
			},
		]
		if (d.topErrors.length > 0) {
			sections.push({
				title: "TOP ERRORS",
				body: renderTable(
					[
						{ header: "ERROR", cell: (e) => e.label, maxWidth: 60 },
						{ header: "COUNT", cell: (e) => formatCount(e.count), align: right },
						{ header: "FINGERPRINT", cell: (e) => e.fingerprintHash },
					],
					d.topErrors,
				),
			})
		}
		if (d.recentTraces.length > 0) {
			sections.push({
				title: "RECENT TRACES",
				body: renderTable(
					[
						{ header: "TRACE ID", cell: (t) => t.traceId },
						{ header: "ROOT SPAN", cell: (t) => t.rootSpanName, maxWidth: 60 },
						{ header: "DURATION", cell: (t) => formatDuration(t.durationMs), align: right },
						{ header: "ERROR", cell: (t) => (t.hasError ? "yes" : "") },
					],
					d.recentTraces,
				),
			})
		}
		if (d.recentLogs.length > 0) {
			sections.push({ title: "RECENT LOGS", body: renderTable(logColumns, d.recentLogs) })
		}
		return sections
	},
}

export const logsView = (empty: string): View<SearchLogsOutput & { readonly url?: string }> => ({
	empty,
	isEmpty: (d) => d.logs.length === 0,
	table: (d) => [
		{
			body: renderTable(
				Arr.some(d.logs, (l) => l.attributes !== undefined)
					? [...logColumns, attributeColumn]
					: logColumns,
				d.logs,
			),
		},
	],
	notes: (d) => [
		`${formatCount(d.total)} matching log${d.total === 1 ? "" : "s"} in the window`,
		...moreNote(d.pagination),
		...(d.url === undefined ? [] : [`open in the UI: ${d.url}`]),
	],
})

const topKeys = (counts: Readonly<Record<string, number>>, max: number): string => {
	const entries = Rec.toEntries(counts).sort((a, b) => Num.subtract(b[1], a[1]))
	const shown = Arr.map(entries.slice(0, max), ([k]) => k)
	return entries.length > max
		? `${Arr.join(shown, ", ")} +${Num.subtract(entries.length, max)}`
		: Arr.join(shown, ", ")
}

/** `narrowed` names the window read when it is not the one asked for. */
export const logPatternsView = (empty: string, narrowed?: string): View<MineLogPatternsOutput> => ({
	empty,
	isEmpty: (d) => d.patterns.length === 0,
	table: (d) => [
		{
			body: renderTable(
				[
					{ header: "COUNT", cell: (p) => formatCount(p.count), align: right },
					{ header: "SEVERITY", cell: (p) => topKeys(p.severityCounts, 2) },
					{ header: "SERVICES", cell: (p) => topKeys(p.serviceCounts, 2), maxWidth: 40 },
					{ header: "TEMPLATE", cell: (p) => p.template, maxWidth: 100 },
				],
				d.patterns,
			),
		},
	],
	notes: (d) => [
		`clustered ${formatCount(d.totalSampled)} sampled logs`,
		...(narrowed === undefined
			? []
			: [
					`read ${narrowed} instead of the window asked for: a read covers at most 24 hours, up to now`,
				]),
	],
})

const windowNote = (label: string, w: CompareLogPatternsOutput["before"]) =>
	`${label} ${w.timeRange.startTime} to ${w.timeRange.endTime}: ${formatCount(w.totalLogs)} logs, ${formatCount(w.sampled)} sampled${w.sampleCoverage === undefined ? "" : ` from ${w.sampleCoverage.startTime} to ${w.sampleCoverage.endTime}`}`

/** Why a log diff is empty: a window with nothing to cluster, or no significant change. */
export const logDiffEmpty = (d: CompareLogPatternsOutput): string => {
	const bare = Arr.filter(
		[
			["before", d.before],
			["after", d.after],
		] as const,
		([, w]) => w.sampled === 0,
	)
	return bare.length === 0
		? "No log template changed significantly between the windows"
		: `Nothing to compare: no log bodies in the ${Arr.join(
				Arr.map(bare, ([label, w]) => `${label} window (${formatCount(w.totalLogs)} logs)`),
				" or the ",
			)}`
}

export const logDiffView = (empty: string): View<CompareLogPatternsOutput> => ({
	empty,
	isEmpty: (d) => d.patterns.length === 0,
	table: (d) => [
		{
			body: renderTable(
				[
					{ header: "CHANGE", cell: (p) => Str.toUpperCase(p.change) },
					{ header: "BEFORE", cell: (p) => formatCount(p.before.estimated), align: right },
					{ header: "AFTER", cell: (p) => formatCount(p.after.estimated), align: right },
					{
						header: "SHARE",
						cell: (p) => (p.ratio === undefined ? "" : `${p.ratio}x`),
						align: right,
					},
					{ header: "SEVERITY", cell: (p) => topKeys(p.severityCounts, 2) },
					{ header: "TEMPLATE", cell: (p) => p.template, maxWidth: 100 },
				],
				d.patterns,
			),
		},
	],
	notes: (d) => [
		windowNote("before", d.before),
		windowNote("after", d.after),
		d.unchanged === 0
			? "Every compared template changed; counts are estimated from each window's sample"
			: `${formatCount(d.unchanged)} other ${d.unchanged === 1 ? "template" : "templates"} did not change significantly; counts are estimated from each window's sample`,
	],
})

export interface TopOperationRow {
	readonly name: string
	readonly value: number
	readonly metric: string
	readonly unit: "count" | "ms" | "ratio" | "score"
}

export const formatMetricValue = (value: number, unit: TopOperationRow["unit"]): string =>
	unit === "ms"
		? formatDuration(value)
		: unit === "ratio"
			? formatPercent(value)
			: unit === "count"
				? formatCount(value)
				: value.toFixed(3)

export const topOpsView = (empty: string): View<ReadonlyArray<TopOperationRow>> => ({
	empty,
	table: (rows) => [
		{
			body: renderTable(
				[
					{ header: "OPERATION", cell: (r) => r.name, maxWidth: 80 },
					{
						header: Str.replace(/_/g, " ")(Str.toUpperCase(rows[0]?.metric ?? "value")),
						cell: (r) => formatMetricValue(r.value, r.unit),
						align: right,
					},
				],
				rows,
			),
		},
	],
})

export const errorDetailView = (empty: string): View<ErrorDetailOutput> => ({
	empty,
	isEmpty: (d) => d.traces.length === 0,
	table: (d) => {
		const sections: Array<Section> = []
		if (d.error !== undefined) {
			sections.push({
				body: renderFields([
					["error", d.error.label],
					["message", d.error.message],
					["service", d.error.serviceName],
					["fingerprint", d.fingerprintHash],
				]),
			})
		}
		sections.push({
			title: "SAMPLE TRACES",
			body: renderTable(
				[
					{ header: "TRACE ID", cell: (t) => t.traceId },
					{ header: "TIME", cell: (t) => formatTimestamp(t.startTime) },
					{ header: "ROOT SPAN", cell: (t) => t.rootSpanName, maxWidth: 50 },
					{ header: "DURATION", cell: (t) => formatDuration(t.durationMs), align: right },
					{ header: "SERVICES", cell: (t) => Arr.join(t.services, ", "), maxWidth: 50 },
					{ header: "ERROR MESSAGE", cell: (t) => t.errorMessage, maxWidth: 60 },
				],
				d.traces,
			),
		})
		const series = d.timeseries ?? []
		if (series.length > 0) {
			sections.push({
				title: "OCCURRENCES",
				body: renderTable(
					[
						{ header: "BUCKET", cell: (p) => formatTimestamp(p.bucket) },
						{ header: "COUNT", cell: (p) => formatCount(p.count), align: right },
					],
					series,
				),
			})
		}
		return sections
	},
})

export interface CompareRow {
	readonly period: string
	readonly serviceName: string
	readonly environment?: string
	readonly throughput: number
	readonly errorCount: number
	readonly p95LatencyMs: number
	/** Absent in remote mode, which does not report it. */
	readonly p99LatencyMs?: number
}

const change = (prev: number | undefined, cur: number | undefined, fmt: (n: number) => string): string =>
	`${prev === undefined ? "-" : fmt(prev)} -> ${cur === undefined ? "-" : fmt(cur)}`

/** One row per service and environment, previous window beside current. */
export const compareView = (empty: string): View<ReadonlyArray<CompareRow>> => ({
	empty,
	table: (rows) => {
		const keyOf = (r: CompareRow) => `${r.serviceName}\u0000${r.environment ?? ""}`
		const pairs = new Map<string, { previous?: CompareRow; current?: CompareRow }>()
		for (const row of rows) {
			const pair = pairs.get(keyOf(row)) ?? {}
			pairs.set(
				keyOf(row),
				row.period === "previous" ? { ...pair, previous: row } : { ...pair, current: row },
			)
		}
		const merged = Array.from(pairs.values())
		const pick = (p: { previous?: CompareRow; current?: CompareRow }) => p.current ?? p.previous
		const rate = (r: CompareRow | undefined) =>
			Option.getOrUndefined(
				Option.map(Option.fromUndefinedOr(r), (r) =>
					r.throughput > 0 ? Num.divideUnsafe(r.errorCount, r.throughput) : 0,
				),
			)
		return [
			{
				body: renderTable(
					[
						{ header: "SERVICE", cell: (p) => pick(p)?.serviceName ?? "" },
						{ header: "ENV", cell: (p) => pick(p)?.environment ?? "" },
						{
							header: "THROUGHPUT",
							cell: (p) => change(p.previous?.throughput, p.current?.throughput, formatCount),
						},
						{
							header: "ERROR RATE",
							cell: (p) => change(rate(p.previous), rate(p.current), formatPercent),
						},
						{
							header: "P95",
							cell: (p) =>
								change(p.previous?.p95LatencyMs, p.current?.p95LatencyMs, formatDuration),
						},
						{
							header: "P99",
							cell: (p) =>
								change(p.previous?.p99LatencyMs, p.current?.p99LatencyMs, formatDuration),
						},
					],
					merged,
				),
			},
		]
	},
	notes: () => ["previous window -> current window"],
})

export interface MetricSeriesOutput {
	readonly metricName: string
	readonly metricType: string
	readonly unit: string
	readonly isMonotonic: boolean
	readonly aggregation: "rate" | "avg"
	readonly bucketSeconds: number
	readonly points: ReadonlyArray<{
		readonly bucket: string
		readonly service: string
		readonly value: number
	}>
}

export interface MetricExemplarsOutput {
	readonly metricName: string
	readonly metricType: string
	readonly bucketSeconds: number
	readonly exemplars: ReadonlyArray<MetricExemplar>
}

export const metricExemplarsView = (empty: string): View<MetricExemplarsOutput> => ({
	empty,
	isEmpty: (d) => d.exemplars.length === 0,
	table: (d) => [
		{
			body: renderFields([
				["metric", d.metricName],
				["type", d.metricType],
				["bucket", `${d.bucketSeconds}s`],
			]),
		},
		{
			title: "EXEMPLARS",
			body: renderTable(
				[
					{ header: "TIME", cell: (e) => formatTimestamp(e.timestamp) },
					{ header: "VALUE", cell: (e) => formatDecimal(e.value), align: right },
					{ header: "SERVICE", cell: (e) => e.serviceName },
					{ header: "TRACE ID", cell: (e) => e.traceId },
				],
				d.exemplars,
			),
		},
	],
})

export const metricSeriesView = (empty: string): View<MetricSeriesOutput> => ({
	empty,
	isEmpty: (d) => d.points.length === 0,
	table: (d) => {
		const unit = d.aggregation === "rate" ? `${d.unit || "1"}/s` : d.unit
		return [
			{
				body: renderFields([
					["metric", d.metricName],
					["type", `${d.metricType}${d.isMonotonic ? " (monotonic)" : ""}`],
					["value", d.aggregation === "rate" ? "per-second rate" : "average"],
					["unit", unit || "-"],
					["bucket", `${d.bucketSeconds}s`],
				]),
			},
			{
				title: "POINTS",
				body: renderTable(
					[
						{ header: "BUCKET", cell: (p) => formatTimestamp(p.bucket) },
						{ header: "SERVICE", cell: (p) => p.service },
						{ header: "VALUE", cell: (p) => formatDecimal(p.value), align: right },
					],
					d.points,
				),
			},
		]
	},
})

/**
 * Service edges plus what they call that runs no SDK of its own. `databases`
 * and `external` are absent in remote mode (v2 has no resource for them), and
 * `external` needs a service: its query is scoped to one caller.
 */
export interface ServiceMapResult {
	readonly edges: ReadonlyArray<ServiceEdge>
	readonly databases?: ReadonlyArray<CH.ServiceDbEdgesOutput>
	readonly external?: ReadonlyArray<CH.ServiceExternalEdgesOutput>
}

/** The edge rollups' p95 is 0 for hours sealed before they kept a digest. */
const p95Cell = (r: { readonly p95DurationMs: number }): string =>
	r.p95DurationMs > 0 ? formatDuration(r.p95DurationMs) : "-"

const errorRate = (r: { readonly callCount: number; readonly errorCount: number }): number =>
	r.callCount > 0 ? Num.divideUnsafe(r.errorCount, r.callCount) : 0

export const serviceMapView = (empty: string): View<ServiceMapResult> => ({
	empty,
	table: (d) => {
		const sections: Array<Section> = []
		if (d.edges.length > 0) {
			sections.push({
				title: "SERVICES",
				body: renderTable(
					[
						{ header: "SOURCE", cell: (e) => e.sourceService },
						{ header: "TARGET", cell: (e) => e.targetService },
						{ header: "CALLS", cell: (e) => formatCount(e.callCount), align: right },
						{ header: "ERROR RATE", cell: (e) => formatPercent(errorRate(e)), align: right },
						{ header: "AVG", cell: (e) => formatDuration(e.avgDurationMs), align: right },
						{ header: "MAX", cell: (e) => formatDuration(e.maxDurationMs), align: right },
					],
					d.edges,
				),
			})
		}
		if (d.databases !== undefined && d.databases.length > 0) {
			sections.push({
				title: "DATABASES",
				body: renderTable(
					[
						{ header: "SOURCE", cell: (e) => e.sourceService },
						{ header: "SYSTEM", cell: (e) => e.dbSystem },
						{ header: "NAMESPACE", cell: (e) => e.dbNamespace },
						{ header: "CALLS", cell: (e) => formatCount(e.callCount), align: right },
						{ header: "ERROR RATE", cell: (e) => formatPercent(errorRate(e)), align: right },
						{ header: "AVG", cell: (e) => formatDuration(e.avgDurationMs), align: right },
						{ header: "P95", cell: p95Cell, align: right },
					],
					d.databases,
				),
			})
		}
		if (d.external !== undefined && d.external.length > 0) {
			sections.push({
				title: "EXTERNAL",
				body: renderTable(
					[
						{ header: "SOURCE", cell: (e) => e.sourceService },
						{ header: "TYPE", cell: (e) => e.targetType },
						{ header: "TARGET", cell: (e) => e.targetName, maxWidth: 60 },
						{ header: "CALLS", cell: (e) => formatCount(e.callCount), align: right },
						{ header: "ERROR RATE", cell: (e) => formatPercent(errorRate(e)), align: right },
						{ header: "AVG", cell: (e) => formatDuration(e.avgDurationMs), align: right },
						{ header: "P95", cell: p95Cell, align: right },
					],
					d.external,
				),
			})
		}
		return sections
	},
	notes: (d) =>
		d.databases === undefined
			? ["databases and external calls are only listed in local mode"]
			: d.external === undefined
				? ["external calls (HTTP, messaging, RPC) are listed per service: add -s <service>"]
				: [],
})
