import { Number as Num } from "effect"
import { Badge } from "@maple/views/kit/Display"
import {
	Table,
	TableHeader,
	TableBody,
	TableRow,
	TableHead,
	TableCell,
	NumericTableCell,
	SortButton,
	ariaSort,
} from "@maple/views/kit/Table"
import { WATERFALL_ROWS } from "../../trace-explorer/fixture"
import { choice, Msg, type Example } from "../model"

export const controls = { Variant: ["default", "card", "bare"], Size: ["default", "sm", "xs"] } as const

export const example: Example = (h, model) => {
	const isActive = model.value !== ""
	const direction = model.value === "desc" ? "desc" : "asc"
	const rows = isActive
		? WATERFALL_ROWS.toSorted((a, b) =>
				direction === "desc"
					? Num.subtract(b.span.durationMs, a.span.durationMs)
					: Num.subtract(a.span.durationMs, b.span.durationMs),
			)
		: WATERFALL_ROWS
	const sort = SortButton(
		h,
		{
			isActive,
			direction,
			align: "right",
			className: "relative after:absolute after:-inset-y-2 after:inset-x-0 data-active:text-foreground",
		},
		["Duration"],
	)
		.id("ds-sort")
		.on("click", Msg.Change({ value: direction === "desc" ? "asc" : "desc" }))
	return Table(h, {
		ariaLabel: "Example checkout spans",
		size: choice(model, controls, "Size"),
		variant: choice(model, controls, "Variant"),
	}).children(
		TableHeader(h).children(
			TableRow(h).children(
				TableHead(h, ["Span"]).attr("scope", "col"),
				TableHead(h, ["Service"], "hidden sm:table-cell").attr("scope", "col"),
				TableHead(h, [sort], "text-right").attrs({ scope: "col", ...ariaSort(isActive, direction) }),
			),
		),
		TableBody(h).children(
			rows.map(({ span, color }) =>
				TableRow(h)
					.key(span.spanId)
					.attr("data-duration", String(span.durationMs))
					.children(
						TableCell(h, "font-mono text-xs").children(
							span.spanName,
							h.span
								.class("sm:hidden block mt-1.5 text-muted-foreground")
								.children(span.serviceName),
						),
						TableCell(h, "hidden sm:table-cell").children(
							Badge(h, { variant: `chart-${color}` }).children(span.serviceName),
						),
						NumericTableCell(h).children(`${span.durationMs} ms`),
					),
			),
		),
	)
}
