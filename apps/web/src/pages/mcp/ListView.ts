import type { Html } from "effect/ui/html"
import type { McpServerItem } from "@maple/domain/http"
import { formatErrorRate, formatNumber } from "@maple/ui/lib/format"
import { Button } from "@maple/views/kit/Button"
import { Icon } from "@maple/views/kit/Icon"
import { ServiceLabel } from "@maple/views/kit/ServiceLabel"
import { HStack } from "@maple/views/kit/Stack"
import { TextLink } from "@maple/views/kit/TextLink"
import { Typography } from "@maple/views/kit/Typography"
import { columnClass } from "@maple/views/kit/column.helpers"
import { SkeletonList } from "@maple/views/kit/Skeleton"
import { typographyClass } from "@maple/views/kit/typography.helpers"
import { errorRate, formatDurationNs } from "@maple/web-data/lib/tool-analytics"
import { Number as Num, Array as Arr } from "effect"
import { errorTone } from "../../kit/tools/error-tone"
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
	LastSeenCell,
	type McpSparkEnv,
	NumberCell,
	SectionTitle,
	VolumeSpark,
} from "./McpKit"
import { SEMCONV_MCP_URL } from "./view-data"

// `/mcp-servers`' body (Effect UI), ported from the Foldkit `page/mcp/view-list` (now deleted): every service that answers MCP requests, one row each.

export type ListBodyOptions<M> = Readonly<{
	onOpenServer: (service: string) => M
	onInstrument: M
	nowMs: number
	timeZone: string
	spark: McpSparkEnv<M>
}>

const ServerRow = <M>(h: Html.H<M>, row: McpServerItem, maxRate: number, options: ListBodyOptions<M>) => {
	const rate = errorRate(row)
	return ToolTableRow(h, { onClick: options.onOpenServer(row.service) }).children(
		ServiceLabel(h, {
			serviceName: row.service,
			size: "xs",
			tone: "foreground",
			className: "w-0 min-w-32 flex-1",
		}),
		h.span
			.class("hidden w-24 shrink-0 font-mono text-2xs text-muted-foreground @min-[1120px]/panel:block")
			.children(row.protocolVersion),
		VolumeSpark(h, options.spark, `mcp-server-spark-${row.service}`, row.spark),
		NumberCell(h, formatNumber(row.calls), "w-20 text-foreground"),
		ShareCell(h, { ratio: rate, max: maxRate, label: formatErrorRate(rate), tone: errorTone(rate) }),
		NumberCell(h, formatDurationNs(row.p95), "w-20 text-foreground-soft"),
		NumberCell(h, String(row.tools), "hidden w-14 text-muted-foreground @min-[640px]/panel:block"),
		h.span
			.class(
				"hidden w-40 shrink-0 items-center gap-1.5 pl-4 font-mono text-xs @min-[1000px]/panel:flex",
			)
			.children(
				ClientIcon(h, row.topClient, 12),
				row.topClient,
				Typography(h, { tone: "subtle" }).children(
					`${Num.round(Num.multiply(row.topClientShare, 100), 0)}%`,
				),
			),
		LastSeenCell(h, row.lastCallMs, options.nowMs, options.timeZone),
		HStack(h, {
			justify: "end",
			as: "span",
			className: typographyClass({ tone: "subtle", className: "w-3.5 shrink-0" }),
		}).children(Icon(h, "ChevronRightIcon", { size: 14 })),
	)
}

