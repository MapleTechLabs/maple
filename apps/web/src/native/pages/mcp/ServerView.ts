// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { stripClass } from "@maple/views/ui/rule"
import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import { EMPTY_VALUE } from "@maple/ui/lib/empty-value"
import { formatErrorRate, formatNumber, pluralize } from "@maple/ui/lib/format"
import { cn } from "@maple/ui/lib/utils"
import { EmptyMessage } from "@maple/views/kit/Empty"
import { Eyebrow } from "@maple/views/kit/Eyebrow"
import { Icon } from "@maple/views/kit/Icon"
import { Meter } from "@maple/views/kit/Meter"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { Swatch } from "@maple/views/kit/Swatch"
import { TextLink } from "@maple/views/kit/TextLink"
import { Typography } from "@maple/views/kit/Typography"
import { columnClass } from "@maple/views/ui/column"
import { typographyClass } from "@maple/views/ui/typography"
import { errorRate, formatDurationNs } from "@maple/web-data/lib/tool-analytics"
import { Array as Arr, Option, Schema, String as Str } from "effect"
import { formatClock } from "../../../page/kit/timezone-zones"
import type { ToolPercentile } from "../../../page/kit/tools/model"
import { durationSeries } from "../../../page/kit/tools/series-chart"
import { errorTone } from "../../../page/kit/tools/table"
import { SelectableTile } from "../../kit/MetricStrip"
import {
	ShareCell,
	Th,
	ToolTable,
	ToolTableBody,
	ToolTableFooter,
	ToolTableHead,
	ToolTableRow,
} from "../../kit/ToolTable"
import {
	Attr,
	ClientIcon,
	ErrorTypeChip,
	HeadingNote,
	KindTag,
	LastSeenCell,
	type McpChartEnv,
	McpPlot,
	McpScopeRow,
	NumberCell,
	RESULT_LANE,
	SectionTitle,
	VolumeSpark,
} from "./McpKit"
import type {
	McpClientRow,
	McpCoverageRow,
	McpFailureKind,
	McpMethodRow,
	McpServerOverview,
	McpToolRow,
} from "./data"
import { clientPlot, type McpWindow, SEMCONV_MCP_URL, seriesRows, toolColor } from "./view-data"

// A server's tools page (Effect UI), ported from the Foldkit `page/mcp/view-server` (now deleted): toolbar, scope, a metric strip that
// picks the chart, the tools table, then who calls, why calls fail, the protocol and what is sent.

export const McpMetric = Schema.Literals(["calls", "error_rate", "duration", "clients"])
export type McpMetric = typeof McpMetric.Type

/** Who a client is: its per-call `user_agent.original`, or the `clientInfo` it sent on initialize. */
export const McpClientIdentity = Schema.Literals(["ua", "info"])
export type McpClientIdentity = typeof McpClientIdentity.Type

export type ServerBodyOptions<M> = Readonly<{
	env: McpChartEnv<M>
	toolbar: View.Content<M>
	/** What the toolbar narrows the page to, for the scope row. */
	scope: string
	window: McpWindow
	/** Every tool the server answered in the window, before the filters. */
	toolCount: number
	/** A filter narrows the page: durations stay server-wide, an empty table blames the filters. */
	isFiltered: boolean
	metric: McpMetric
	percentile: ToolPercentile
	onSelectMetric: (metric: McpMetric) => M
	percentileToggle: View.Content<M>
	clientIdentity: McpClientIdentity
	clientToggle: View.Content<M>
	onOpenTool: (tool: string) => M
	nowMs: number
}>

const TILE = "min-w-0 flex-1 border-l border-border first:border-l-0"
const SPARK_BUCKETS = 24

const Subline = <M>(h: Html.H<M>, lead: string, rest: string) =>
	HStack(h, { gap: "1.5", align: "center", inline: true, as: "span", className: "tabular-nums" }).children(
		h.span.children(lead),
		Typography(h, { tone: "subtle" }).children(rest),
	)

