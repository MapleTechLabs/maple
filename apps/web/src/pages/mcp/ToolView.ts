import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { formatErrorRate, formatNumber, pluralize } from "@maple/ui/lib/format"
import { TONE_FILL } from "@maple/ui/lib/tone"
import { EmptyMessage } from "@maple/views/kit/Empty"
import { Icon } from "@maple/views/kit/Icon"
import { MiniBars } from "@maple/views/kit/MiniBars"
import { FilteredEmpty } from "@maple/views/kit/SignalEmptyState"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import { columnClass } from "@maple/views/kit/column.helpers"
import { typographyClass } from "@maple/views/kit/typography.helpers"
import { Number as Num, Array as Arr, Schema, String as Str } from "effect"
import { RelativeTime } from "../../kit/RelativeTime"
import type { ToolPercentile } from "../../kit/tools/model"
import { durationSeries } from "../../kit/tools/plot"
import {
	ShareCell,
	Th,
	ToolTable,
	ToolTableBody,
	ToolTableFooter,
	ToolTableHead,
	ToolTableRow,
} from "../../kit/ToolTable"
import type { McpCallRow, McpErrorGroup, McpToolDetail } from "./data"
import {
	Attr,
	ClientIcon,
	DurationMeterCell,
	ErrorTypeChip,
	HeadingNote,
	IdCell,
	LastSeenCell,
	type McpChartEnv,
	McpPlot,
	McpScopeRow,
	NumberCell,
	RESULT_LANE,
	ResultCell,
	SectionTitle,
} from "./McpKit"
import type { McpTracesTarget } from "./shared"
import { clientPlot, type McpWindow, seriesRows } from "./view-data"

// One MCP tool's page (Effect UI), ported from the Foldkit `page/mcp/view-tool` (now deleted): four charts, the failures grouped by
// `error.type` (and message, once the server records one), then the calls.

/** Which calls the Calls table lists. */
export const McpCallList = Schema.Literals(["slowest", "failed", "recent"])
export type McpCallList = typeof McpCallList.Type

export type ToolBodyOptions<M> = Readonly<{
	env: McpChartEnv<M>
	toolbar: View.Content<M>
	/** What the toolbar narrows the page to, for the scope row. */
	scope: string
	window: McpWindow
	percentile: ToolPercentile
	callList: McpCallList
	callsToggle: View.Content<M>
	traceHref: (traceId: string, timeMs: number) => string
	tracesHref: (target?: Omit<McpTracesTarget, "service" | "search" | "tool">) => string
	nowMs: number
}>

const CELL = "@min-[900px]/page:[&:nth-child(odd)]:border-r"

const Charts = <M>(h: Html.H<M>, data: McpToolDetail, options: ToolBodyOptions<M>) => {
	const { env } = options
	const rows = seriesRows(data.series)
	return h.div.class("grid @min-[900px]/page:grid-cols-2").children(
		McpPlot(h, env, {
			chartId: "mcp-tool-calls",
			title: "Tool calls",
			tracesHref: options.tracesHref({}),
			rows,
			series: [
				{ key: "calls", label: "Calls", token: "--primary" },
				{ key: "failed", label: "Failed", token: "--color-severity-error" },
			],
			format: "number",
			height: 160,
			className: CELL,
		}),
		McpPlot(h, env, {
			chartId: "mcp-tool-error-rate",
			title: "Failure rate",
			action: HeadingNote(h, `${formatNumber(data.errors)} of ${formatNumber(data.calls)}`),
			tracesHref: options.tracesHref({ failingOnly: true }),
			rows,
			series: [{ key: "errorRate", label: "Failure rate", token: "--color-severity-error" }],
			format: "errorRate",
			height: 160,
			className: CELL,
		}),
		McpPlot(h, env, {
			chartId: "mcp-tool-duration",
			title: "Duration",
			tracesHref: options.tracesHref({}),
			rows,
			series: durationSeries(options.percentile),
			format: "durationNs",
			height: 160,
			className: CELL,
		}),
		McpPlot(h, env, {
			chartId: "mcp-tool-clients",
			title: "Calls by client",
			tracesHref: options.tracesHref({}),
			...clientPlot(data.clientSeries),
			format: "number",
			height: 160,
			className: CELL,
		}),
	)
}

