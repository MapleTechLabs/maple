// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { Html } from "effect/ui/html"
import { formatNumber } from "@maple/ui/lib/format"
import { cn } from "@maple/ui/lib/utils"
import { Array as Arr, String as Str } from "effect"
import {
	RETENTION_EMPTY_COLOR,
	RETENTION_LEVEL_COLOR,
	type RetentionCell,
	type RetentionLevel,
	type RetentionRow,
	retentionInk,
	retentionLevel,
	retentionMaxRate,
	retentionPercent,
} from "../ui/retention-grid.helpers"
import { typographyClass } from "../ui/typography.helpers"
import { HStack, VStack } from "./Stack"
import { styleText } from "./style-text"
import { tooltipTrigger } from "./TooltipTrigger"
import { Typography } from "./Typography"

// `RetentionGrid` (Effect UI): cohorts down, periods across, each cell the share of the cohort
// that came back, shaded on the amber heatmap ramp against the grid's best cell.

export type { RetentionCell, RetentionRow } from "../ui/retention-grid.helpers"

export type RetentionGridOptions = Readonly<{
	ariaLabel: string
	/** The first column's heading: what a cohort is (`First seen`). */
	cohortHeading: string
	/** The size column's heading and the tooltip's noun (`Users`). */
	sizeHeading: string
	/** One per period, in order (`Week 1`, `Week 2`). */
	periodHeadings: ReadonlyArray<string>
	rows: ReadonlyArray<RetentionRow>
	className?: string | undefined
}>

const HEAD = typographyClass({ size: "2xs", tone: "muted", weight: "medium" })
const CELL_BOX = "flex h-7 min-w-11 items-center justify-center rounded-cell px-1"
/** A period still running: the number can rise, so its edge is dashed. */
const PARTIAL = "outline-dashed outline-1 -outline-offset-1 outline-foreground/40"

/** What the percentage is of, and whether it can still rise: `45 of 109 users, period still running`. */
const cellDetail = (row: RetentionRow, cell: RetentionCell, noun: string): string =>
	`${formatNumber(cell.count)} of ${formatNumber(cell.of ?? row.size)} ${noun}${cell.isPartial === true ? ", period still running" : ""}`

const cellTooltip = (
	row: RetentionRow,
	cell: RetentionCell,
	heading: string,
	noun: string,
): Readonly<Record<string, string | undefined>> =>
	tooltipTrigger(cellDetail(row, cell, noun), { title: `${row.label} · ${heading}`, isGrouped: true })

const Swatch = <M>(h: Html.H<M>, color: string, className?: string) =>
	h.div.attrs({
		class: cn("size-3 rounded-cell", className),
		style: styleText({ "background-color": color }),
	})

/** The grid, scrolling sideways once its periods outgrow the panel, over a Less/More key. */
export const RetentionGrid = <M>(h: Html.H<M>, options: RetentionGridOptions) => {
	const max = retentionMaxRate(options.rows)
	const noun = Str.toLowerCase(options.sizeHeading)
	const hasPartial = Arr.some(options.rows, (row) =>
		Arr.some(row.cells, (cell) => cell?.isPartial === true),
	)
	const cell = (row: RetentionRow, entry: RetentionCell | null, index: number) => {
		const heading = options.periodHeadings[index] ?? ""
		if (entry === null) return h.td.key(`${row.key}-${index}`).class("p-px")
		const level: RetentionLevel = retentionLevel(entry.rate, max)
		const attributes = {
			...cellTooltip(row, entry, heading, noun),
			class: cn(
				CELL_BOX,
				typographyClass({
					size: "2xs",
					numeric: true,
					weight: row.isSummary === true ? "medium" : "normal",
				}),
				entry.isPartial === true && PARTIAL,
				entry.href !== undefined &&
					"hover:outline hover:outline-2 hover:outline-foreground/50 active:outline active:outline-2 active:outline-foreground/50 focus-visible:outline focus-visible:outline-2 focus-visible:outline-ring",
			),
			style: styleText({
				"background-color": entry.count <= 0 ? RETENTION_EMPTY_COLOR : RETENTION_LEVEL_COLOR[level],
				color: entry.count <= 0 ? "var(--muted-foreground)" : retentionInk(level),
			}),
		}
		// The hover card's line as text too: the dashed edge and the card say nothing to a screen
		// reader, which would otherwise hear a percentage that can still rise as a final one.
		const spoken = h.span.class("sr-only").children(`, ${cellDetail(row, entry, noun)}`)
		return h.td
			.key(`${row.key}-${index}`)
			.class("p-px")
			.children(
				entry.href === undefined
					? h.div.attrs(attributes).children(retentionPercent(entry.rate), spoken)
					: h.a
							.attrs({ ...attributes, href: entry.href })
							.children(retentionPercent(entry.rate), spoken),
			)
	}
	return VStack(h, { gap: "3", className: cn("min-w-0", options.className) }).children(
		h.div.class("-m-1 overflow-x-auto p-1").children(
			h.table
				.attrs({ class: "w-full border-separate border-spacing-0", "aria-label": options.ariaLabel })
				.children(
					h.thead.children(
						h.tr.children(
							h.th
								.attrs({
									scope: "col",
									class: cn(HEAD, "pr-4 pb-2 text-left whitespace-nowrap"),
								})
								.children(options.cohortHeading),
							h.th
								.attrs({
									scope: "col",
									class: cn(HEAD, "pr-4 pb-2 text-right whitespace-nowrap"),
								})
								.children(options.sizeHeading),
							Arr.map(options.periodHeadings, (heading) =>
								h.th
									.key(heading)
									.attrs({
										scope: "col",
										class: cn(HEAD, "px-1 pb-2 text-center whitespace-nowrap"),
									})
									.children(heading),
							),
						),
					),
					h.tbody.children(
						Arr.map(options.rows, (row) =>
							h.tr
								.key(row.key)
								.class(row.isSummary === true ? "[&>*]:pb-2" : "")
								.children(
									h.th
										.attrs({
											scope: "row",
											class: cn(
												typographyClass({
													size: "xs",
													weight: row.isSummary === true ? "medium" : "normal",
													tone: row.isSummary === true ? "foreground" : "soft",
												}),
												"pr-4 text-left whitespace-nowrap",
											),
										})
										.children(row.label),
									h.td
										.class(
											cn(
												typographyClass({
													size: "xs",
													numeric: true,
													tone: "muted",
													align: "right",
												}),
												"pr-4 whitespace-nowrap",
											),
										)
										.children(formatNumber(row.size)),
									Arr.map(row.cells, (entry, index) => cell(row, entry, index)),
								),
						),
					),
				),
		),
		HStack(h, { gap: "4", justify: "end", wrap: true })
			.attr("aria-hidden", "true")
			.children(
				hasPartial &&
					HStack(h, { gap: "1.5" }).children(
						Swatch(h, RETENTION_EMPTY_COLOR, PARTIAL),
						Typography(h, { size: "xs", tone: "muted" }).children("Still running"),
					),
				HStack(h, { gap: "1" }).children(
					Typography(h, { size: "xs", tone: "muted", className: "mr-1" }).children("Less"),
					Arr.map([0, 1, 2, 3, 4] as const, (level) =>
						Swatch(h, RETENTION_LEVEL_COLOR[level]).key(`legend-${level}`),
					),
					Typography(h, { size: "xs", tone: "muted", className: "ml-1" }).children("More"),
				),
			),
	)
}