const MetricStrip = <M>(h: Html.H<M>, data: McpServerOverview, options: ServerBodyOptions<M>) => {
	const { totals } = data
	const calls = Arr.takeRight(
		Arr.map(data.series, (point) => point.calls),
		SPARK_BUCKETS,
	)
	// Clients that only connected have no calls to rank or share.
	const callers = Arr.filter(data.clients, (client) => client.calls > 0)
	const topClient = callers[0]
	// The share is of the listed clients' calls: a tool search can empty the totals.
	const clientCalls = Arr.reduce(callers, 0, (sum, client) => sum + client.calls)
	const clientsPerBucket = Arr.map(
		data.series,
		(point) =>
			new Set(
				Arr.map(
					Arr.filter(data.clientSeries, (c) => c.bucket === point.bucket && c.calls > 0),
					(c) => c.seriesKey,
				),
			).size,
	)
	return h.div.class("flex flex-wrap border-b border-border @max-[900px]/page:flex-col").children(
		SelectableTile(h, {
			eyebrow: "Tool calls",
			value: formatNumber(totals.calls),
			spark: calls,
			// Spans that start inside the window have no earlier stretch to compare against.
			subline:
				data.firstSpanMs >= options.window.startMs
					? Subline(
							h,
							"first spans",
							`${formatClock(data.firstSpanMs, options.env.timeZone)} · nothing to compare`,
						)
					: Subline(
							h,
							`${data.tools.length} ${pluralize(data.tools.length, "tool")}`,
							`· ${callers.length} ${pluralize(callers.length, "client")}`,
						),
			isSelected: options.metric === "calls",
			onSelect: options.onSelectMetric("calls"),
			className: TILE,
		}),
		SelectableTile(h, {
			eyebrow: "Failed calls",
			value: formatErrorRate(errorRate(totals)),
			spark: Arr.takeRight(
				Arr.map(data.series, (point) => point.errors),
				SPARK_BUCKETS,
			),
			subline: Subline(
				h,
				`${totals.errors} ${pluralize(totals.errors, "tool error")}`,
				`· ${totals.statusErrors} with Error status`,
			),
			isSelected: options.metric === "error_rate",
			onSelect: options.onSelectMetric("error_rate"),
			className: TILE,
		}),
		h.div.class(cn("relative", TILE)).children(
			SelectableTile(h, {
				eyebrow: "Duration",
				value: formatDurationNs(totals[options.percentile]),
				spark: Arr.takeRight(
					Arr.map(data.series, (point) => point[options.percentile]),
					SPARK_BUCKETS,
				),
				subline: options.isFiltered
					? Subline(h, "all calls", `· p50 ${formatDurationNs(totals.p50)}`)
					: Subline(
							h,
							`p50 ${formatDurationNs(totals.p50)}`,
							`· p95 ${formatDurationNs(totals.p95)}`,
						),
				isSelected: options.metric === "duration",
				onSelect: options.onSelectMetric("duration"),
				ariaLabel: `${Str.toUpperCase(options.percentile)} duration`,
				className: "h-full",
			}),
			options.percentileToggle,
		),
		SelectableTile(h, {
			eyebrow: "Clients",
			value: String(callers.length),
			spark: Arr.takeRight(clientsPerBucket, SPARK_BUCKETS),
			subline:
				topClient === undefined
					? null
					: Subline(
							h,
							topClient.name,
							`${Math.round((topClient.calls / Math.max(clientCalls, 1)) * 100)}% of calls`,
						),
			isSelected: options.metric === "clients",
			onSelect: options.onSelectMetric("clients"),
			className: TILE,
		}),
	)
}

const MainChart = <M>(h: Html.H<M>, data: McpServerOverview, options: ServerBodyOptions<M>) => {
	const { env } = options
	switch (options.metric) {
		case "calls":
			return McpPlot(h, env, {
				chartId: "mcp-server-calls",
				title: "Tool calls",
				rows: seriesRows(data.series),
				series: [
					{ key: "calls", label: "Calls", token: "--primary" },
					{ key: "failed", label: "Failed", token: "--color-severity-error" },
				],
				format: "number",
				height: 220,
			})
		case "error_rate":
			return McpPlot(h, env, {
				chartId: "mcp-server-error-rate",
				title: "Failed calls",
				action: HeadingNote(h, `${options.window.bucketLabel} buckets`),
				rows: seriesRows(data.series),
				series: [{ key: "errorRate", label: "Failed", token: "--color-severity-error" }],
				format: "errorRate",
				height: 220,
			})
		case "duration":
			return McpPlot(h, env, {
				chartId: "mcp-server-duration",
				title: "Duration",
				rows: seriesRows(data.series),
				series: durationSeries(options.percentile),
				format: "durationNs",
				height: 220,
			})
		case "clients":
			return McpPlot(h, env, {
				chartId: "mcp-server-clients",
				title: "Tool calls by client",
				...clientPlot(data.clientSeries),
				format: "number",
				height: 220,
			})
	}
}

