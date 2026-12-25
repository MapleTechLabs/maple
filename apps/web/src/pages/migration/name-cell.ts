/** The first cell of the migration tables, and the classes that line their columns up. */
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { WrappingTableCell } from "@maple/views/kit/Table"
import { Typography } from "@maple/views/kit/Typography"

/** The first and last cell line up with the panel's own padding. */
export const FIRST_CELL = "ps-4"
export const LAST_CELL = "pe-4"
/** A column a phone has no room for; what it says stands under the row's name there. */
export const WIDE_CELL = "hidden @2xl/page:table-cell"

/** On a phone a sheet has room for the two numbers, and they show their difference themselves. */
export const SHEET_WIDE_CELL = "max-sm:hidden"

type NameCellOptions<M> = Readonly<{
	mark?: View.Content<M> | undefined
	name: string
	/** Under the name on every width. */
	detail?: string | null | undefined
	/** Under the name where the other columns are hidden. A long path breaks, so the status stays in sight. */
	phoneDetail?: string | null | undefined
}>

/** A table row's first cell: its mark, its name and what a phone would otherwise miss. */
export const NameCell = <M>(h: Html.H<M>, options: NameCellOptions<M>) => {
	const { detail, phoneDetail } = options
	return WrappingTableCell(h, FIRST_CELL).children(
		HStack(h, { gap: "2" }).children(
			options.mark !== undefined && options.mark,
			VStack(h, { gap: "0.5", shrink: true, className: "min-w-26 wrap-anywhere" }).children(
				Typography(h, { size: "ui", weight: "medium" }).children(options.name),
				detail !== undefined &&
					detail !== null &&
					Typography(h, { size: "xs", tone: "muted" }).children(detail),
				phoneDetail !== undefined &&
					phoneDetail !== null &&
					Typography(h, {
						size: "xs",
						tone: "muted",
						className: "@2xl/page:hidden",
					}).children(phoneDetail),
			),
		),
	)
}
