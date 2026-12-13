/** The MCP views' data, framework free: chart rows, client colours and marks, the scope text. */
import type { McpErrorSeriesPoint } from "@maple/domain/http"
import { KNOWN_MCP_CLIENTS } from "@maple/domain/mcp-clients"
import { formatWarehouseDateTime } from "@maple/query-client"
import type { IconName } from "@maple/views/kit/icon.helpers"
import { errorRate } from "@maple/web-data/lib/tool-analytics"
import { Number as Num, Array as Arr, Option, Order, Record, String as Str } from "effect"
import type { ToolPlotInputs } from "../../kit/tools/plot"
import type { ToolSeriesPoint } from "../../kit/tools/model"

type PlotSeries = ToolPlotInputs["series"]
type PlotRows = ToolPlotInputs["rows"]

/** The tokens the MCP charts read off the theme. */
export const MCP_CHART_TOKENS = [
	"--primary",
	"--color-severity-error",
	"--muted-foreground",
	"--chart-1",
	"--chart-2",
	"--chart-3",
	"--chart-4",
	"--chart-5",
	"--chart-throughput",
	"--border",
	"--background",
]

/** The window the page reads: where it starts, its name and its bucket width. */
export type McpWindow = Readonly<{ startMs: number; label: string; bucketLabel: string }>

/** What the toolbar narrows the page to; the scope row names it. */
export type McpFilters = Readonly<{
	search: string
	client: string | undefined
	kind: string | undefined
	isFailingOnly: boolean
}>

/** The scope row's text: the subject (tools or one tool), then the clients, then the failing filter. */
export const scopeText = (subject: string, filters: McpFilters): string => {
	const needle = Str.trim(filters.search)
	const clients = filters.client ?? (filters.kind === undefined ? "all clients" : `${filters.kind} clients`)
	return Arr.join(
		[
			needle === "" ? subject : `${subject} matching "${needle}"`,
			clients,
			...(filters.isFailingOnly ? ["failing only"] : []),
		],
		" · ",
	)
}

/** One row per bucket: the calls, failures, failure rate and percentiles of a merged series. */
export const seriesRows = (points: ReadonlyArray<ToolSeriesPoint>): PlotRows =>
	Arr.map(
		Arr.sort(
			points,
			Order.mapInput(Order.Number, (point: ToolSeriesPoint) => point.bucket),
		),
		(point) => ({
			bucket: formatWarehouseDateTime(point.bucket),
			calls: point.calls,
			failed: point.errors,
			errorRate: errorRate(point),
			p50: point.p50,
			p90: point.p90,
			p95: point.p95,
		}),
	)

const CLIENT_TOKENS = ["--chart-2", "--chart-3", "--chart-4", "--chart-1", "--chart-5"]
const OTHER_KEY = "__other__"

/** A stable slot per name, so one client keeps its colour on every page; a taken slot probes on. */
const clientTokens = (names: ReadonlyArray<string>): ReadonlyMap<string, string> => {
	const taken = new Set<number>()
	return new Map(
		Arr.map(names, (name) => {
			const hash = Arr.reduce(
				Array.from({ length: name.length }, (_, index) =>
					Option.getOrElse(Str.charCodeAt(index)(name), () => 0),
				),
				7,
				(sum, code) => Num.remainder(Num.sum(Num.multiply(sum, 31), code), 9973),
			)
			const slot = Option.getOrElse(
				Arr.findFirst(
					Array.from({ length: CLIENT_TOKENS.length }, (_, step) =>
						Num.remainder(Num.sum(hash, step), CLIENT_TOKENS.length),
					),
					(index) => !taken.has(index),
				),
				() => 0,
			)
			taken.add(slot)
			return [name, CLIENT_TOKENS[slot] ?? "--chart-5"]
		}),
	)
}

/** Calls by client: the top clients by summed calls, the rest folded into "Other". */
export const clientPlot = (
	points: ReadonlyArray<ToolSeriesPoint>,
): Readonly<{ rows: PlotRows; series: PlotSeries }> => {
	const totals = Arr.reduce(points, new Map<string, number>(), (sum, point) =>
		sum.set(point.seriesKey, Num.sum(sum.get(point.seriesKey) ?? 0, point.calls)),
	)
	const ranked = Arr.map(
		Arr.sort(
			Arr.filter([...totals], ([, calls]) => calls > 0),
			Order.flip(Order.mapInput(Order.Number, (entry: readonly [string, number]) => entry[1])),
		),
		([name]) => name,
	)
	const named = ranked.slice(0, CLIENT_TOKENS.length)
	const rest = new Set(ranked.slice(CLIENT_TOKENS.length))
	const tokens = clientTokens(named)
	const buckets = Arr.sort([...new Set(Arr.map(points, (point) => point.bucket))], Order.Number)
	const callsAt = (bucket: number, keep: (key: string) => boolean) =>
		Arr.reduce(
			Arr.filter(points, (point) => point.bucket === bucket && keep(point.seriesKey)),
			0,
			(sum, point) => Num.sum(sum, point.calls),
		)
	const column = (key: string, keep: (seriesKey: string) => boolean) => ({ key, keep })
	const columns = [
		...Arr.map(named, (name) => column(name, (key) => key === name)),
		...(rest.size === 0 ? [] : [column(OTHER_KEY, (key) => rest.has(key))]),
	]
	return {
		rows: Arr.map(buckets, (bucket) => ({
			bucket: formatWarehouseDateTime(bucket),
			...Record.fromEntries(Arr.map(columns, (entry) => [entry.key, callsAt(bucket, entry.keep)])),
		})),
		series: [
			...Arr.map(named, (name) => ({ key: name, label: name, token: tokens.get(name) ?? "--chart-5" })),
			...(rest.size === 0 ? [] : [{ key: OTHER_KEY, label: "Other", token: "--muted-foreground" }]),
		],
	}
}