/** The quiet strip under the table: any server that follows the conventions joins the list. */
const AddServerStrip = <M>(h: Html.H<M>, onInstrument: M) =>
	HStack(h, {
		gap: "4",
		align: "center",
		justify: "between",
		wrap: true,
		className: "mt-6 rounded-md border border-dashed border-border px-4 py-3",
	}).children(
		HStack(h, {
			gap: "3",
			align: "center",
			as: "span",
			className: "font-prose text-sm text-muted-foreground",
		}).children(
			Icon(h, "PlugIcon", { size: 16, className: "shrink-0" }),
			h.span.children(
				"Any MCP server that sends spans with ",
				Attr(h, "mcp.method.name"),
				" shows up here, ours or yours.",
			),
		),
		HStack(h, { gap: "4", align: "center", as: "span", className: "shrink-0" }).children(
			TextLink(h, { href: SEMCONV_MCP_URL, tone: "muted", size: "sm", className: "gap-1.5" })
				.attrs({ target: "_blank", rel: "noopener noreferrer" })
				.children("MCP conventions", Icon(h, "ExternalLinkIcon", { size: 12 })),
			Button(h, { variant: "outline", size: "sm" }, [
				Icon(h, "PlugIcon", { size: 14 }),
				"Instrument a server",
			]).on("click", onInstrument),
		),
	)

const ListHead = <M>(h: Html.H<M>) =>
	ToolTableHead(h).children(
		Th(h, { label: "Server", width: columnClass({ min: "32" }) }),
		Th(h, {
			label: "Protocol",
			width: "w-24 shrink-0",
			hidden: "hidden @min-[1120px]/panel:flex",
		}),
		Th(h, {
			label: "Volume",
			width: "w-28 shrink-0",
			hidden: "hidden @min-[720px]/panel:flex",
		}),
		Th(h, { label: "Tool calls", width: "w-20 shrink-0", align: "right" }),
		Th(h, {
			label: "Failed",
			width: columnClass({ width: "36", shrink: false, inset: "6" }),
		}),
		Th(h, { label: "P95", width: "w-20 shrink-0", align: "right" }),
		Th(h, {
			label: "Tools",
			width: "w-14 shrink-0",
			align: "right",
			hidden: "hidden @min-[640px]/panel:flex",
		}),
		Th(h, {
			label: "Top client",
			width: "w-40 shrink-0 pl-4",
			hidden: "hidden @min-[1000px]/panel:flex",
		}),
		Th(h, {
			label: "Last call",
			width: "w-24 shrink-0",
			align: "right",
			hidden: "hidden @min-[800px]/panel:flex",
		}),
		h.span.attrs({ "aria-hidden": "true", class: "w-3.5 shrink-0" }),
	)

/** The servers list while its read or its charts are out: the table, with bars for rows. */
export const ServersLoading = <M>(h: Html.H<M>) =>
	h.section
		.attrs({
			"aria-label": "Servers",
			"aria-busy": "true",
			class: "@container/panel min-w-0 border-t border-border px-(--page-gutter) pt-5 pb-6",
		})
		.children(
			SectionTitle(h, "Servers", undefined),
			ToolTable(h).children(
				ListHead(h),
				SkeletonList(h, { rows: 8, rowClassName: "h-[38px]", className: "gap-1.5 py-1.5" }),
			),
		)

export const ListBody = <M>(
	h: Html.H<M>,
	rows: ReadonlyArray<McpServerItem>,
	options: ListBodyOptions<M>,
) => {
	const maxRate = Num.ReducerMax.combineAll([...Arr.map(rows, errorRate), 0.0001])
	const calls = Arr.reduce(rows, 0, (sum, row) => Num.sum(sum, row.calls))
	const errors = Arr.reduce(rows, 0, (sum, row) => Num.sum(sum, row.errors))
	return h.section
		.attrs({
			"aria-label": "Servers",
			class: "@container/panel min-w-0 border-t border-border px-(--page-gutter) pt-5 pb-6",
		})
		.children(
			SectionTitle(h, "Servers", String(rows.length)),
			ToolTable(h).children(
				ListHead(h),
				ToolTableBody(h).children(Arr.map(rows, (row) => ServerRow(h, row, maxRate, options))),
			),
			ToolTableFooter(
				h,
				`${rows.length} MCP ${rows.length === 1 ? "server" : "servers"}`,
				`· ${formatNumber(calls)} tool calls · ${formatNumber(errors)} failed`,
			),
			AddServerStrip(h, options.onInstrument),
		)
}
