/** The history on its way into Maple: a bar per signal, and what was set up beside it. */
import type { V2Migration, V2MigrationHistory } from "@maple/domain/http/v2"
import type { MigrationItemKind } from "@maple/domain/migration/model"
import { countLabel, formatNumber } from "@maple/ui/lib/format"
import { cn } from "@maple/ui/lib/utils"
import { Badge } from "@maple/views/kit/Display"
import { SegmentedBar } from "@maple/views/kit/Meter"
import { Panel, PanelHeader } from "@maple/views/kit/Panel"
import { HStack, VStack } from "@maple/views/kit/Stack"
import {
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
	WrappingTableCell,
} from "@maple/views/kit/Table"
import { TextLinkButton } from "@maple/views/kit/TextLink"
import { Typography } from "@maple/views/kit/Typography"
import { Array as Arr, Number as Num } from "effect"
import {
	expectedIssues,
	importedFigures,
	importedPart,
	importedShare,
	isImportOver,
	isShared,
	itemTotals,
	knownPart,
	setupKinds,
} from "./derive"
import { amountLabel, kindCount, SIGNAL_LABEL, toolNameOf } from "./format"
import { MigrationMessage } from "./messages"
import { ToolMark } from "./ToolMark"
import { FIRST_CELL, LAST_CELL, NameCell, WIDE_CELL } from "./name-cell"
import { EVERY_ITEM, type H, KIND_ICON, KindIcon, openItems, RowList } from "./view-parts"
import { Icon } from "@maple/views/kit/Icon"

const BAR = {
	imported: "bg-severity-debug",
	known: "bg-severity-debug-a4",
	toCome: "bg-surface-strong",
	firstLive: "bg-foreground",
	live: "bg-severity-info",
} as const

/** The live end of every bar takes this share of the days before it, so it stays readable. */
const LIVE_SHARE = 0.15
const MARK_SHARE = 0.006

const isImported = (row: V2MigrationHistory) => row.unavailable === null && row.days > 0

/** The longest period, which every bar is drawn against; under a week the scale has nothing to say. */
const axisDays = (migration: V2Migration): number =>
	Arr.reduce(Arr.filter(migration.history, isImported), 7, (longest, row) => Num.max(longest, row.days))

type State = Readonly<{ label: string; variant: "ok" | "done" | "warn" | "muted" }>

/** All of a row's days are sent and settled, or nothing more is on its way. */
const isRowDone = (migration: V2Migration, row: V2MigrationHistory): boolean =>
	isImportOver(migration) || (importedShare(row) >= 1 && row.uploaded_days >= row.days)

/** What holds up everything that is still to come, else null. */
const haltOf = (migration: V2Migration): State | null => {
	if (migration.stopped_at !== null) return { label: "Stopped", variant: "muted" }
	if (migration.import_state === "failed") return { label: "Stopped", variant: "warn" }
	if (migration.import_state === "paused") return { label: "Paused", variant: "muted" }
	return migration.next_step.code === "add_card" ? { label: "Needs a card", variant: "warn" } : null
}

const stateOf = (migration: V2Migration, row: V2MigrationHistory): State => {
	if (Arr.some(migration.tools, (tool) => tool.id === row.tool && tool.state === "skipped"))
		return { label: "Left out", variant: "muted" }
	if (!isImported(row))
		return migration.live_at === null
			? { label: "Waiting", variant: "muted" }
			: { label: "Live", variant: "ok" }
	if (isRowDone(migration, row)) return { label: "Done", variant: "ok" }
	const next: State =
		row.uploaded_records === 0
			? { label: "Up next", variant: "muted" }
			: { label: "Importing", variant: "done" }
	return haltOf(migration) ?? next
}

const importedAmount = (migration: V2Migration, row: V2MigrationHistory): string => {
	if (!isImported(row) && row.imported_records === 0) return "Live only"
	if (isRowDone(migration, row) && row.imported_records === 0 && row.cut_records > 0)
		return "Already in Maple"
	const total = amountLabel(row.signal, row)
	const soFar = amountLabel(row.signal, importedFigures(row))
	if (total === null || soFar === null) return `${formatNumber(row.imported_records)} records`
	return isRowDone(migration, row) ? soFar : `${soFar} of ${total}`
}

/** "4 of 5 days sent", and "5 days" once all of them are done. */
const sentDays = (migration: V2Migration, row: V2MigrationHistory): string =>
	isRowDone(migration, row) && row.uploaded_days >= row.days
		? countLabel(row.days, "day")
		: `${row.uploaded_days} of ${countLabel(row.days, "day")} sent`

