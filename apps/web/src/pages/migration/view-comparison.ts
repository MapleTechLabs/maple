/** A table of numbers in the old tool and in Maple, one row for each thing compared. */
import type { V2Migration, V2MigrationItem } from "@maple/domain/http/v2"
import { partLabel } from "@maple/domain/migration/check"
import { countLabel, formatNumber, formatValueByUnit } from "@maple/ui/lib/format"
import { Icon } from "@maple/views/kit/Icon"
import { HStack } from "@maple/views/kit/Stack"
import {
	NumericTableCell,
	Table,
	TableBody,
	TableHead,
	TableHeader,
	TableRow,
	WrappingTableCell,
} from "@maple/views/kit/Table"
import { TextLink } from "@maple/views/kit/TextLink"
import { Typography } from "@maple/views/kit/Typography"
import { Array as Arr, Number as Num } from "effect"
import { toolNameOf } from "./format"
import { FIRST_CELL, LAST_CELL, SHEET_WIDE_CELL, WIDE_CELL } from "./name-cell"
import { worstPart } from "./results"
import type { H, Part } from "./view-parts"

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

export const NONE = "–"

const valueLabel = (value: number | null, unit: string | null): string => {
	if (value === null) return NONE
	// 99.75% and 99.93% are far apart for an SLO.
	if (unit === "percent_100") return `${Num.round(value, 2)}%`
	return unit === null ? formatNumber(value) : formatValueByUnit(value, unit)
}

export type Comparison = Readonly<{
	key: string
	mark?: Part | undefined
	name: string
	/** Its page in Maple. */
	href: string | null
	/** Which number it is, or what stands behind it. */
	detail: string | null
	expected: string
	actual: string
	difference: string
	matches: boolean
	/** Both tools have a number. */
	isCompared: boolean
}>

/** An item by the number that is furthest off. */
export const itemComparison = (item: V2MigrationItem): Comparison => {
	const part = worstPart(item)
	const expected = part?.expected ?? null
	const actual = part?.actual ?? null
	const unit = part?.unit ?? null
	const label = (value: number | null) =>
		item.kind === "alert" && value !== null && part?.name === "fired"
			? countLabel(value, "time")
			: valueLabel(value, unit)
	const isCompared = expected !== null && actual !== null
	const matches = item.check_state === "matches"
	return {
		key: item.id,
		name: item.name,
		href: item.maple_url,
		// "12 times" says itself what an alert is compared by.
		detail:
			part === null || (item.kind === "alert" && part.name === "fired")
				? null
				: partLabel(item.kind, part.name),
		expected: label(expected),
		actual: label(actual),
		// A match without numbers has none to give, such as a dashboard with only text.
		difference: isCompared ? differenceLabel(expected, actual) : matches ? NONE : "Not compared",
		matches,
		isCompared,
	}
}

type ComparisonTableOptions = Readonly<{
	label: string
	nameHead: string
	toolHead: string
	/** The heading of a column for `detail`. Without it, and on a phone, that stands under the name. */
	detailHead?: string | undefined
	/** In a side sheet, whose width does not follow the page's. */
	isSheet?: boolean | undefined
}>

const ComparisonRow = (h: H, row: Comparison, { detailHead, isSheet }: ComparisonTableOptions) => {
	const wide = isSheet === true ? SHEET_WIDE_CELL : WIDE_CELL
	const cell = (text: string, tone: "muted" | "foreground" | "warning", className?: string) =>
		NumericTableCell(h, className).children(Typography(h, { size: "ui", tone }).children(text))
	const name =
		row.href === null
			? Typography(h, { size: "ui", weight: "medium", className: "wrap-anywhere" }).children(row.name)
			: TextLink(h, { href: row.href, size: "ui", tone: "foreground" })
					.attrs({ target: "_blank", rel: "noopener noreferrer" })
					.children(row.name, Icon(h, "ExternalLinkIcon", { size: 14 }))
	return TableRow(h)
		.key(row.key)
		.children(
			WrappingTableCell(h, FIRST_CELL).children(
				row.mark === undefined ? name : HStack(h, { gap: "2" }).children(row.mark, name),
				row.detail !== null &&
					Typography(h, {
						size: "xs",
						tone: "muted",
						className: detailHead === undefined ? "block" : "block @2xl/page:hidden",
					}).children(row.detail),
				// Two numbers show their difference themselves, a missing one does not say why.
				!row.isCompared &&
					!row.matches &&
					Typography(h, {
						size: "xs",
						tone: "warning",
						className: isSheet === true ? "block sm:hidden" : "block @2xl/page:hidden",
					}).children(row.difference),
			),
			detailHead !== undefined &&
				WrappingTableCell(h, WIDE_CELL).children(
					Typography(h, { size: "ui", tone: "muted" }).children(row.detail ?? NONE),
				),
			cell(row.expected, "muted"),
			cell(row.actual, "foreground"),
			cell(row.difference, row.matches ? "muted" : "warning", `${wide} ${LAST_CELL}`),
		)
}

export const ComparisonTable = (h: H, rows: ReadonlyArray<Comparison>, options: ComparisonTableOptions) =>
	Table(h, { ariaLabel: options.label }).children(
		TableHeader(h).children(
			TableRow(h).children(
				TableHead(h, [options.nameHead], FIRST_CELL),
				options.detailHead !== undefined && TableHead(h, [options.detailHead], WIDE_CELL),
				TableHead(h, [options.toolHead], "text-right"),
				TableHead(h, ["Maple"], "text-right"),
				TableHead(
					h,
					["Difference"],
					`text-right ${options.isSheet === true ? SHEET_WIDE_CELL : WIDE_CELL} ${LAST_CELL}`,
				),
			),
		),
		TableBody(h).children(Arr.map(rows, (row) => ComparisonRow(h, row, options))),
	)

/** The one tool all of it comes from, else a word for all of them. */
export const toolHeadOf = (migration: V2Migration, tools: ReadonlyArray<string>): string => {
	const [only, ...others] = Arr.dedupe(tools)
	return only !== undefined && others.length === 0 ? toolNameOf(migration, only) : "Old tool"
}