/** The Agent Tools duration cell: the picked percentile reads brighter. */
const Duration = <M>(h: Html.H<M>, value: number, isDriving: boolean, hidden?: string) =>
	NumberCell(
		h,
		formatDurationNs(value),
		cn("w-20", isDriving ? "text-foreground-soft" : "text-muted-foreground", hidden),
	)

const ToolRow = <M>(
	h: Html.H<M>,
	row: McpToolRow,
	index: number,
	maxRate: number,
	options: ServerBodyOptions<M>,
) => {
	const rate = errorRate(row)
	return ToolTableRow(h, { onClick: options.onOpenTool(row.tool) }).children(
		HStack(h, { gap: "2", shrink: true, grow: true, as: "span", className: "w-0" }).children(
			Swatch(h, { ariaHidden: true, color: toolColor(index) }),
			Typography(h, {
				size: "xs",
				tone: "foreground",
				mono: true,
				truncate: true,
				className: "block min-w-0",
			}).children(row.tool),
		),
		VolumeSpark(h, options.env.spark, `mcp-tool-spark-${row.tool}`, row.spark),
		NumberCell(h, formatNumber(row.calls), "w-20 text-foreground"),
		Duration(h, row.p50, options.percentile === "p50", "hidden @min-[900px]/panel:block"),
		Duration(h, row.p90, options.percentile === "p90"),
		Duration(h, row.p95, options.percentile === "p95", "hidden @min-[900px]/panel:block"),
		ShareCell(h, { ratio: rate, max: maxRate, label: formatErrorRate(rate), tone: errorTone(rate) }),
		h.span
			.class(cn(RESULT_LANE, "hidden @min-[640px]/panel:block"))
			.children(
				row.topError === null
					? Typography(h, { size: "xs", tone: "subtle", mono: true }).children(EMPTY_VALUE)
					: ErrorTypeChip(h, row.topError),
			),
		LastSeenCell(h, row.lastCallMs, options.nowMs, options.env.timeZone),
		HStack(h, {
			justify: "end",
			as: "span",
			className: typographyClass({ tone: "subtle", className: "w-3.5 shrink-0" }),
		}).children(Icon(h, "ChevronRightIcon", { size: 14 })),
	)
}

const ToolsSection = <M>(h: Html.H<M>, data: McpServerOverview, options: ServerBodyOptions<M>) => {
	const maxRate = Math.max(...Arr.map(data.tools, errorRate), 0.0001)
	return h.section
		.attrs({ "aria-label": "Tools", class: "@container/panel min-w-0 px-6 pt-5 pb-6" })
		.children(
			SectionTitle(h, "Tools", String(data.tools.length)),
			ToolTable(h).children(
				ToolTableHead(h).children(
					Th(h, { label: "Tool", width: columnClass({ min: "0" }) }),
					Th(h, {
						label: "Volume",
						width: "w-28 shrink-0",
						hidden: "hidden @min-[720px]/panel:flex",
					}),
					Th(h, { label: "Calls", width: "w-20 shrink-0", align: "right" }),
					Th(h, {
						label: "P50",
						width: "w-20 shrink-0",
						align: "right",
						hidden: "hidden @min-[900px]/panel:flex",
					}),
					Th(h, { label: "P90", width: "w-20 shrink-0", align: "right" }),
					Th(h, {
						label: "P95",
						width: "w-20 shrink-0",
						align: "right",
						hidden: "hidden @min-[900px]/panel:flex",
					}),
					Th(h, {
						label: "Failed",
						width: columnClass({ width: "36", shrink: false, inset: "6" }),
					}),
					Th(h, {
						label: "Top error",
						width: RESULT_LANE,
						hidden: "hidden @min-[640px]/panel:flex",
					}),
					Th(h, {
						label: "Last call",
						width: "w-24 shrink-0",
						align: "right",
						hidden: "hidden @min-[800px]/panel:flex",
					}),
					h.span.attrs({ "aria-hidden": "true", class: "w-3.5 shrink-0" }),
				),
				ToolTableBody(h).children(
					data.tools.length === 0
						? EmptyMessage(h, { mono: true }).children(
								options.isFiltered
									? "No tools match these filters"
									: "No tool calls in this window",
							)
						: Arr.map(data.tools, (row, index) => ToolRow(h, row, index, maxRate, options)),
				),
			),
			ToolTableFooter(
				h,
				data.tools.length === options.toolCount
					? `Showing all ${data.tools.length} ${pluralize(data.tools.length, "tool")}`
					: `${data.tools.length} of ${options.toolCount} tools`,
				`· ${formatNumber(data.totals.calls)} calls · ${formatErrorRate(errorRate(data.totals))} failed`,
			),
		)
}

