/** The first cell of the migration tables, and the classes that line their columns up. */
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { WrappingTableCell } from "@maple/views/kit/Table"
import { TextLinkButton } from "@maple/views/kit/TextLink"
import { Typography } from "@maple/views/kit/Typography"

/** The first and last cell line up with the panel's own padding. */
export const FIRST_CELL = "ps-4"
export const LAST_CELL = "pe-4"
/** A column a phone has no room for; what it says stands under the row's name there. */
export const WIDE_CELL = "hidden @2xl/page:table-cell"

/** A sheet is as wide as the screen allows; on a phone the difference says enough. */
export const SHEET_WIDE_CELL = "max-sm:hidden"

/** Where the focus goes when an item opens in place of the list, and when it closes. */
export const BACK_TO_LIST_ID = "migration-back-to-list"
export const itemRowId = (itemId: string): string => `migration-item-${itemId}`

type NameCellOptions<M> = Readonly<{
	mark?: View.Content<M> | undefined
	name: string
	/** Under the name on every width. */
	detail?: string | null | undefined
	/** Under the name where the other columns are hidden. A long path breaks, so the status stays in sight. */
	phoneDetail?: string | null | undefined
	/** Opens what the row sums up. */
	onOpen?: M | undefined
}>

/** A table row's first cell: its mark, its name and what a phone would otherwise miss. */
export const NameCell = <M>(h: Html.H<M>, options: NameCellOptions<M>) => {
	const { onOpen, detail, phoneDetail } = options
	return WrappingTableCell(h, FIRST_CELL).children(
		HStack(h, { gap: "2" }).children(
			options.mark !== undefined && options.mark,
			VStack(h, { gap: "0.5", shrink: true, className: "min-w-26 wrap-anywhere" }).children(
				onOpen === undefined
					? Typography(h, { size: "ui", weight: "medium" }).children(options.name)
					: TextLinkButton(h, {
							tone: "inherit",
							size: "ui",
							weight: "medium",
							className: "text-left",
						})
							.on("click", onOpen)
							.children(options.name),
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
