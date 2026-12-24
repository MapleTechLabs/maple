/** Whether Maple shows what the old tools show, and what is left for a person to decide. */
import type { V2Migration } from "@maple/domain/http/v2"
import type { MigrationItemKind } from "@maple/domain/migration/model"
import { countLabel } from "@maple/ui/lib/format"
import { Button } from "@maple/views/kit/Button"
import { Badge } from "@maple/views/kit/Display"
import { SegmentedBar } from "@maple/views/kit/Meter"
import { Panel, PanelHeader } from "@maple/views/kit/Panel"
import {
	NumericTableCell,
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
} from "@maple/views/kit/Table"
import { Typography } from "@maple/views/kit/Typography"
import { Array as Arr, Number as Num, Predicate } from "effect"
import { itemTotals, notMoved, plannedServices, presentKinds, setupKinds } from "./derive"
import { activeToolNames, kindCount, listOf } from "./format"
import { FIRST_CELL, LAST_CELL, NameCell, WIDE_CELL } from "./name-cell"
import { ExplainedRow, type H, KIND_ICON, KindIcon, openItems, RowList } from "./view-parts"

const Figure = (h: H, value: number, tone: "foreground" | "primary", className?: string) =>
	NumericTableCell(h, className).children(
		Typography(h, { size: "ui", tone: value === 0 ? "subtle" : tone }).children(
			value.toLocaleString("en-US"),
		),
	)

const ResultRow = (h: H, migration: V2Migration, kind: MigrationItemKind) => {
	const totals = itemTotals(migration, kind)
	const open = Num.sumAll([totals.created, -totals.settled, -totals.differs])
	const missing = notMoved(totals)
	return TableRow(h)
		.key(kind)
		.children(
			NameCell(h, {
				mark: KindIcon(h, kind),
				name: kindCount(totals.found, kind),
				detail:
					Arr.join(
						Arr.filter(
							[
								totals.accepted > 0 && `${totals.accepted.toLocaleString("en-US")} accepted`,
								missing > 0 && `${missing.toLocaleString("en-US")} not created`,
							],
							Predicate.isString,
						),
						", ",
					) || null,
				onOpen: openItems({ kind }),
			}),
			TableCell(h, `w-1/2 ${WIDE_CELL}`).children(
				SegmentedBar(h, {
					className: "min-w-40",
					label: `${totals.matches} match, ${totals.accepted} accepted, ${totals.differs} differ, ${open} not compared yet`,
					total: totals.found,
					segments: [
						{ key: "match", value: totals.settled, className: "bg-severity-info" },
						{ key: "differ", value: totals.differs, className: "bg-primary" },
						{ key: "open", value: open, className: "bg-severity-debug-a3" },
					],
				}),
			),
			Figure(h, totals.matches, "foreground"),
			Figure(h, totals.differs, "primary"),
			Figure(h, totals.cannot_move, "foreground", LAST_CELL),
		)
}

export const ResultPanel = (h: H, migration: V2Migration) => {
	const kinds = setupKinds(migration)
	if (kinds.length === 0) return null
	return Panel(h).children(
		PanelHeader(h, {
			title: "Result",
			description: "Each one is compared with its original over the same time",
		}),
		Table(h, { ariaLabel: "Result" }).children(
			TableHeader(h).children(
				TableRow(h).children(
					TableHead(h, ["What"], FIRST_CELL),
					TableHead(h, [], WIDE_CELL),
					TableHead(h, ["Match"], "text-right"),
					TableHead(h, ["Differ"], "text-right"),
					TableHead(h, ["Can't move"], `text-right ${LAST_CELL}`),
				),
			),
			TableBody(h).children(Arr.map(kinds, (kind) => ResultRow(h, migration, kind))),
		),
	)
}

const DIFFERS_DETAIL = "Compare each one, then accept it or let your agent repair it."

/** What the agent could not repair, one row per kind. Nothing to show while everything matches. */
export const LeftPanel = (h: H, migration: V2Migration) => {
	const rows = Arr.filter(presentKinds(migration), (kind) => itemTotals(migration, kind).differs > 0)
	if (rows.length === 0) return null
	return Panel(h).children(
		PanelHeader(h, { title: "Left for you", description: "None of it blocks using Maple" }),
		RowList(
			h,
			Arr.map(rows, (kind) => {
				const { differs } = itemTotals(migration, kind)
				return ExplainedRow(h, {
					icon: KIND_ICON[kind],
					title: `${kindCount(differs, kind)} ${differs === 1 ? "differs" : "differ"}`,
					detail: DIFFERS_DETAIL,
					trailing: Button(h, { variant: "outline", size: "sm" }, ["Compare"])
						.attr("aria-label", `Compare ${kindCount(differs, kind)}`)
						.on("click", openItems({ kind, checkState: "differs" })),
				})
			}),
		),
	)
}

/** What to know before the old tools leave the code. */
export const BeforeRemovalPanel = (h: H, migration: V2Migration) => {
	const alerts = itemTotals(migration, "alert")
	const missing = Num.subtract(alerts.found, alerts.settled)
	const services = plannedServices(migration).length
	return Panel(h).children(
		PanelHeader(h, { title: "Before you merge" }),
		RowList(h, [
			ExplainedRow(h, {
				icon: "CircleCheckIcon",
				iconClass: "text-severity-info",
				title: "A full day of data is compared",
				detail: `${countLabel(services, "service")} ${services === 1 ? "sends" : "send"} to Maple.`,
				trailing: Badge(h, { variant: "ok" }).children("Done"),
			}),
			...(alerts.found === 0
				? []
				: [
						ExplainedRow(h, {
							icon: "AlertWarningIcon",
							iconClass: "text-severity-warn",
							title: "Mute the old alerts",
							detail: `They can notify you when data stops arriving in ${listOf(activeToolNames(migration))}.`,
						}),
					]),
			...(missing <= 0
				? []
				: [
						ExplainedRow(h, {
							icon: "AlertWarningIcon",
							iconClass: "text-severity-warn",
							title: `${countLabel(missing, "alert")} ${missing === 1 ? "is not in Maple or does" : "are not in Maple or do"} not match`,
							detail: "After the merge the old ones no longer see new data.",
							trailing: Button(h, { variant: "outline", size: "sm" }, ["See the alerts"]).on(
								"click",
								openItems({ kind: "alert" }),
							),
						}),
					]),
		]),
	)
}

export const cannotMoveKinds = (migration: V2Migration) =>
	Arr.filter(
		Arr.map(presentKinds(migration), (kind) => ({
			kind,
			count: itemTotals(migration, kind).cannot_move,
		})),
		({ count }) => count > 0,
	)