const RowChevron = <M>(h: Html.H<M>, icon: "ChevronRightIcon" | "ArrowRightIcon") =>
	HStack(h, {
		justify: "end",
		as: "span",
		className: typographyClass({ tone: "subtle", className: "w-3.5 shrink-0" }),
	}).children(Icon(h, icon, { size: 14 }))

const ErrorRow = <M>(h: Html.H<M>, group: McpErrorGroup, total: number, options: ToolBodyOptions<M>) => {
	const share = Num.divideUnsafe(group.count, Num.ReducerMax.combine(total, 1))
	return ToolTableRow(h, { href: options.tracesHref({ errorType: group.errorType }) }).children(
		HStack(h, {
			gap: "2",
			align: "center",
			shrink: true,
			grow: true,
			as: "span",
			className: "w-0 font-mono text-xs",
		}).children(
			ErrorTypeChip(h, group.errorType),
			group.message === null
				? Typography(h, { tone: "subtle", truncate: true }).children("no message recorded")
				: Typography(h, { tone: "foreground", truncate: true }).children(group.message),
		),
		h.span.class("hidden w-24 shrink-0 items-center @min-[720px]/panel:flex").children(
			MiniBars(h, {
				values: group.trend,
				color: "var(--color-severity-error)",
				floor: 12.5,
				floorColor: "var(--input)",
				minHeight: 18.75,
				gap: group.trend.length > 12 ? 1 : 4.3,
				className: "h-4 w-24 shrink-0",
			}),
		),
		ShareCell(h, {
			ratio: share,
			max: 1,
			label: formatErrorRate(share),
			tone: { bar: TONE_FILL.crit, text: "text-muted-foreground" },
		}),
		NumberCell(h, String(group.count), "w-20 text-foreground"),
		NumberCell(h, String(group.clients), "hidden w-20 text-muted-foreground @min-[640px]/panel:block"),
		LastSeenCell(h, group.lastSeenMs, options.nowMs, options.env.timeZone),
		RowChevron(h, "ChevronRightIcon"),
	)
}

const Failures = <M>(h: Html.H<M>, data: McpToolDetail, options: ToolBodyOptions<M>) => {
	const isUnnamed =
		data.errorGroups.length > 0 && Arr.every(data.errorGroups, (group) => group.message === null)
	return h.section
		.attrs({ "aria-label": "Failures", class: "@container/panel min-w-0 px-(--page-gutter) pt-5 pb-2" })
		.children(
			SectionTitle(
				h,
				"Failures",
				`${data.errors} ${pluralize(data.errors, "failed call")} · ${data.errorGroups.length} ${pluralize(data.errorGroups.length, "kind")}`,
				Typography(h, { size: "2xs", tone: "muted", mono: true }).children(
					"grouped by ",
					Attr(h, "error.type"),
				),
			),
			ToolTable(h).children(
				ToolTableHead(h).children(
					Th(h, { label: "Error", width: columnClass({ min: "0" }) }),
					Th(h, {
						label: options.window.label,
						width: "w-24 shrink-0",
						hidden: "hidden @min-[720px]/panel:flex",
					}),
					Th(h, { label: "Share", width: columnClass({ width: "36", shrink: false, inset: "6" }) }),
					Th(h, { label: "Count", width: "w-20 shrink-0", align: "right" }),
					Th(h, {
						label: "Clients",
						width: "w-20 shrink-0",
						align: "right",
						hidden: "hidden @min-[640px]/panel:flex",
					}),
					Th(h, {
						label: "Last seen",
						width: "w-24 shrink-0",
						align: "right",
						hidden: "hidden @min-[800px]/panel:flex",
					}),
					h.span.attrs({ "aria-hidden": "true", class: "w-3.5 shrink-0" }),
				),
				ToolTableBody(h).children(
					data.errorGroups.length === 0
						? EmptyMessage(h, { mono: true }).children("No failed calls in this window")
						: Arr.map(data.errorGroups, (group) => ErrorRow(h, group, data.errors, options)),
				),
			),
			isUnnamed &&
				HStack(h, {
					gap: "2.5",
					align: "start",
					className: "mt-3 rounded-md border border-border bg-card px-3 py-2.5",
				}).children(
					Icon(h, "CircleInfoIcon", {
						size: 14,
						className: typographyClass({ tone: "muted", className: "mt-0.5 shrink-0" }),
					}),
					h.p
						.class("font-prose text-xs leading-relaxed text-muted-foreground")
						.children(
							"These failures carry no message, so they group as one. Record the tool's error text as an ",
							Attr(h, "exception"),
							" event on the span (or opt into ",
							Attr(h, "gen_ai.tool.call.result"),
							") and they split by cause, the way Agent Sessions groups them.",
						),
				),
		)
}

