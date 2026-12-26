/** The check: how far the comparison is, and what it left for a person to decide. */
import type { V2Migration, V2MigrationItem } from "@maple/domain/http/v2"
import type { MigrationItemKind } from "@maple/domain/migration/model"
import { countLabel } from "@maple/ui/lib/format"
import { Button } from "@maple/views/kit/Button"
import { Badge } from "@maple/views/kit/Display"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { SkeletonList } from "@maple/views/kit/Skeleton"
import { Array as Arr, Number as Num } from "effect"
import { failureOf, latestValueOf } from "../../queries/result"
import type { MigrationQueries } from "./def"
import { cannotMoveTotal, countOf, isSameDifference, setupKinds } from "./derive"
import { KIND_LABEL, kindCount } from "./format"
import { type Difference, MigrationMessage } from "./messages"
import { type H, KindIcon, LineRow, type Part, RowList } from "./view-parts"

/** How many of each kind are compared. */
export const CompareProgress = (h: H, migration: V2Migration) => {
	const kinds = Arr.filter(setupKinds(migration), (kind) => countOf(migration, kind, "created") > 0)
	if (kinds.length === 0) return null
	const comparedOf = (kind: MigrationItemKind) =>
		Num.sumAll([
			countOf(migration, kind, "matches"),
			countOf(migration, kind, "differs"),
			countOf(migration, kind, "accepted"),
		])
	return RowList(
		h,
		Arr.map(kinds, (kind) => {
			const created = countOf(migration, kind, "created")
			const compared = comparedOf(kind)
			return LineRow(h, {
				mark: KindIcon(h, kind),
				title: KIND_LABEL[kind],
				detail: `${compared.toLocaleString("en-US")} of ${created.toLocaleString("en-US")} compared`,
				trailing:
					compared === created
						? Badge(h, { variant: "ok" }).children("Done")
						: compared === 0
							? Badge(h, { variant: "muted" }).children("Up next")
							: Badge(h, { variant: "done" }).children("Comparing"),
			})
		}),
	)
}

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

const RowButton = (h: H, label: string, name: string, message: MigrationMessage) =>
	Button(h, { variant: "outline", size: "sm" }, [label])
		.attr("aria-label", `${label}: ${name}`)
		.on("click", message)

/** What has no equal in Maple, as one line; none without any. */
const cannotMoveRows = (h: H, migration: V2Migration): ReadonlyArray<Part> => {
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

/** What the comparison came to, for each kind. */
export const CheckResult = (h: H, migration: V2Migration) => {
	const kinds = Arr.filter(setupKinds(migration), (kind) => countOf(migration, kind, "created") > 0)
	return RowList(h, [
		...Arr.map(kinds, (kind) => {
			const matches = countOf(migration, kind, "matches")
			const accepted = countOf(migration, kind, "accepted")
			const differs = countOf(migration, kind, "differs")
			const compared = Num.sumAll([matches, accepted, differs])
			const parts = [
				[matches, "the same"],
				[accepted, "different, accepted"],
				[differs, "different"],
				[Num.subtract(countOf(migration, kind, "created"), compared), "not compared"],
			] as const
			return LineRow(h, {
				mark: KindIcon(h, kind),
				title: KIND_LABEL[kind],
				detail: Arr.join(
					Arr.flatMap(parts, ([count, words]) =>
						count > 0 ? [`${count.toLocaleString("en-US")} ${words}`] : [],
					),
					"; ",
				),
			})
		}),
		...cannotMoveRows(h, migration),
	])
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
			const title = kindCount(itemsWith(shown, difference).length, difference.kind)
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