const Half = <M>(
	h: Html.H<M>,
	title: string,
	right: View.Content<M> | undefined,
	children: View.Children<M, never>,
) =>
	h.section
		.class("min-w-0 border-b border-border px-6 pt-5 pb-5 @min-[900px]/page:[&:nth-child(odd)]:border-r")
		.children(SectionTitle(h, title, undefined, right), children)

const Note = <M>(h: Html.H<M>, children: View.Children<M, never>) =>
	h.p.class("mt-3 font-prose text-xs leading-relaxed text-muted-foreground").children(children)

/** Callers the panel lists before "N more": the rest are a long tail of one-off agents. */
const CLIENT_ROWS = 8

/** `hasConnects` is false on a stateless server: with no `initialize`, nothing to count. */
const ClientsHead = <M>(h: Html.H<M>, hasConnects: boolean) => {
	const label = (text: string, width: string, title?: string) =>
		Eyebrow(h, { variant: "mono", className: width }, [text]).attr("title", title)
	return HStack(h, { gap: "3", align: "center", className: "h-8 border-y border-border" }).children(
		label("Client", "w-0 flex-1"),
		label("Calls", "w-14 text-right"),
		hasConnects && label("Connects", "w-16 text-right", "initialize requests"),
		label("Sources", "w-14 text-right", "distinct client.address values"),
		label("Failed", "w-14 text-right"),
	)
}

const ClientRow = <M>(h: Html.H<M>, row: McpClientRow, max: number, hasConnects: boolean) => {
	const rate = errorRate(row)
	const isQuiet = row.calls === 0
	return HStack(h, {
		gap: "3",
		align: "center",
		className: "h-9 border-b border-border-subtle last:border-0",
	}).children(
		VStack(h, { gap: "1", justify: "center", shrink: true, grow: true, className: "w-0" }).children(
			HStack(h, {
				gap: "2",
				align: "center",
				shrink: true,
				as: "span",
				className: typographyClass({ mono: true, size: "xs" }),
			}).children(
				ClientIcon(h, row.name),
				h.span.class(cn("truncate", isQuiet && "text-muted-foreground")).children(row.name),
				KindTag(h, row.kind),
			),
			!isQuiet &&
				Meter(h, {
					value: row.calls,
					max,
					minVisible: 2,
					fillClassName: "bg-primary/70",
					track: "muted",
					corners: "bar",
					className: "h-1 w-full",
				}),
		),
		NumberCell(
			h,
			isQuiet ? EMPTY_VALUE : formatNumber(row.calls),
			cn("w-14", isQuiet ? "text-foreground-subtle" : "text-foreground"),
		),
		hasConnects &&
			NumberCell(
				h,
				row.connects === 0 ? EMPTY_VALUE : formatNumber(row.connects),
				"w-16 text-muted-foreground",
			),
		NumberCell(
			h,
			row.sources === 0 ? EMPTY_VALUE : formatNumber(row.sources),
			"w-14 text-muted-foreground",
		),
		NumberCell(
			h,
			row.errors === 0 ? EMPTY_VALUE : formatErrorRate(rate),
			cn("w-14", row.errors === 0 ? "text-foreground-subtle" : errorTone(rate).text),
		),
	)
}

/** A label row between the callers and the clients that only connected. */
const ClientGroupLabel = <M>(h: Html.H<M>, text: string) =>
	HStack(h, { align: "end", className: "h-8 border-b border-border-subtle pb-1.5" }).children(
		Eyebrow(h, { variant: "mono" }, [text]),
	)

/** One `clientInfo.name` and how many requests sent it. */
const ClientInfoRow = <M>(h: Html.H<M>, row: Readonly<{ name: string; count: number }>, max: number) =>
	HStack(h, {
		gap: "3",
		align: "center",
		className: "h-9 border-b border-border-subtle last:border-0",
	}).children(
		HStack(h, {
			gap: "2",
			align: "center",
			as: "span",
			className: "w-48 shrink-0 font-mono text-xs",
		}).children(ClientIcon(h, row.name), Typography(h, { truncate: true }).children(row.name)),
		Meter(h, {
			value: row.count,
			max,
			minVisible: 2,
			fillClassName: "bg-primary/70",
			track: "muted",
			corners: "bar",
			className: "h-1.5 min-w-0 flex-1",
		}),
		NumberCell(h, formatNumber(row.count), "w-14 text-foreground"),
	)

