/** The side sheets of the check: the items behind one difference, and what has no equal in Maple. */
import type { V2Migration, V2MigrationItem } from "@maple/domain/http/v2"
import type { MigrationCheckPart } from "@maple/domain/migration/model"
import { countLabel, formatNumber, formatValueByUnit } from "@maple/ui/lib/format"
import { Button } from "@maple/views/kit/Button"
import { EmptyMessage } from "@maple/views/kit/Empty"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { Icon } from "@maple/views/kit/Icon"
import { ListFooter } from "@maple/views/kit/ListFooter"
import { Panel } from "@maple/views/kit/Panel"
import { SidePanelSheet } from "@maple/views/kit/Sheet"
import { SkeletonList } from "@maple/views/kit/Skeleton"
import { HStack, VStack } from "@maple/views/kit/Stack"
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
import { Array as Arr, Number as Num, Option, String as Str } from "effect"
import { latestValueOf } from "../../queries/result"
import type { MigrationQueries, MigrationSheet, PageState } from "./def"
import { isOpen } from "./derive"
import { KIND_NOUN, kindCount, toolNameOf } from "./format"
import { MigrationMessage } from "./messages"
import { FIRST_CELL, LAST_CELL, SHEET_WIDE_CELL } from "./name-cell"
import { promptSentence } from "./prompt"
import { isReading, itemsOf, nextCursorOf, readFailure } from "./reads"
import { itemsWith } from "./view-check"
import { ChangeButton, CopyPromptButton, type H, KindIcon, RowList } from "./view-parts"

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

const valueLabel = (value: number | null, unit: string | null): string => {
	if (value === null) return "–"
	// 99.75% and 99.93% are far apart for an SLO.
	if (unit === "percent_100") return `${Num.round(value, 2)}%`
	return unit === null ? formatNumber(value) : formatValueByUnit(value, unit)
}

const distanceOf = ({ expected, actual }: MigrationCheckPart): number => {
	if (expected === null || actual === null) return 0
	if (expected === 0) return Number.POSITIVE_INFINITY
	const share = Num.divideUnsafe(Num.subtract(actual, expected), expected)
	return share < 0 ? -share : share
}

/** The number that is furthest off: it stands for the whole item. */
export const worstPart = (item: V2MigrationItem): MigrationCheckPart | null =>
	Arr.reduce(
		Arr.filter(item.check?.parts ?? [], (part) => !part.matches),
		null as MigrationCheckPart | null,
		(worst, part) => (worst === null || distanceOf(part) > distanceOf(worst) ? part : worst),
	)

const partLabel = (item: V2MigrationItem, value: number | null, unit: string | null): string =>
	item.kind === "alert" && value !== null && worstPart(item)?.name === "fired"
		? countLabel(value, "time")
		: valueLabel(value, unit)

const NOT_COMPARED = "Not compared"

const DifferenceRow = (h: H, item: V2MigrationItem) => {
	const part = worstPart(item)
	const expected = part?.expected ?? null
	const actual = part?.actual ?? null
	const isCompared = expected !== null && actual !== null
	const cell = (text: string, tone: "muted" | "foreground" | "warning", className?: string) =>
		NumericTableCell(h, className).children(Typography(h, { size: "ui", tone }).children(text))
	return TableRow(h)
		.key(item.id)
		.children(
			WrappingTableCell(h, FIRST_CELL).children(
				item.maple_url === null
					? Typography(h, { size: "ui", weight: "medium" }).children(item.name)
					: TextLink(h, { href: item.maple_url, size: "ui", tone: "foreground" })
							.attrs({ target: "_blank", rel: "noopener noreferrer" })
							.children(item.name, Icon(h, "ExternalLinkIcon", { size: 14 })),
				item.kind !== "alert" &&
					part !== null &&
					Typography(h, { size: "xs", tone: "muted" }).children(part.name),
				// Two numbers show their difference themselves, a missing one does not say why.
				!isCompared &&
					Typography(h, { size: "xs", tone: "warning", className: "sm:hidden" }).children(
						NOT_COMPARED,
					),
			),
			cell(partLabel(item, expected, part?.unit ?? null), "muted"),
			cell(partLabel(item, actual, part?.unit ?? null), "foreground"),
			cell(
				isCompared ? differenceLabel(expected, actual) : NOT_COMPARED,
				"warning",
				`${SHEET_WIDE_CELL} ${LAST_CELL}`,
			),
		)
}