const ERROR_REASON_TOKENS = ["--color-severity-error", "--chart-1", "--chart-3", "--chart-4"] as const
const ERROR_REASON_KEY_PREFIX = "reason_"
const OTHER_REASON_KEY = "reason_other"

/** Failed calls over time grouped by `error.type`: top 4 reasons plus "Other". */
export const errorReasonPlot = (
	points: ReadonlyArray<McpErrorSeriesPoint>,
	buckets: ReadonlyArray<number>,
): Readonly<{ rows: PlotRows; series: PlotSeries }> => {
	if (points.length === 0 || buckets.length === 0) return { rows: [], series: [] }
	const totals = Arr.reduce(points, new Map<string, number>(), (sum, point) =>
		sum.set(point.errorType, Num.sum(sum.get(point.errorType) ?? 0, point.count)),
	)
	const ranked = Arr.map(
		Arr.sort(
			Arr.filter([...totals], ([, count]) => count > 0),
			Order.flip(Order.mapInput(Order.Number, (entry: readonly [string, number]) => entry[1])),
		),
		([name]) => name,
	)
	if (ranked.length === 0) return { rows: [], series: [] }
	const named = ranked.slice(0, ERROR_REASON_TOKENS.length)
	const rest = new Set(ranked.slice(ERROR_REASON_TOKENS.length))
	const sortedBuckets = Arr.sort([...new Set(buckets)], Order.Number)
	const byBucket = new Map<number, Map<string, number>>()
	for (const point of points) {
		let bucketMap = byBucket.get(point.bucket)
		if (bucketMap === undefined) {
			bucketMap = new Map<string, number>()
			byBucket.set(point.bucket, bucketMap)
		}
		bucketMap.set(point.errorType, Num.sum(bucketMap.get(point.errorType) ?? 0, point.count))
	}
	const columns = [
		...Arr.map(named, (name, index) => ({
			key: `${ERROR_REASON_KEY_PREFIX}${index}`,
			label: name,
			token: ERROR_REASON_TOKENS[index] ?? "--chart-4",
			valueAt: (bucketMap: ReadonlyMap<string, number> | undefined) => bucketMap?.get(name) ?? 0,
		})),
		...(rest.size === 0
			? []
			: [
					{
						key: OTHER_REASON_KEY,
						label: "Other",
						token: "--muted-foreground",
						valueAt: (bucketMap: ReadonlyMap<string, number> | undefined) => {
							if (bucketMap === undefined) return 0
							let sum = 0
							for (const [errorType, count] of bucketMap) {
								if (rest.has(errorType)) sum = Num.sum(sum, count)
							}
							return sum
						},
					},
				]),
	]
	return {
		rows: Arr.map(sortedBuckets, (bucket) => {
			const bucketMap = byBucket.get(bucket)
			return {
				bucket: formatWarehouseDateTime(bucket),
				...Record.fromEntries(Arr.map(columns, (entry) => [entry.key, entry.valueAt(bucketMap)])),
			}
		}),
		series: Arr.map(columns, ({ key, label, token }) => ({ key, label, token })),
	}
}

/** A tool's swatch colour, by its rank, so the same tool reads the same on every MCP view. */
const TOOL_COLORS = ["var(--chart-2)", "var(--chart-1)", "var(--chart-3)", "var(--chart-4)", "var(--chart-5)"]
export const toolColor = (index: number): string =>
	TOOL_COLORS[Num.remainder(index, TOOL_COLORS.length)] ?? "var(--chart-2)"

export type ClientMark = Readonly<{ icon: IconName; className: string }>

/** Ordered, first match wins: the client name's first lower-case word, its mark and brand tint. */
const CLIENT_MARKS: ReadonlyArray<readonly [string, ClientMark]> = [
	["claude", { icon: "ClaudeIcon", className: "text-brand-claude" }],
	["codex", { icon: "OpenAiIcon", className: "text-foreground" }],
	["cursor", { icon: "CursorIcon", className: "text-foreground" }],
	["opencode", { icon: "SquareTerminalIcon", className: "text-foreground" }],
	["ai sdk", { icon: "SquareSparkleIcon", className: "text-foreground" }],
	["vs code", { icon: "VsCodeIcon", className: "text-brand-vscode" }],
	["bun", { icon: "BunIcon", className: "text-foreground" }],
	// The Node mark carries its own green.
	["node", { icon: "NodejsIcon", className: "" }],
	["python", { icon: "PythonIcon", className: "text-brand-python" }],
	["go", { icon: "FrameworkGoIcon", className: "text-brand-go" }],
	["curl", { icon: "SquareTerminalIcon", className: "text-foreground" }],
]

const INTERNAL_CLIENTS = new Set(
	Arr.map(
		Arr.filter(KNOWN_MCP_CLIENTS, (client) => client.kind === "internal"),
		(client) => client.name,
	),
)

/** The mark and tint a client name gets. */
export const clientMarkOf = (name: string): ClientMark => {
	if (INTERNAL_CLIENTS.has(name)) return { icon: "MapleMark", className: "text-primary" }
	// `Python (httpx)`, `Python-urllib` and `codex-mcp-client` all start with their family's word.
	const word = Arr.headNonEmpty(Str.split(Str.toLowerCase(name), /[\s(/-]/))
	const known = Arr.findFirst(
		CLIENT_MARKS,
		([family]) => family === word || family === Str.toLowerCase(name),
	)
	return Option.isSome(known) ? known.value[1] : { icon: "GlobeIcon", className: "text-muted-foreground" }
}

export const SEMCONV_MCP_URL = "https://semconv.com/domains/mcp"