/** A failure kind's count, and its share of every tool call (caller mistakes are not failures). */
const FailureRow = <M>(h: Html.H<M>, row: McpFailureKind, calls: number) =>
	HStack(h, {
		gap: "3",
		align: "center",
		className: stripClass("insetRow"),
	}).children(
		h.div.class("min-w-0 flex-1").children(
			HStack(h, { gap: "2", wrap: true, className: typographyClass({ size: "xs" }) }).children(
				row.label,
				Arr.map(row.codes, (code) => Attr(h, code)),
			),
			h.div.class("mt-0.5 font-prose text-xs text-muted-foreground").children(row.detail),
		),
		NumberCell(
			h,
			String(row.count),
			cn("w-12", row.count > 0 ? "text-severity-error" : "text-foreground-subtle"),
		),
		NumberCell(
			h,
			row.count === 0 ? EMPTY_VALUE : formatErrorRate(row.count / Math.max(calls, 1)),
			"w-14 text-muted-foreground",
		),
	)

const MethodRow = <M>(h: Html.H<M>, row: McpMethodRow) =>
	HStack(h, {
		gap: "3",
		align: "center",
		className: "h-9 border-b border-border-subtle last:border-0",
	}).children(
		h.span.class("w-0 min-w-0 flex-1 truncate font-mono text-xs").children(row.method),
		NumberCell(h, formatNumber(row.calls), "w-16 text-foreground"),
		NumberCell(h, row.p50 === 0 ? "<1ms" : formatDurationNs(row.p50), "w-20 text-muted-foreground"),
		NumberCell(h, row.p95 === 0 ? "<1ms" : formatDurationNs(row.p95), "w-20 text-muted-foreground"),
	)

const CoverageRow = <M>(h: Html.H<M>, row: McpCoverageRow) =>
	HStack(h, {
		gap: "2.5",
		align: "start",
		className: "border-b border-border-subtle py-2 last:border-0",
	}).children(
		Icon(h, row.isPresent ? "CircleCheckIcon" : "CircleInfoIcon", {
			size: 14,
			className: cn("mt-0.5 shrink-0", row.isPresent ? "text-severity-info" : "text-foreground-subtle"),
		}),
		h.div.class("min-w-0 flex-1").children(
			HStack(h, { gap: "1.5", align: "center", wrap: true, className: "text-xs" }).children(
				row.label,
				Arr.map(row.attributes, (name) => Attr(h, name)),
			),
			h.div
				.class(
					cn(
						"mt-0.5 font-prose text-xs",
						row.isPresent ? "text-muted-foreground" : "text-foreground-soft",
					),
				)
				.children(row.detail),
		),
	)

const MethodsHead = <M>(h: Html.H<M>) => {
	const label = (text: string, width: string) => Eyebrow(h, { variant: "mono", className: width }, [text])
	return HStack(h, { gap: "3", align: "center", className: "h-8 border-y border-border" }).children(
		label("Method", "w-0 flex-1"),
		label("Calls", "w-16 text-right"),
		label("P50", "w-20 text-right"),
		label("P95", "w-20 text-right"),
	)
}

const ExternalLink = <M>(h: Html.H<M>, label: string, href: string) =>
	TextLink(h, { size: "2xs", href, tone: "muted", isMono: true })
		.attrs({ target: "_blank", rel: "noopener noreferrer" })
		.children(label, Icon(h, "ExternalLinkIcon", { size: 10 }))

/** Every tool error read off the span status: all Ok, some Ok, or none. */
const statusNote = (errors: number, statusErrors: number): string | undefined => {
	const ok = Math.max(errors - statusErrors, 0)
	if (errors === 0 || ok === 0) return undefined
	const reading = ok === errors ? "reads 0% failed" : "undercounts them"
	const lead =
		ok === errors
			? errors === 1
				? "The 1 failure has"
				: `All ${errors} have`
			: `${ok} of ${errors} have`
	return `${lead} span status Ok: the spec keeps tool errors off the status, so a status-only view ${reading}.`
}

/** The window's calls of one JSON-RPC method, 0 when it was not called. */
const callsOf = (data: McpServerOverview, name: string): number =>
	Option.match(
		Arr.findFirst(data.methods, (method) => method.method === name),
		{ onNone: () => 0, onSome: (method) => method.calls },
	)

