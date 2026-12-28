/** The history: how far back it goes and what that costs, then how far the import is. */
import type { V2Migration, V2MigrationHistory } from "@maple/domain/http/v2"
import { MIGRATION_HISTORY_DAY_OPTIONS } from "@maple/domain/migration/model"
import * as Policy from "@maple/domain/policy"
import { countLabel } from "@maple/ui/lib/format"
import { Button } from "@maple/views/kit/Button"
import { Badge } from "@maple/views/kit/Display"
import { Icon } from "@maple/views/kit/Icon"
import { Menu } from "@maple/views/kit/Menu"
import { MenuView } from "@maple/views/kit/MenuView"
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
import { Array as Arr, Number as Num, Option, String as Str } from "effect"
import type { PageState } from "./def"
import {
	billedHistory,
	importedShare,
	isImportOver,
	isLeftOut,
	isShared,
	issueRows,
	knownPart,
	countOf,
	plannedHistory,
	selectedHistory,
} from "./derive"
import {
	amountLabel,
	historyOptions,
	keptNote,
	periodAmount,
	periodLabel,
	shownPeriod,
	SIGNAL_LABEL,
	toolNameOf,
	usageLabel,
} from "./format"
import { MigrationMessage } from "./messages"
import { FIRST_CELL, LAST_CELL, NameCell, WIDE_CELL } from "./name-cell"
import { ToolMark } from "./ToolMark"
import { type H, LineRow, type Part, RowList } from "./view-parts"

/** The period to import, as a menu while it can change. It is one choice for every tool with the signal. */
const HistoryPeriod = (h: H, state: PageState, migration: V2Migration, row: V2MigrationHistory): Part => {
	const shown = shownPeriod(row)
	const label = periodLabel(shown)
	const canChange =
		(migration.import_approved_at === null || migration.needs_card) &&
		migration.stopped_at === null &&
		row.unavailable === null &&
		!isLeftOut(migration, row) &&
		Policy.can(state.grants, "integrations:manage")
	if (!canChange)
		return Typography(h, { size: "ui", tone: "muted" }).children(
			row.unavailable === null ? label : "None",
		)
	const id = `history-${row.tool}-${row.signal}`
	const isWaiting = state.model.pending !== null
	const note = keptNote(row)
	const held =
		row.available_days === null
			? "History to import"
			: `${toolNameOf(migration, row.tool)} has ${countLabel(row.available_days, "day")}`
	return Menu(h, {
		key: id,
		props: { id, align: "start" },
		onEmit: (event) => {
			if (event._tag === "SelectedItem") return MigrationMessage.OpenedRetention()
			if (event._tag !== "SelectedRadio") return undefined
			const days = Arr.findFirst(
				MIGRATION_HISTORY_DAY_OPTIONS,
				(option) => String(option) === event.value,
			)
			return Option.getOrUndefined(
				Option.map(days, (picked) =>
					MigrationMessage.ClickedChange({
						kind: "history",
						change: { history_selection: { [row.signal]: picked } },
					}),
				),
			)
		},
		view: (menu) =>
			MenuView(h, menu, {
				// A table cell keeps its text on one line, and the menu inherits that.
				className: "min-w-64 whitespace-normal",
				entries: [
					{
						_tag: "RadioGroup",
						label: isShared(migration, row) ? `${held}. Applies to all tools` : held,
						isItemLabelWrapped: true,
						items: Arr.map(historyOptions(migration, row), (option) => ({
							value: String(option.days),
							label: option.label,
							isChecked: option.days === shown,
							hint: option.hint,
						})),
					},
					...(note === null
						? []
						: [
								{ _tag: "Separator" } as const,
								{ _tag: "Label", label: note, className: "font-normal" } as const,
							]),
					...(note === null || row.signal === "events" || !state.hasRetention
						? []
						: [
								{
									_tag: "Item",
									value: "retention",
									label: `Change how long Maple keeps ${Str.toLowerCase(SIGNAL_LABEL[row.signal])}`,
								} as const,
							]),
				],
				toView: ({ trigger, withTrigger }) =>
					h.div.class("contents").children(
						withTrigger(
							trigger(
								Button(
									h,
									{
										variant: "outline",
										size: "sm",
										weight: "normal",
										isDisabled: isWaiting,
									},
									[label, Icon(h, "ChevronDownIcon")],
								),
							).attr("aria-label", `History of ${SIGNAL_LABEL[row.signal]}: ${label}`),
						),
					),
			}),
	})
}

const ChoiceRow = (
	h: H,
	row: Readonly<{ key: string; name: Part; period: Part; size: string; cost: string }>,
) =>
	TableRow(h)
		.key(row.key)
		.children(
			row.name,
			TableCell(h).children(row.period),
			NumericTableCell(h, WIDE_CELL).children(
				Typography(h, { size: "ui", tone: "muted" }).children(row.size),
			),
			NumericTableCell(h, LAST_CELL).children(Typography(h, { size: "ui" }).children(row.cost)),
		)

