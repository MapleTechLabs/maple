// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** One row of the Local traces list, and the list's toolbar with its span-scope banner. */
import type { Html } from "@effect/ui/html"
import { EMPTY_VALUE, formatDuration, formatNumber } from "@maple/ui/lib/format"
import { getHttpInfo } from "@maple/ui/lib/http"
import { formatRelativeFrom } from "@maple/ui/lib/time-format"
import { cn } from "@maple/ui/lib/utils"
import { Button } from "@maple/views/kit/Button"
import { Badge } from "@maple/views/kit/Display"
import { HttpSpanLabel } from "@maple/views/kit/HttpSpanLabel"
import { ServiceLabel } from "@maple/views/kit/ServiceLabel"
import { HStack } from "@maple/views/kit/Stack"
import { StatusDot } from "@maple/views/kit/StatusDot"
import { TableCell } from "@maple/views/kit/Table"
import { ServicePills, TraceStatusBadge } from "@maple/views/kit/TraceBadges"
import { Typography } from "@maple/views/kit/Typography"
import { hstackClass } from "@maple/views/ui/stack.helpers"
import { typographyClass } from "@maple/views/ui/typography.helpers"
import { DateTime } from "effect"
import { formatUtcTitle } from "../../../lib/time"
import { formatDateTime, type TimeFormat } from "../../../page/kit/local-time"
import { hrefFor } from "../../../route"
import { LinkRow, RowLink } from "../../kit/RowLink"
import {
	RefreshButton,
	TimeRangeSelect,
	Toolbar,
	ToolbarSearch,
	ToolbarStat,
	ToolbarStats,
} from "../../kit/Toolbar"
import { LocalTracesMessage } from "./def"
import type { TraceFilters } from "./filters"
import type { TraceRow } from "./rows"

type H = Html.H<LocalTracesMessage>

export const TraceTableRow = (
	h: H,
	row: TraceRow,
	query: URLSearchParams,
	nowMs: number,
	timeFormat: TimeFormat,
) => {
	const href = hrefFor(`/traces/${encodeURIComponent(row.traceId)}`, query)
	const httpStatusCode = getHttpInfo({
		spanName: row.rootSpanName,
		spanKind: row.rootSpanKind,
		spanAttributes: { ...row.rootSpanAttributes },
	})?.statusCode
	const pills = ServicePills(h, row.services)
	return LinkRow(h, cn(row.hasError && "bg-severity-error-a1"))
		.key(row.traceId)
		.children(
			TableCell(h, "min-w-0").children(
				RowLink(h, {
					href,
					label: `Trace ${row.rootSpanName || row.traceId}`,
					className: hstackClass({ gap: "2" }),
				}).children(
					// The status cell shows the root's HTTP code, so a child error needs its own mark.
					...(row.hasError
						? [StatusDot(h, { tone: "crit" }), h.span.class("sr-only").children("Errored")]
						: []),
					HttpSpanLabel(h, {
						spanName: row.rootSpanName,
						spanKind: row.rootSpanKind,
						spanAttributes: row.rootSpanAttributes,
						className: "min-w-0",
						textClassName: "text-xs",
					}),
				),
			),
			TableCell(h).children(pills === null ? [] : [pills]),
			TableCell(h, "text-right tabular-nums").children(formatDuration(row.durationMs)),
			TableCell(h, "text-right tabular-nums text-muted-foreground").children(
				row.spanCount === null ? EMPTY_VALUE : formatNumber(row.spanCount),
			),
			TableCell(h).children(
				TraceStatusBadge(h, { hasError: row.hasError, httpStatusCode: httpStatusCode ?? null }),
			),
			TableCell(h, "text-right text-xs whitespace-nowrap text-muted-foreground")
				.attr(
					"title",
					`${formatDateTime(timeFormat, row.startTime)} (${formatUtcTitle(row.startTime)})`,
				)
				.children(formatRelativeFrom(DateTime.toEpochMillis(row.startTime), nowMs)),
		)
}

const SpanScopeBanner = (h: H, filters: TraceFilters) =>
	HStack(h, { wrap: true, shrink: true, grow: true, className: "gap-x-2 gap-y-1 text-sm" }).children(
		Typography(h, { tone: "muted" }).children("Traces containing a span"),
		...(filters.service
			? [
					Typography(h, { tone: "muted" }).children("from"),
					Badge(h, { variant: "outline", className: typographyClass({ size: "xs" }) }).children(
						ServiceLabel(h, { serviceName: filters.service, dot: "sm", truncate: "none" }),
					),
				]
			: []),
		...(filters.span
			? [
					Typography(h, { tone: "muted" }).children("named"),
					Badge(h, { variant: "outline", mono: true, className: "max-w-64 truncate" })
						.attr("title", filters.span)
						.children(filters.span),
				]
			: []),
		Button(h, { variant: "ghost", size: "xs" }, ["Root spans only"]).on(
			"click",
			LocalTracesMessage.ClickedExitSpanScope(),
		),
	)

export const TracesToolbar = (
	h: H,
	filters: TraceFilters,
	options: Readonly<{
		searchText: string
		isReloading: boolean
		rowCount: number
		hasNextPage: boolean
		range: string
		hasNewData: boolean
	}>,
) => {
	const spanScope = filters.scope === "spans"
	return Toolbar(h).children(
		spanScope && SpanScopeBanner(h, filters),
		!(spanScope && filters.span) &&
			ToolbarSearch(h, {
				id: "traces-search",
				value: options.searchText,
				placeholder: spanScope ? "Filter by any span name…" : "Filter by span name…",
				onInput: (text) => LocalTracesMessage.ChangedSearch({ text }),
				onClear: LocalTracesMessage.ClickedClearSearch(),
				className: "min-w-48 flex-1",
			}),
		ToolbarStats(h, "shrink-0").children(
			ToolbarStat(h, { value: options.rowCount, label: options.hasNextPage ? "traces+" : "traces" }),
			RefreshButton(h, {
				isSpinning: options.isReloading,
				hasNewData: options.hasNewData,
				onRefresh: LocalTracesMessage.ClickedRefresh(),
			}),
			TimeRangeSelect(h, options.range, (range) => LocalTracesMessage.ChangedRange({ range })),
		),
	)
}