const ClientsHalf = <M>(h: Html.H<M>, data: McpServerOverview, options: ServerBodyOptions<M>) => {
	// No `initialize` requests on a stateless server (MCP 2026-07-28).
	const hasConnects = callsOf(data, "initialize") > 0
	const isPerConnect = data.clientInfoUnit === "connect"
	// Without any `clientInfo` there is nothing to switch to.
	const toggle = data.clientInfo.length === 0 ? undefined : options.clientToggle
	if (options.clientIdentity === "info" && toggle !== undefined) {
		const max = Math.max(...Arr.map(data.clientInfo, (entry) => entry.count), 1)
		return Half(h, "Clients", toggle, [
			...Arr.map(data.clientInfo, (entry) => ClientInfoRow(h, entry, max)),
			Note(
				h,
				isPerConnect
					? [
							Attr(h, "clientInfo"),
							" arrives on initialize, so these count handshakes; a stateless request sends it with each call.",
						]
					: [Attr(h, "clientInfo"), " came with these requests, handshakes included."],
			),
		])
	}
	const callers = Arr.filter(data.clients, (client) => client.calls > 0)
	const quiet = Arr.filter(data.clients, (client) => client.calls === 0)
	const max = Math.max(...Arr.map(callers, (client) => client.calls), 1)
	const shown = Arr.take(callers, CLIENT_ROWS)
	const hidden = Arr.drop(callers, CLIENT_ROWS)
	const named = Arr.join(
		Arr.map(Arr.take(data.clientInfo, 3), (entry) => `${entry.name} ${entry.count}`),
		" · ",
	)
	const rest = data.clientInfo.length - 3
	return Half(h, "Clients", toggle, [
		ClientsHead(h, hasConnects),
		...Arr.map(shown, (client) => ClientRow(h, client, max, hasConnects)),
		hidden.length > 0 &&
			Note(h, [
				`${hidden.length} more ${pluralize(hidden.length, "client")} · ${formatNumber(
					Arr.reduce(hidden, 0, (sum, client) => sum + client.calls),
				)} calls`,
			]),
		quiet.length > 0 && ClientGroupLabel(h, `Connected, no tool calls · ${quiet.length}`),
		...Arr.map(quiet, (client) => ClientRow(h, client, max, hasConnects)),
		Note(h, [
			"Calls carry ",
			Attr(h, "user_agent.original"),
			...(hasConnects
				? ["; a connect is one ", Attr(h, "initialize"), ", and agents reconnect often."]
				: ["."]),
			...(named === ""
				? []
				: [
						" ",
						Attr(h, "clientInfo"),
						` ${isPerConnect ? "per connect" : "per request"}: ${named}${rest > 0 ? ` · ${rest} more` : ""}.`,
					]),
		]),
	])
}

const DetailGrid = <M>(h: Html.H<M>, data: McpServerOverview, options: ServerBodyOptions<M>) => {
	const handshakes = callsOf(data, "initialize")
	const toolCalls = callsOf(data, "tools/call")
	const status = statusNote(data.totals.errors, data.totals.statusErrors)
	return h.div.class("grid @min-[900px]/page:grid-cols-2").children(
		ClientsHalf(h, data, options),
		Half(h, "Why calls fail", HeadingNote(h, `${data.totals.errors} failed`), [
			...Arr.map(data.failures, (row) => FailureRow(h, row, data.totals.calls)),
			status !== undefined && Note(h, [status]),
		]),
		Half(
			h,
			"Protocol methods",
			toolCalls === 0 || handshakes === 0
				? undefined
				: HeadingNote(h, `${(handshakes / toolCalls).toFixed(2)} initialize per tool call`),
			[MethodsHead(h), ...Arr.map(data.methods, (row) => MethodRow(h, row))],
		),
		Half(
			h,
			"Instrumentation",
			ExternalLink(h, "MCP conventions", SEMCONV_MCP_URL),
			Arr.map(data.coverage, (row) => CoverageRow(h, row)),
		),
	)
}

/** Everything under the page header. */
export const ServerBody = <M>(h: Html.H<M>, data: McpServerOverview, options: ServerBodyOptions<M>) => {
	const callerCount = Arr.filter(data.clients, (client) => client.calls > 0).length
	return VStack(h).children(
		options.toolbar,
		McpScopeRow(
			h,
			options.scope,
			formatNumber(data.totals.calls),
			`tool calls · ${callerCount} ${pluralize(callerCount, "client")}`,
		),
		MetricStrip(h, data, options),
		MainChart(h, data, options),
		ToolsSection(h, data, options),
		h.div.class("border-t border-border").children(DetailGrid(h, data, options)),
	)
}
