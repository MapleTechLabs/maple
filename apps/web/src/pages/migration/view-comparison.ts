/** One item's comparison: what the old tool showed, what Maple shows, and which parts differ. */
import type { V2MigrationItem } from "@maple/domain/http/v2"
import { partLabel } from "@maple/domain/migration/check"
import type { MigrationCheckPart } from "@maple/domain/migration/model"
import { formatNumber, formatValueByUnit } from "@maple/ui/lib/format"
import { cn } from "@maple/ui/lib/utils"
import { Icon } from "@maple/views/kit/Icon"
import { Panel, PanelHeader } from "@maple/views/kit/Panel"
import { HStack, VStack } from "@maple/views/kit/Stack"
import {
	NumericTableCell,
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
	WrappingTableCell,
} from "@maple/views/kit/Table"
import { Typography } from "@maple/views/kit/Typography"
import { Array as Arr, Number as Num } from "effect"
import { FIRST_CELL, LAST_CELL, SHEET_WIDE_CELL } from "./name-cell"
import type { H } from "./view-parts"

/** "5.8% lower": Maple against the old tool. */
export const differenceLabel = (expected: number, actual: number): string => {
	if (expected === actual) return "None"
	if (expected === 0) return "Only in Maple"
	const base = expected < 0 ? -expected : expected
	const percent = Num.multiply(Num.divideUnsafe(Num.subtract(actual, expected), base), 100)
	const size = percent < 0 ? -percent : percent
	const text = size < 0.1 ? "Under 0.1%" : `${Num.round(size, 1)}%`
	return `${text} ${percent < 0 ? "lower" : "higher"}`
}

const partResult = ({ expected, actual, matches }: MigrationCheckPart): string => {
	// Without a number from the old tool, a table only has to run.
	if (matches) return expected === null && actual !== null ? "Runs" : "Match"
	if (actual === null) return "Not in Maple"
	return expected === null ? "Only in Maple" : differenceLabel(expected, actual)
}

const valueLabel = (value: number | null, unit: string | null): string => {
	if (value === null) return "–"
	// 99.75% and 99.93% are far apart for an SLO.
	if (unit === "percent_100") return `${Num.round(value, 2)}%`
	return unit === null ? formatNumber(value) : formatValueByUnit(value, unit)
}

const Value = (h: H, label: string, value: string, tone?: "warning") =>
	VStack(h, { gap: "0.5", className: "min-w-24" }).children(
		Typography(h, { size: "xs", tone: "muted" }).children(label),
		Typography(h, { size: "lg", weight: "semibold", numeric: true, tone }).children(value),
	)

/** The first part that differs, large enough to answer the question at a glance. */
const Headline = (h: H, part: MigrationCheckPart, name: string, tool: string) =>
	VStack(h, { gap: "2" }).children(
		Typography(h, { size: "ui", weight: "medium", className: "break-words" }).children(name),
		HStack(h, { gap: "6", wrap: true, align: "start" }).children(
			Value(h, tool, valueLabel(part.expected, part.unit)),
			Value(h, "Maple", valueLabel(part.actual, part.unit)),
			!part.matches && Value(h, "Difference", partResult(part), "warning"),
		),
		part.note !== null &&
			Typography(h, { size: "xs", tone: "muted", className: "break-words" }).children(part.note),
	)

const PartRow = (h: H, part: MigrationCheckPart, name: string, index: number) =>
	TableRow(h)
		.key(String(index))
		.children(
			WrappingTableCell(h, FIRST_CELL).children(
				HStack(h, { gap: "2", align: "start" }).children(
					Icon(h, part.matches ? "CircleCheckIcon" : "AlertWarningIcon", {
						size: 16,
						className: cn(
							"mt-0.5 shrink-0",
							part.matches ? "text-severity-info" : "text-severity-warn",
						),
					}),
					VStack(h, { gap: "0.5", shrink: true }).children(
						Typography(h, { size: "ui", weight: "medium", className: "break-words" }).children(
							name,
						),
						part.note !== null &&
							Typography(h, { size: "xs", tone: "muted", className: "break-words" }).children(
								part.note,
							),
					),
				),
			),
			NumericTableCell(h, SHEET_WIDE_CELL).children(
				Typography(h, { size: "ui", tone: "muted" }).children(valueLabel(part.expected, part.unit)),
			),
			NumericTableCell(h).children(
				Typography(h, { size: "ui" }).children(valueLabel(part.actual, part.unit)),
			),
			TableCell(h, `text-right ${LAST_CELL}`).children(
				Typography(h, { size: "ui", tone: part.matches ? "muted" : "warning" }).children(
					partResult(part),
				),
			),
		)

const PartsPanel = (h: H, item: V2MigrationItem, parts: ReadonlyArray<MigrationCheckPart>, tool: string) => {
	const isDashboard = item.kind === "dashboard"
	const title = isDashboard ? `All ${parts.length} widgets` : "What was compared"
	return Panel(h).children(
		PanelHeader(h, { title, description: item.check?.summary ?? undefined }),
		Table(h, { ariaLabel: title }).children(
			TableHeader(h).children(
				TableRow(h).children(
					TableHead(h, [isDashboard ? "Widget" : "What"], FIRST_CELL),
					TableHead(h, [tool], `text-right ${SHEET_WIDE_CELL}`),
					TableHead(h, ["Maple"], "text-right"),
					TableHead(h, [], LAST_CELL),
				),
			),
			TableBody(h).children(
				Arr.map(parts, (part, index) => PartRow(h, part, partLabel(item.kind, part.name), index)),
			),
		),
	)
}

/** Nothing for an item nobody compared yet. `period` says which time the numbers are of. */
export const Comparison = (h: H, item: V2MigrationItem, tool: string, period: string) => {
	const { check } = item
	if (check === null) return null
	// What needs a look comes first.
	const parts = [
		...Arr.filter(check.parts, (part) => !part.matches),
		...Arr.filter(check.parts, (part) => part.matches),
	]
	const first = parts[0]
	return VStack(h, { gap: "5" }).children(
		first !== undefined &&
			(!first.matches || parts.length === 1) &&
			Headline(h, first, partLabel(item.kind, first.name), tool),
		check.note !== null &&
			VStack(h, { gap: "1" }).children(
				Typography(h, { size: "ui", weight: "medium" }).children("Why they differ"),
				Typography(h, {
					as: "p",
					size: "ui",
					tone: "muted",
					className: "break-words text-pretty",
				}).children(check.note),
			),
		parts.length > 1 && PartsPanel(h, item, parts, tool),
		Typography(h, { as: "p", size: "xs", tone: "muted" }).children(period),
	)
}