const Timeline = (h: H, migration: V2Migration, row: V2MigrationHistory, axis: number) => {
	const days = isImported(row) ? row.days : 0
	const settled = Num.multiply(days, importedShare(row))
	// More can arrive than the tool estimated, so each part takes at most what is left of the settled days.
	const imported = Num.min(settled, Num.multiply(days, importedPart(row)))
	const known = Num.min(Num.subtract(settled, imported), Num.multiply(days, knownPart(row)))
	const isLive = migration.live_at !== null
	return SegmentedBar(h, {
		className: "h-3.5 min-w-48 rounded-xs bg-transparent",
		label: `${countLabel(Num.round(imported, 0), "day")} of ${days} imported`,
		segments: [
			{ key: "before", value: Num.subtract(axis, days), className: "bg-transparent" },
			{ key: "to-come", value: Num.subtract(days, settled), className: BAR.toCome },
			// Refused: neither in Maple nor on its way.
			{
				key: "refused",
				value: Num.subtract(Num.subtract(settled, imported), known),
				className: "bg-transparent",
			},
			{ key: "known", value: known, className: BAR.known },
			{ key: "imported", value: imported, className: BAR.imported },
			{
				key: "first-live",
				value: isLive ? Num.multiply(axis, MARK_SHARE) : 0,
				className: BAR.firstLive,
			},
			{
				key: "live",
				value: Num.multiply(axis, LIVE_SHARE),
				className: isLive ? BAR.live : "bg-transparent",
			},
		],
	})
}

const AxisHead = (h: H, axis: number) =>
	TableHead(
		h,
		[
			HStack(h, { className: "min-w-48" }).children(
				...Arr.map([1, 2, 3], (part) => {
					const days = Num.round(Num.multiply(axis, Num.divideUnsafe(Num.subtract(4, part), 3)), 0)
					return h.span
						.class("min-w-0 flex-1 basis-0 text-left")
						.children(part === 1 ? `${days} days ago` : String(days))
				}),
				h.span.children("Live"),
			),
		],
		cn("w-1/2", WIDE_CELL),
	)

const Legend = (h: H, migration: V2Migration) =>
	HStack(h, {
		gap: "4",
		wrap: true,
		className: "hidden border-t border-border-subtle px-4 py-2.5 @2xl/page:flex",
	}).children(
		Arr.map(
			[
				[BAR.imported, "Imported"],
				...(Arr.some(migration.history, (row) => row.cut_records > 0)
					? [[BAR.known, "Already in Maple"] as const]
					: []),
				[BAR.toCome, "Still to come"],
				[BAR.firstLive, "First live data"],
				[BAR.live, "Live"],
			] as const,
			([fill, label]) =>
				HStack(h, { gap: "1.5" }).children(
					h.span.attrs({
						class: cn("h-2 rounded-2xs", fill, label === "First live data" ? "w-0.5" : "w-3"),
						"aria-hidden": "true",
					}),
					Typography(h, { size: "xs", tone: "muted" }).children(label),
				),
		),
	)

const IssuesRow = (h: H, migration: V2Migration) => {
	const issues = { ...itemTotals(migration, "issue"), found: expectedIssues(migration) }
	if (issues.found === 0) return []
	const isLive = migration.live_at !== null
	const isDone = isImportOver(migration) || issues.created >= Num.subtract(issues.found, issues.cannot_move)
	const next: State =
		issues.created === 0
			? { label: "Up next", variant: "muted" }
			: { label: "Importing", variant: "done" }
	const status: State = isDone ? { label: "Done", variant: "ok" } : (haltOf(migration) ?? next)
	const count = isDone
		? kindCount(issues.created, "issue")
		: `${formatNumber(issues.created)} of ${kindCount(issues.found, "issue")}`
	return [
		TableRow(h)
			.key("issues")
			.children(
				NameCell(h, {
					mark: KindIcon(h, "issue"),
					name: "Errors",
					phoneDetail: count,
					onOpen: issues.created === 0 ? undefined : openItems({ kind: "issue" }),
				}),
				TableCell(h, WIDE_CELL).children(
					SegmentedBar(h, {
						className: "h-3.5 min-w-48 rounded-xs bg-transparent",
						label: count,
						segments: [
							{ key: "imported", value: issues.created, className: BAR.imported },
							{
								key: "to-come",
								value: Num.max(
									0,
									Num.subtract(issues.found, Num.sum(issues.created, issues.cannot_move)),
								),
								className: BAR.toCome,
							},
							{
								key: "first-live",
								value: isLive ? Num.multiply(issues.found, MARK_SHARE) : 0,
								className: BAR.firstLive,
							},
							{
								key: "live",
								value: Num.multiply(issues.found, LIVE_SHARE),
								className: isLive ? BAR.live : "bg-transparent",
							},
						],
					}),
				),
				TableCell(h, WIDE_CELL).children(Typography(h, { size: "ui" }).children(count)),
				TableCell(h, `text-right ${LAST_CELL}`).children(
					Badge(h, { variant: status.variant }).children(status.label),
				),
			),
	]
}