const CallRow = <M>(h: Html.H<M>, call: McpCallRow, max: number, options: ToolBodyOptions<M>) =>
	ToolTableRow(h, { href: options.traceHref(call.traceId, call.timeMs) }).children(
		h.span.class("w-20 shrink-0 font-mono text-xs text-muted-foreground").children(
			RelativeTime(h, {
				value: call.timeMs,
				variant: "orDate",
				nowMs: options.nowMs,
				timeZone: options.env.timeZone,
			}),
		),
		HStack(h, {
			gap: "2",
			align: "center",
			shrink: true,
			grow: true,
			as: "span",
			className: "w-0 min-w-32 font-mono text-xs",
		}).children(ClientIcon(h, call.client, 12), Typography(h, { truncate: true }).children(call.client)),
		IdCell(h, `#${call.requestId}`, "hidden w-16 text-foreground-subtle @min-[640px]/panel:block"),
		DurationMeterCell(h, { durationNs: call.durationNs, max, isFailed: call.errorType !== null }),
		ResultCell(h, call.errorType),
		IdCell(
			h,
			Str.slice(0, 8)(call.traceId),
			"hidden w-20 text-muted-foreground @min-[800px]/panel:block",
		),
		RowChevron(h, "ArrowRightIcon"),
	)

const LIST_NOUN = { slowest: "slowest", recent: "most recent" } satisfies {
	readonly [K in Exclude<McpCallList, "failed">]: string
}

const Calls = <M>(h: Html.H<M>, data: McpToolDetail, options: ToolBodyOptions<M>) => {
	const list = data[options.callList]
	const max = Num.ReducerMax.combineAll([...Arr.map(list, (call) => call.durationNs), 1])
	return h.section
		.attrs({ "aria-label": "Calls", class: "@container/panel min-w-0 px-(--page-gutter) pt-6 pb-6" })
		.children(
			SectionTitle(h, "Calls", undefined, options.callsToggle),
			ToolTable(h).children(
				ToolTableHead(h).children(
					Th(h, { label: "Time", width: "w-20 shrink-0" }),
					Th(h, { label: "Client", width: columnClass({ min: "32" }) }),
					Th(h, {
						label: "Request",
						width: "w-16 shrink-0",
						align: "right",
						hidden: "hidden @min-[640px]/panel:flex",
					}),
					Th(h, { label: "Duration", width: "w-52 shrink-0", align: "right" }),
					Th(h, { label: "Result", width: RESULT_LANE }),
					Th(h, {
						label: "Trace",
						width: "w-20 shrink-0",
						align: "right",
						hidden: "hidden @min-[800px]/panel:flex",
					}),
					h.span.attrs({ "aria-hidden": "true", class: "w-3.5 shrink-0" }),
				),
				ToolTableBody(h).children(
					list.length === 0
						? FilteredEmpty(h, { noun: "calls", description: "", className: "py-10 md:py-12" })
						: Arr.map(list, (call) => CallRow(h, call, max, options)),
				),
			),
			ToolTableFooter(
				h,
				options.callList === "failed"
					? `${list.length} of ${formatNumber(data.errors)} failed`
					: `${list.length} ${LIST_NOUN[options.callList]} of ${formatNumber(data.calls)}`,
				"· each row opens its trace",
			),
		)
}

/** Everything under the tool page's header. */
export const ToolBody = <M>(h: Html.H<M>, data: McpToolDetail, options: ToolBodyOptions<M>) =>
	VStack(h).children(
		options.toolbar,
		McpScopeRow(
			h,
			options.scope,
			formatNumber(data.calls),
			`calls · ${formatNumber(data.errors)} failed`,
		),
		Charts(h, data, options),
		Failures(h, data, options),
		Calls(h, data, options),
	)