const DifferenceSheet = (
	h: H,
	state: PageState,
	migration: V2Migration,
	{ difference }: Extract<MigrationSheet, { readonly _tag: "Difference" }>,
	read: MigrationQueries["differing"],
) => {
	const items = itemsWith(latestValueOf(read)?.data ?? [], difference)
	if (items.length === 0) return null
	const isAlert = difference.kind === "alert"
	const seen = Arr.map(items, (item) => ({ id: item.id, checked_at: item.check?.checked_at ?? "" }))
	const tools = Arr.dedupe(Arr.map(items, ({ tool }) => tool))
	const [only] = tools
	const count = kindCount(items.length, difference.kind)
	return SidePanelSheet(h, {
		id: "migration-sheet",
		open: true,
		onClose: MigrationMessage.ClosedSheet(),
		size: "form",
		title: isAlert
			? `${count} would fire at other times`
			: `${count} ${items.length === 1 ? "shows" : "show"} other numbers`,
		description: difference.note ?? "Your agent gave no reason.",
		body: [
			Panel(h).children(
				Table(h, { ariaLabel: count }).children(
					TableHeader(h).children(
						TableRow(h).children(
							TableHead(h, [Str.capitalize(KIND_NOUN[difference.kind][0])], FIRST_CELL),
							TableHead(
								h,
								[
									tools.length === 1 && only !== undefined
										? toolNameOf(migration, only)
										: "Old tool",
								],
								"text-right",
							),
							TableHead(h, ["Maple"], "text-right"),
							TableHead(h, ["Difference"], `text-right ${SHEET_WIDE_CELL} ${LAST_CELL}`),
						),
					),
					TableBody(h).children(Arr.map(items, (item) => DifferenceRow(h, item))),
				),
			),
		],
		footer: () => [
			CopyPromptButton(h, state, {
				source: "review",
				label: "Ask agent to change it",
				onCopy: MigrationMessage.ClickedCopy({
					source: "review",
					sentence: promptSentence({
						_tag: "FixDifferences",
						kinds: KIND_NOUN[difference.kind][1],
					}),
				}),
				variant: "ghost",
			}),
			isAlert &&
				ChangeButton(h, state, {
					label: "Turn on anyway",
					kind: "enable_alerts",
					message: MigrationMessage.ClickedTurnOnDiffering({ items: seen }),
					permission: "alerts:manage",
					variant: "outline",
				}),
			ChangeButton(h, state, {
				label: isAlert ? "Keep off" : items.length === 1 ? "Accept" : `Accept all ${items.length}`,
				kind: "accept",
				message: MigrationMessage.ClickedChange({ kind: "accept", change: { accept_items: seen } }),
			}),
		],
	})
}

const CannotMoveSheet = (h: H, migration: V2Migration, reads: MigrationQueries["cannotMove"]) => {
	const items = itemsOf(reads)
	const failure = readFailure(reads)
	const cursor = nextCursorOf(reads)
	const failed =
		failure !== null &&
		ErrorState(h, {
			failure,
			title: "Couldn't load the list",
			variant: "row",
			onRetry: MigrationMessage.ClickedRetry(),
		})
	return SidePanelSheet(h, {
		id: "migration-sheet",
		open: true,
		onClose: MigrationMessage.ClosedSheet(),
		size: "form",
		title: "No equal in Maple",
		description: "They keep working in your old tools until you remove them.",
		body: [
			VStack(h, { gap: "3" }).children(
				items.length === 0
					? failure !== null
						? failed
						: isReading(reads)
							? SkeletonList(h, { rows: 6, label: "Loading the list" })
							: EmptyMessage(h, { bordered: true }).children("Nothing in this list")
					: Panel(h).children(
							RowList(
								h,
								Arr.map(items, (item) =>
									HStack(h, {
										as: "li",
										gap: "3",
										align: "start",
										className: "px-4 py-2.5",
									})
										.key(item.id)
										.children(
											KindIcon(h, item.kind),
											VStack(h, { gap: "0.5", shrink: true }).children(
												Typography(h, {
													size: "ui",
													weight: "medium",
													className: "wrap-anywhere",
												}).children(item.name),
												Typography(h, {
													size: "xs",
													tone: "muted",
													className: "wrap-anywhere",
												}).children(
													Arr.join(
														Arr.getSomes([
															Option.some(toolNameOf(migration, item.tool)),
															Option.fromNullOr(item.reason),
														]),
														". ",
													),
												),
											),
										),
								),
							),
							failed,
						),
				cursor !== null &&
					ListFooter(h, {
						shown: items.length,
						noun: "items",
						singular: "item",
						hasMore: true,
						isLoading: isReading(reads),
						onLoadMore: MigrationMessage.ClickedMoreItems({ cursor }),
					}),
			),
		],
		footer: (dialog) => [dialog.close(Button(h, { variant: "outline" }, ["Close"]))],
	})
}

export const OpenSheet = (h: H, state: PageState, migration: V2Migration, queries: MigrationQueries) => {
	const { sheet } = state.model
	// The page can move on to another migration meanwhile: this is not the one asked for.
	if (sheet === null || sheet.migrationId !== migration.id) return null
	if (sheet._tag === "CannotMove") return CannotMoveSheet(h, migration, queries.cannotMove)
	return isOpen(migration) ? DifferenceSheet(h, state, migration, sheet, queries.differing) : null
}
