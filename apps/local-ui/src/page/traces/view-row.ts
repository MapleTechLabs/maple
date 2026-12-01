import { formatUtcTitle } from "../../lib/time"
import { formatDateTime, type TimeFormat } from "../kit/local-time"
import { EMPTY_VALUE, formatDuration, formatNumber } from "@maple/ui/lib/format"
import { getHttpInfo } from "@maple/ui/lib/http"
import { formatRelativeFrom } from "@maple/ui/lib/time-format"
import { cn } from "@maple/ui/lib/utils"
import { httpSpanLabel } from "@maple/views/ui/http-span-label"
import { statusDot } from "@maple/views/ui/status-dot"
import { tableCell } from "@maple/views/ui/table"
import { servicePills, traceStatusBadge } from "@maple/views/ui/trace-badges"
import { DateTime } from "effect"
import type { Html, HtmlBuilder } from "foldkit/html"
import { hrefFor } from "../../route"
import { linkRow, rowLink } from "../kit/row-link"
import type { Message } from "./message"
import type { TraceRow } from "./model"
import { hstackClass } from "@maple/views/ui/stack"

// One row of the traces list.

export const traceRow = (
	h: HtmlBuilder<Message>,
	row: TraceRow,
	query: URLSearchParams,
	nowMs: number,
	timeFormat: TimeFormat,
): Html => {
	const href = hrefFor(`/traces/${encodeURIComponent(row.traceId)}`, query)
	const httpStatusCode = getHttpInfo({
		spanName: row.rootSpanName,
		spanKind: row.rootSpanKind,
		spanAttributes: { ...row.rootSpanAttributes },
	})?.statusCode
	const pills = servicePills(h, row.services)
	return linkRow(h, cn(row.hasError && "bg-severity-error-a1"), [
		tableCell(
			h,
			[
				rowLink(
					h,
					{
						href,
						label: `Trace ${row.rootSpanName || row.traceId}`,
						className: hstackClass({ gap: "2" }),
					},
					[
						// The status cell shows the root's HTTP code, so a child error needs its own mark.
						...(row.hasError
							? [statusDot(h, { tone: "crit" }), h.span([h.Class("sr-only")], ["Errored"])]
							: []),
						httpSpanLabel(h, {
							spanName: row.rootSpanName,
							spanKind: row.rootSpanKind,
							spanAttributes: row.rootSpanAttributes,
							className: "min-w-0",
							textClassName: "text-xs",
						}),
					],
				),
			],
			"min-w-0",
		),
		tableCell(h, pills === null ? [] : [pills]),
		tableCell(h, [formatDuration(row.durationMs)], "text-right tabular-nums"),
		tableCell(
			h,
			[row.spanCount === null ? EMPTY_VALUE : formatNumber(row.spanCount)],
			"text-right tabular-nums text-muted-foreground",
		),
		tableCell(h, [
			traceStatusBadge(h, { hasError: row.hasError, httpStatusCode: httpStatusCode ?? null }),
		]),
		tableCell(
			h,
			[formatRelativeFrom(DateTime.toEpochMillis(row.startTime), nowMs)],
			"text-right text-xs whitespace-nowrap text-muted-foreground",
			[h.Title(`${formatDateTime(timeFormat, row.startTime)} (${formatUtcTitle(row.startTime)})`)],
		),
	])
}
