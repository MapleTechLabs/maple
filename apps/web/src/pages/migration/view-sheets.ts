/** The side sheets of the check: the items behind one difference, and what has no equal in Maple. */
import type { V2Migration } from "@maple/domain/http/v2"
import { Button } from "@maple/views/kit/Button"
import { EmptyMessage } from "@maple/views/kit/Empty"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { ListFooter } from "@maple/views/kit/ListFooter"
import { Panel } from "@maple/views/kit/Panel"
import { SidePanelSheet } from "@maple/views/kit/Sheet"
import { SkeletonList } from "@maple/views/kit/Skeleton"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import { Array as Arr, Option, String as Str } from "effect"
import { latestValueOf } from "../../queries/result"
import type { MigrationQueries, MigrationSheet, PageState } from "./def"
import { isOpen } from "./derive"
import { KIND_NOUN, kindCount, toolNameOf } from "./format"
import { MigrationMessage } from "./messages"
import { promptSentence } from "./prompt"
import { isReading, itemsOf, nextCursorOf, readFailure } from "./reads"
import { itemsWith } from "./view-check"
import { ComparisonTable, itemComparison, toolHeadOf } from "./view-comparison"
import { ChangeButton, CopyPromptButton, type H, KindIcon, RowList } from "./view-parts"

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
				ComparisonTable(h, Arr.map(items, itemComparison), {
					label: count,
					nameHead: Str.capitalize(KIND_NOUN[difference.kind][0]),
					toolHead: toolHeadOf(
						migration,
						Arr.map(items, ({ tool }) => tool),
					),
					isSheet: true,
				}),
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