const SignalRow = (h: H, migration: V2Migration, row: V2MigrationHistory, axis: number) => {
	const state = stateOf(migration, row)
	const amount = importedAmount(migration, row)
	const days = isImported(row) ? sentDays(migration, row) : null
	const refused = row.refused_records > 0 ? `${formatNumber(row.refused_records)} could not be read` : null
	return TableRow(h)
		.key(`${row.tool}-${row.signal}`)
		.children(
			NameCell(h, {
				mark: ToolMark(h, row.tool),
				name: SIGNAL_LABEL[row.signal],
				detail: isShared(migration, row) ? toolNameOf(migration, row.tool) : null,
				phoneDetail: refused === null ? amount : `${amount}, ${refused}`,
				onOpen: isImported(row)
					? MigrationMessage.OpenedDays({ tool: row.tool, signal: row.signal })
					: undefined,
			}),
			TableCell(h, WIDE_CELL).children(Timeline(h, migration, row, axis)),
			WrappingTableCell(h, WIDE_CELL).children(
				VStack(h, { gap: "0.5" }).children(
					Typography(h, { size: "ui", tone: isImported(row) ? "foreground" : "muted" }).children(
						amount,
					),
					refused !== null
						? Typography(h, { size: "xs", tone: "warning" }).children(refused)
						: days !== null && Typography(h, { size: "xs", tone: "muted" }).children(days),
				),
			),
			TableCell(h, `text-right ${LAST_CELL}`).children(
				Badge(h, { variant: state.variant }).children(state.label),
			),
		)
}

/** Each signal's days on one axis, up to the first live data. A name opens its days one by one. */
export const DataPanel = (h: H, migration: V2Migration) => {
	const axis = axisDays(migration)
	return Panel(h).children(
		PanelHeader(h, {
			title: "Data in Maple",
			description: "Imported data keeps its own time. It expires like live data of the same age.",
		}),
		Table(h, { ariaLabel: "Data in Maple" }).children(
			TableHeader(h).children(
				TableRow(h).children(
					TableHead(h, ["What"], FIRST_CELL),
					AxisHead(h, axis),
					TableHead(h, ["Imported"], WIDE_CELL),
					TableHead(h, ["Status"], `text-right ${LAST_CELL}`),
				),
			),
			TableBody(h).children(
				...IssuesRow(h, migration),
				...Arr.map(migration.history, (row) => SignalRow(h, migration, row, axis)),
			),
		),
		Legend(h, migration),
	)
}

const setupDetail = (migration: V2Migration, kind: MigrationItemKind): string => {
	const totals = itemTotals(migration, kind)
	if (totals.created === 0) return "Not created yet"
	switch (kind) {
		case "dashboard":
			return "They fill up as data arrives"
		case "alert":
			return "Off until they match"
		default:
			return "Created"
	}
}

/** What was created before the data: each row opens its list. */
export const SetupPanel = (h: H, migration: V2Migration) => {
	const kinds = setupKinds(migration)
	if (kinds.length === 0) return null
	return Panel(h).children(
		PanelHeader(h, {
			title: "Setup",
			description: "Alerts stay off until they match, and imported history never sends a notification.",
		}),
		RowList(
			h,
			Arr.map(kinds, (kind) => {
				const { created, found } = itemTotals(migration, kind)
				return HStack(h, { as: "li", gap: "3", className: "px-4 py-2.5" }).children(
					Icon(h, KIND_ICON[kind], { size: 16, className: "shrink-0 text-muted-foreground" }),
					HStack(h, { gap: "3", grow: true, wrap: true, className: "gap-y-0.5" }).children(
						Typography(h, { size: "ui", weight: "medium", className: "w-40" }).children(
							created === found || created === 0
								? kindCount(found, kind)
								: `${formatNumber(created)} of ${kindCount(found, kind)}`,
						),
						Typography(h, { size: "ui", tone: "muted" }).children(setupDetail(migration, kind)),
					),
					TextLinkButton(h, { tone: "muted", size: "xs" })
						.attr("aria-label", `View ${kindCount(found, kind)}`)
						.on("click", openItems({ ...EVERY_ITEM, kind }))
						.children("View"),
				)
			}),
		),
	)
}
