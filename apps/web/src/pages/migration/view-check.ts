/** What the check left for a person to decide. */
import type { V2Migration, V2MigrationItem } from "@maple/domain/http/v2"
import { countLabel } from "@maple/ui/lib/format"
import { Button } from "@maple/views/kit/Button"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { SkeletonList } from "@maple/views/kit/Skeleton"
import { Array as Arr, Number as Num } from "effect"
import { failureOf, latestValueOf } from "../../queries/result"
import type { MigrationQueries } from "./def"
import { cannotMoveTotal, isSameDifference } from "./derive"
import { kindCount } from "./format"
import { type Difference, MigrationMessage } from "./messages"
import { type H, KindIcon, LineRow, type Part, RowList } from "./view-parts"

const differenceOf = (item: V2MigrationItem): Difference => ({
	kind: item.kind,
	note: item.check?.note ?? null,
})

/** The items that differ for this reason. */
export const itemsWith = (
	items: ReadonlyArray<V2MigrationItem>,
	difference: Difference,
): ReadonlyArray<V2MigrationItem> =>
	Arr.filter(items, (item) => isSameDifference(differenceOf(item), difference))

/** "3 alerts", or the name of the only one. */
export const itemsLabel = (items: ReadonlyArray<V2MigrationItem>, kind: Difference["kind"]): string => {
	const [only, another] = items
	return only !== undefined && another === undefined ? only.name : kindCount(items.length, kind)
}

const RowButton = (h: H, label: string, name: string, message: MigrationMessage) =>
	Button(h, { variant: "outline", size: "sm" }, [label])
		.attr("aria-label", `${label}: ${name}`)
		.on("click", message)

/** What has no equal in Maple, as one line; none without any. */
export const cannotMoveRows = (h: H, migration: V2Migration): ReadonlyArray<Part> => {
	const total = cannotMoveTotal(migration)
	if (total === 0) return []
	const title = countLabel(total, "item")
	return [
		LineRow(h, {
			mark: KindIcon(h, "other"),
			title,
			detail: total === 1 ? "Has no equal in Maple" : "Have no equal in Maple",
			trailing: RowButton(h, "See list", title, MigrationMessage.OpenedCannotMove()),
		}),
	]
}

/** One line per reason, so one decision never covers unrelated items. */
export const ReviewRows = (h: H, migration: V2Migration, read: MigrationQueries["differing"]) => {
	const differing = Num.sumAll(Arr.map(migration.item_counts, (count) => count.differs))
	const page = latestValueOf(read)
	const items = page?.data ?? null
	const failure = failureOf(read)
	if (differing > 0 && items === null)
		return failure === null
			? SkeletonList(h, { rows: 2, label: "Loading what is left" })
			: ErrorState(h, {
					failure,
					title: "Couldn't load what is left",
					variant: "row",
					onRetry: MigrationMessage.ClickedRetry(),
				})
	const shown = items ?? []
	const later = page == null || page.nextCursor === null ? 0 : Num.subtract(differing, shown.length)
	return RowList(h, [
		...Arr.map(Arr.dedupeWith(Arr.map(shown, differenceOf), isSameDifference), (difference) => {
			const title = itemsLabel(itemsWith(shown, difference), difference.kind)
			return LineRow(h, {
				mark: KindIcon(h, difference.kind),
				title,
				detail:
					difference.note ??
					(difference.kind === "alert" ? "Would fire at other times" : "Show other numbers"),
				trailing: RowButton(h, "Review", title, MigrationMessage.OpenedDifference({ difference })),
			})
		}),
		...(later > 0
			? [
					LineRow(h, {
						mark: KindIcon(h, "other"),
						title: `${later.toLocaleString("en-US")} more`,
						detail: "Listed once these are decided",
					}),
				]
			: []),
		...cannotMoveRows(h, migration),
	])
}