/** What to import, with its price. The one table where the person chooses. */
export const HistoryChoice = (h: H, state: PageState, migration: V2Migration) => {
	const issues = issueRows(migration)
	return Table(h, { ariaLabel: "History to import" }).children(
		TableHeader(h).children(
			TableRow(h).children(
				TableHead(h, ["Data"], FIRST_CELL),
				TableHead(h, ["How far back"]),
				TableHead(h, ["Size"], `text-right ${WIDE_CELL}`),
				TableHead(h, ["Cost"], `text-right ${LAST_CELL}`),
			),
		),
		TableBody(h).children(
			...Arr.map(issues, ({ tool, name, records }) =>
				ChoiceRow(h, {
					key: `${tool}-issues`,
					name: NameCell(h, {
						mark: ToolMark(h, tool, name),
						name: SIGNAL_LABEL.issues,
						detail: issues.length > 1 ? name : null,
						phoneDetail: records?.toLocaleString("en-US") ?? "Unknown",
					}),
					period: Typography(h, { size: "ui", tone: "muted" }).children("All"),
					size: records?.toLocaleString("en-US") ?? "Unknown",
					cost: "$0",
				}),
			),
			...Arr.map(plannedHistory(migration), (row) => {
				const amount = periodAmount(migration, row, row.selected_days)
				const size = row.selected_days === 0 ? "" : (amountLabel(row.signal, amount) ?? "Unknown")
				const tool = toolNameOf(migration, row.tool)
				return ChoiceRow(h, {
					key: `${row.tool}-${row.signal}`,
					name: NameCell(h, {
						mark: ToolMark(h, row.tool, tool),
						name: SIGNAL_LABEL[row.signal],
						detail: isShared(migration, row) ? tool : null,
						phoneDetail: size || null,
					}),
					period: HistoryPeriod(h, state, migration, row),
					size,
					cost: usageLabel(row.usage_usd) ?? "Unknown",
				})
			}),
		),
	)
}

type Status = Readonly<{ label: string; variant: "ok" | "done" | "warn" | "muted" }>

/** What holds up everything that is still to come, else null. */
const haltOf = (migration: V2Migration): Status | null => {
	if (migration.stopped_at !== null) return { label: "Stopped", variant: "muted" }
	if (migration.import_state === "failed") return { label: "Stopped", variant: "warn" }
	return migration.import_state === "paused" ? { label: "Paused", variant: "muted" } : null
}

const statusOf = (migration: V2Migration, isDone: boolean, hasBegun: boolean): Status => {
	if (isDone) return { label: "Done", variant: "ok" }
	return (
		haltOf(migration) ??
		(hasBegun ? { label: "Importing", variant: "done" } : { label: "Up next", variant: "muted" })
	)
}

const historyStatus = (migration: V2Migration, row: V2MigrationHistory): Status =>
	isLeftOut(migration, row)
		? { label: "Left out", variant: "muted" }
		: statusOf(
				migration,
				isImportOver(migration) || (importedShare(row) >= 1 && row.uploaded_days >= row.days),
				row.uploaded_records > 0,
			)

/** How far each signal is. */
export const ImportProgress = (h: H, migration: V2Migration) => {
	const badge = ({ label, variant }: Status) => Badge(h, { variant }).children(label)
	// Issues come last, all at once.
	const areIssuesIn = countOf(migration, "issue", "created") > 0
	return RowList(h, [
		...Arr.map(selectedHistory(migration), (row) => {
			const tool = toolNameOf(migration, row.tool)
			const refused = row.refused_records
			const days = `${row.uploaded_days} of ${countLabel(row.days, "day")}`
			return LineRow(h, {
				mark: ToolMark(h, row.tool, tool),
				title: SIGNAL_LABEL[row.signal],
				detail: refused === 0 ? days : `${days}, ${countLabel(refused, "record")} could not be read`,
				trailing: badge(historyStatus(migration, row)),
			})
		}),
		...Arr.map(issueRows(migration), ({ tool, name, records }) =>
			LineRow(h, {
				mark: ToolMark(h, tool, name),
				title: SIGNAL_LABEL.issues,
				detail: records === null ? "Number unknown" : countLabel(records, "error"),
				trailing: badge(statusOf(migration, areIssuesIn || isImportOver(migration), false)),
			}),
		),
	])
}

/** What came into Maple, once the import is over. */
export const ImportedHistory = (h: H, migration: V2Migration) => {
	const cost = (usd: number | null) =>
		Typography(h, { size: "ui" }).children(usageLabel(usd) ?? "Cost unknown")
	return RowList(h, [
		...Arr.map(billedHistory(migration), (row) => {
			const tool = toolNameOf(migration, row.tool)
			const parts = [
				countLabel(row.days, "day"),
				...Arr.fromNullishOr(amountLabel(row.signal, row)),
				...(row.cut_records === 0
					? []
					: [`${countLabel(row.cut_records, "record")} already in Maple`]),
				...(row.refused_records === 0
					? []
					: [`${countLabel(row.refused_records, "record")} could not be read`]),
			]
			return LineRow(h, {
				mark: ToolMark(h, row.tool, tool),
				title: SIGNAL_LABEL[row.signal],
				detail: Arr.join(parts, ", "),
				trailing: cost(
					row.usage_usd === null
						? null
						: Num.multiply(row.usage_usd, Num.subtract(1, knownPart(row))),
				),
			})
		}),
		...Arr.map(issueRows(migration), ({ tool, name, records }) =>
			LineRow(h, {
				mark: ToolMark(h, tool, name),
				title: SIGNAL_LABEL.issues,
				detail: records === null ? "Number unknown" : countLabel(records, "error"),
				trailing: cost(0),
			}),
		),
	])
}
