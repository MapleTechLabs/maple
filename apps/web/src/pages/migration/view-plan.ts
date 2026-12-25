/** What the agent found and what moves: the tools, the services and the plan with its history menus. */
import type {
	V2Migration,
	V2MigrationHistory,
	V2MigrationService,
	V2MigrationTool,
	V2MigrationToolSignal,
} from "@maple/domain/http/v2"
import {
	MIGRATION_HISTORY_DAY_OPTIONS,
	type MigrationFileSignal,
	type MigrationItemKind,
	type MigrationToolState,
} from "@maple/domain/migration/model"
import { countLabel, formatNumber } from "@maple/ui/lib/format"
import { Button } from "@maple/views/kit/Button"
import { Badge } from "@maple/views/kit/Display"
import { Icon } from "@maple/views/kit/Icon"
import { Menu } from "@maple/views/kit/Menu"
import { MenuView } from "@maple/views/kit/MenuView"
import { Panel, PanelHeader } from "@maple/views/kit/Panel"
import { Skeleton } from "@maple/views/kit/Skeleton"
import { HStack } from "@maple/views/kit/Stack"
import {
	NumericTableCell,
	Table,
	TableBody,
	TableCell,
	TableGroupRow,
	TableHead,
	TableHeader,
	TableRow,
	WrappingTableCell,
} from "@maple/views/kit/Table"
import { TextLinkButton } from "@maple/views/kit/TextLink"
import { Typography } from "@maple/views/kit/Typography"
import * as Policy from "@maple/domain/policy"
import { Array as Arr, Number as Num, Option, Predicate, String as Str } from "effect"
import type { PageState } from "./def"
import {
	cannotMoveTotal,
	expectedIssues,
	importedShare,
	isLeftOut,
	isOpen,
	plannedHistory,
	isShared,
	itemTotals,
	notMoved,
	plannedServices,
	setupKinds,
	staysByTool,
} from "./derive"
import {
	amountLabel,
	availableOf,
	historyOptions,
	keptNote,
	kindCount,
	KIND_LABEL,
	periodAmount,
	periodLabel,
	shownPeriod,
	SIGNAL_LABEL,
	takenDays,
	toolNameOf,
	unavailableLabel,
	usageLabel,
} from "./format"
import { MigrationMessage } from "./messages"
import { ToolMark } from "./ToolMark"
import { FIRST_CELL, LAST_CELL, NameCell, WIDE_CELL } from "./name-cell"
import { ChangeButton, type H, KindIcon, openItems, type Part } from "./view-parts"

const TOOL_STATE = {
	found: { label: "Up next", variant: "muted" },
	needs_access: { label: "Needs access", variant: "warn" },
	reading: { label: "Reading", variant: "done" },
	read: { label: "Read", variant: "ok" },
	skipped: { label: "Left out", variant: "muted" },
} as const satisfies { readonly [State in MigrationToolState]: { label: string; variant: string } }

/** In the order a tool's row lists them. */
const TOOL_SIGNALS: ReadonlyArray<MigrationFileSignal> = ["issues", "logs", "metrics", "traces", "events"]
const TOOL_KINDS: ReadonlyArray<MigrationItemKind> = ["dashboard", "alert"]

const NONE = "–"
const UNKNOWN = "Unknown"

const signalFigure = (signal: V2MigrationToolSignal): string => {
	if (signal.unavailable !== null) return NONE
	const figure =
		signal.signal === "issues"
			? signal.records === null
				? null
				: formatNumber(signal.records)
			: amountLabel(signal.signal, signal)
	return figure ?? UNKNOWN
}

/** What the tool holds in one column: a figure once it is read, a placeholder while it is not. */
const ToolFigure = (h: H, tool: V2MigrationTool, figure: string | null) =>
	NumericTableCell(h, WIDE_CELL).children(
		figure !== null
			? Typography(h, { size: "ui" }).children(figure)
			: tool.state === "read" || tool.state === "skipped"
				? Typography(h, { size: "ui", tone: "subtle" }).children(NONE)
				: Skeleton(h, { className: "ms-auto h-2 w-7 animate-none rounded-full" }),
	)

const ToolRow = (h: H, migration: V2Migration, tool: V2MigrationTool) => {
	const signalOf = (name: MigrationFileSignal) =>
		Option.match(
			Arr.findFirst(tool.signals, (signal) => signal.signal === name),
			{ onNone: () => null, onSome: signalFigure },
		)
	const kindOf = (kind: MigrationItemKind) =>
		Option.match(
			Arr.findFirst(migration.item_counts, (count) => count.tool === tool.id && count.kind === kind),
			{ onNone: () => null, onSome: (count) => formatNumber(count.found) },
		)
	const state = TOOL_STATE[tool.state]
	const holds = [
		...Arr.flatMap(TOOL_SIGNALS, (name) => {
			const figure = signalOf(name)
			return figure === null || figure === NONE || figure === UNKNOWN
				? []
				: [`${figure} ${Str.toLowerCase(SIGNAL_LABEL[name])}`]
		}),
		...Arr.flatMap(TOOL_KINDS, (kind) =>
			Option.match(
				Arr.findFirst(
					migration.item_counts,
					(count) => count.tool === tool.id && count.kind === kind && count.found > 0,
				),
				{ onNone: () => [], onSome: (count) => [kindCount(count.found, kind)] },
			),
		),
	]
	// While Maple asks the person for the access, the note stands there.
	const note =
		tool.state === "needs_access" && migration.next_step.code === "needs_access" ? null : tool.note
	return TableRow(h)
		.key(tool.id)
		.children(
			NameCell(h, {
				mark: ToolMark(h, tool.id),
				name: tool.name,
				detail: note ?? (tool.adapter === "written" ? "Script by your agent" : null),
				phoneDetail: holds.length === 0 ? null : Arr.join(holds, ", "),
			}),
			...Arr.map(TOOL_SIGNALS, (name) => ToolFigure(h, tool, signalOf(name))),
			...Arr.map(TOOL_KINDS, (kind) => ToolFigure(h, tool, kindOf(kind))),
			TableCell(h, `text-right ${LAST_CELL}`).children(
				Badge(h, { variant: state.variant }).children(state.label),
			),
		)
}

export const ToolsPanel = (h: H, migration: V2Migration) =>
	Panel(h).children(
		PanelHeader(h, {
			title: "Tools your agent found",
			description: "It counts what each tool holds. Nothing is changed there.",
		}),
		Table(h, { ariaLabel: "Tools your agent found" }).children(
			TableHeader(h).children(
				TableRow(h).children(
					TableHead(h, ["Tool"], FIRST_CELL),
					...Arr.map(TOOL_SIGNALS, (name) =>
						TableHead(
							h,
							[name === "events" ? "Events" : SIGNAL_LABEL[name]],
							`text-right ${WIDE_CELL}`,
						),
					),
					...Arr.map(TOOL_KINDS, (kind) =>
						TableHead(h, [KIND_LABEL[kind]], `text-right ${WIDE_CELL}`),
					),
					TableHead(h, ["Access"], `text-right ${LAST_CELL}`),
				),
			),
			TableBody(h).children(Arr.map(migration.tools, (tool) => ToolRow(h, migration, tool))),
		),
	)

const SHOWN_SERVICES = 5

const serviceStatus = (migration: V2Migration, service: V2MigrationService) => {
	if (service.skipped) return { label: "Left out", variant: "muted" } as const
	if (service.live_since !== null) return { label: "Live", variant: "ok" } as const
	return { label: isOpen(migration) ? "Waiting" : "Not live", variant: "muted" } as const
}

/** The services with where each is set up, and once the pull request is merged whether it is live. */
export const ServicesPanel = (h: H, state: PageState, migration: V2Migration, showsLive: boolean) => {
	const { areServicesOpen } = state.model
	const all = migration.services
	// What is not live yet comes first: it is what someone would look for.
	const services = showsLive
		? [
				...Arr.filter(all, (service) => service.live_since === null),
				...Arr.filter(all, (service) => service.live_since !== null),
			]
		: all
	const hasRuntime = Arr.some(all, (service) => service.runtime !== null)
	const hasSetupPath = Arr.some(all, (service) => service.setup_path !== null)
	const shown = areServicesOpen ? services : Arr.take(services, SHOWN_SERVICES)
	// One that no longer runs would be waited for. The last one can only go with the whole migration.
	const canLeaveOut = showsLive && isOpen(migration) && plannedServices(migration).length > 1
	return Panel(h).children(
		PanelHeader(h, {
			title: showsLive ? "Services" : "Services in your code",
			description: showsLive
				? "The history of each one ends where its live data starts"
				: "Each one gets Maple next to what it uses today",
			action:
				all.length > SHOWN_SERVICES &&
				Button(h, { variant: "ghost", size: "sm" }, [
					areServicesOpen ? "Show fewer" : `Show all ${all.length}`,
				]).on("click", MigrationMessage.ToggledServices()),
		}),
		Table(h, { ariaLabel: "Services" }).children(
			TableHeader(h).children(
				TableRow(h).children(
					TableHead(h, ["Service"], FIRST_CELL),
					hasRuntime && TableHead(h, ["Runs on"], WIDE_CELL),
					hasSetupPath && TableHead(h, ["Set up in"], WIDE_CELL),
					TableHead(h, ["Sends to today"], showsLive ? WIDE_CELL : LAST_CELL),
					...(showsLive ? [TableHead(h, ["Status"], `text-right ${LAST_CELL}`)] : []),
				),
			),
			TableBody(h).children(
				Arr.map(shown, (service) => {
					const status = serviceStatus(migration, service)
					const tools = Arr.join(
						Arr.map(service.tools, (tool) => toolNameOf(migration, tool)),
						", ",
					)
					return TableRow(h)
						.key(service.name)
						.children(
							NameCell(h, {
								name: service.name,
								phoneDetail:
									Arr.join(
										Arr.filter(
											[
												service.runtime,
												service.setup_path,
												showsLive && tools !== "" ? tools : null,
											],
											Predicate.isString,
										),
										" · ",
									) || null,
							}),
							hasRuntime &&
								TableCell(h, WIDE_CELL).children(
									Typography(h, { size: "ui", tone: "muted" }).children(
										service.runtime ?? NONE,
									),
								),
							hasSetupPath &&
								WrappingTableCell(h, WIDE_CELL).children(
									Typography(h, {
										size: "xs",
										tone: "muted",
										mono: true,
										className: "block min-w-36 break-all",
									}).children(service.setup_path ?? NONE),
								),
							WrappingTableCell(h, showsLive ? WIDE_CELL : LAST_CELL).children(
								Typography(h, {
									size: "ui",
									className: "block min-w-28 wrap-anywhere",
								}).children(tools || NONE),
							),
							...(showsLive
								? [
										TableCell(h, `text-right ${LAST_CELL}`).children(
											HStack(h, { gap: "2", justify: "end" }).children(
												canLeaveOut &&
													!service.skipped &&
													service.live_since === null &&
													ChangeButton(h, state, {
														label: "Leave out",
														kind: "skip_service",
														message: MigrationMessage.AskedConfirm({
															confirm: {
																_tag: "SkipService",
																service: service.name,
															},
														}),
														variant: "ghost",
														size: "sm",
													}),
												Badge(h, { variant: status.variant }).children(status.label),
											),
										),
									]
								: []),
						)
				}),
			),
		),
	)
}

/** The period to import, as a menu while it can change. It is one choice for every tool with the signal. */
const HistoryPeriod = (h: H, state: PageState, migration: V2Migration, row: V2MigrationHistory): Part => {
	const shown = shownPeriod(row)
	const label = periodLabel(shown)
	const canChange =
		(migration.import_started_at === null || migration.needs_card) &&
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

const whatMoves = (migration: V2Migration, row: V2MigrationHistory): string => {
	if (row.unavailable !== null) return `${unavailableLabel(row.unavailable)} Starts with live data`
	if (row.selected_days === 0) return "Starts with live data"
	const amount = amountLabel(row.signal, periodAmount(migration, row, row.selected_days))
	const taken = takenDays(row, row.selected_days)
	// Web analytics counts sessions, which no other tool exports.
	const place = row.signal === "events" ? ", in Product analytics" : ""
	if (row.available_days !== null && taken >= row.available_days)
		return `${amount === null ? "Everything it still has" : `All ${amount} it still has`}${place}`
	const period = `the last ${countLabel(taken, "day")}${place}`
	return amount === null ? `What it has of ${period}` : `${amount}, ${period}`
}

type RowStatus = Readonly<{ label: string; variant: "ok" | "warn" | "muted" }>

type PlanRow = Readonly<{
	key: string
	name: Part
	found: string
	moves: string
	history: Part | null
	usage: string
	status: RowStatus
}>

const muted = (h: H, text: string) => Typography(h, { size: "ui", tone: "muted" }).children(text)

const PlanTableRow = (h: H, row: PlanRow) =>
	TableRow(h)
		.key(row.key)
		.children(
			row.name,
			TableCell(h, WIDE_CELL).children(
				Typography(h, { size: "ui", numeric: true }).children(row.found),
			),
			WrappingTableCell(h, WIDE_CELL).children(muted(h, row.moves)),
			TableCell(h).children(row.history),
			NumericTableCell(h, WIDE_CELL).children(Typography(h, { size: "ui" }).children(row.usage)),
			TableCell(h, `${LAST_CELL} ${WIDE_CELL}`).children(
				Badge(h, { variant: row.status.variant }).children(row.status.label),
			),
		)

/** Where a row of the plan stands that is not in Maple yet. */
const waitingStatus = ({ next_step: { step, code } }: V2Migration): RowStatus => {
	if (code === "add_card") return { label: "Needs a card", variant: "warn" }
	const isMerged = step === "import" || code === "waiting_for_data" || code === "nothing_arrived"
	return { label: isMerged ? "Up next" : "After merge", variant: "muted" }
}

const signalRow = (h: H, state: PageState, migration: V2Migration, row: V2MigrationHistory): PlanRow => {
	const moves = whatMoves(migration, row)
	const isLiveOnly = row.unavailable !== null || row.selected_days === 0
	const usage = usageLabel(isLiveOnly ? 0 : row.usage_usd)
	const found = amountLabel(row.signal, availableOf(migration, row))
	const status: RowStatus = isLiveOnly
		? { label: "Live only", variant: "muted" }
		: importedShare(row) >= 1
			? { label: "Imported", variant: "ok" }
			: isLeftOut(migration, row)
				? TOOL_STATE.skipped
				: waitingStatus(migration)
	return {
		key: `${row.tool}-${row.signal}`,
		name: NameCell(h, {
			mark: ToolMark(h, row.tool),
			name: SIGNAL_LABEL[row.signal],
			detail: isShared(migration, row) ? toolNameOf(migration, row.tool) : null,
			phoneDetail: Arr.join(
				[
					// "All 410 GB it still has" names it already.
					...(found === null || Str.includes(found)(moves) ? [] : [`${found} found`]),
					usage === null ? moves : `${moves}, ${usage}`,
					status.label,
				],
				". ",
			),
		}),
		found: found ?? UNKNOWN,
		moves,
		history: HistoryPeriod(h, state, migration, row),
		usage: usage ?? UNKNOWN,
		status,
	}
}

const createdDetail = (kind: MigrationItemKind, count: string): string => {
	switch (kind) {
		case "dashboard":
			return `${count}, they fill up as data arrives`
		case "alert":
			return `${count}, off until they match`
		default:
			return `${count}, created in Maple`
	}
}

const itemRow = (h: H, migration: V2Migration, kind: MigrationItemKind): PlanRow => {
	const totals = itemTotals(migration, kind)
	const movable = Num.sum(totals.created, notMoved(totals))
	const found = totals.found.toLocaleString("en-US")
	const created = totals.created.toLocaleString("en-US")
	const moves =
		totals.created === 0
			? movable === 0
				? "None of them can move"
				: `Your agent creates ${movable === totals.found ? "them" : movable.toLocaleString("en-US")}`
			: createdDetail(kind, created)
	return {
		key: kind,
		name: NameCell(h, {
			mark: KindIcon(h, kind),
			name: KIND_LABEL[kind],
			phoneDetail:
				totals.created === 0
					? `${found} found. ${moves}`
					: createdDetail(kind, created === found ? found : `${created} of ${found}`),
			onOpen: openItems({ kind }),
		}),
		found,
		moves,
		history: null,
		usage: "$0",
		status:
			totals.created === 0
				? { label: movable === 0 ? "Can't move" : "Up next", variant: "muted" }
				: { label: "Created", variant: "ok" },
	}
}

const COLUMNS = 6

const Group = (h: H, label: string, rows: ReadonlyArray<PlanRow>) =>
	rows.length === 0
		? []
		: [
				TableGroupRow(h, { colSpan: COLUMNS, key: `group-${label}`, className: "ps-4" }, [
					Typography(h, { size: "2xs", tone: "muted" }).children(label),
				]),
				...Arr.map(rows, (row) => PlanTableRow(h, row)),
			]

const staysRows = (h: H, migration: V2Migration): ReadonlyArray<PlanRow> =>
	Arr.map(staysByTool(migration), ({ tool, count }) => ({
		key: `stays-${tool.id}`,
		name: NameCell(h, {
			mark: ToolMark(h, tool.id),
			name: tool.name,
			phoneDetail: `${countLabel(count, "item")} of products Maple does not have`,
			onOpen: openItems({ state: "stays" }),
		}),
		found: formatNumber(count),
		moves: "Products Maple does not have",
		history: null,
		usage: "",
		status: { label: "Stays", variant: "muted" },
	}))

/** Issues come with the history, so before the import only the tools' own counts know them. */
const issueRow = (h: H, migration: V2Migration): PlanRow => {
	const { found: listed, created } = itemTotals(migration, "issue")
	const found = expectedIssues(migration).toLocaleString("en-US")
	const moves =
		created === 0
			? "With status and assignee"
			: `${created.toLocaleString("en-US")}, with status and assignee`
	const status: RowStatus = created === 0 ? waitingStatus(migration) : { label: "Imported", variant: "ok" }
	return {
		key: "issue",
		name: NameCell(h, {
			mark: KindIcon(h, "issue"),
			name: KIND_LABEL.issue,
			phoneDetail: `${found} found. ${status.label}`,
			onOpen: listed === 0 ? undefined : openItems({ kind: "issue" }),
		}),
		found,
		moves,
		history: null,
		usage: "$0",
		status,
	}
}

/** "12 items can't move", opening the list of them. */
export const CannotMoveLink = (h: H, migration: V2Migration) => {
	const total = cannotMoveTotal(migration)
	return (
		total > 0 &&
		TextLinkButton(h, { tone: "muted", size: "xs" })
			.on("click", openItems({ state: "cannot_move" }))
			.children(`${countLabel(total, "item")} can't move`)
	)
}

export const PlanPanel = (h: H, state: PageState, migration: V2Migration) => {
	return Panel(h).children(
		PanelHeader(h, {
			title: "The plan",
			description: "Dashboards and alerts come first. History follows after the merge.",
			action: CannotMoveLink(h, migration),
		}),
		Table(h, { ariaLabel: "The plan" }).children(
			TableHeader(h).children(
				TableRow(h).children(
					TableHead(h, ["What"], FIRST_CELL),
					TableHead(h, ["Found"], WIDE_CELL),
					TableHead(h, ["Moves to Maple"], WIDE_CELL),
					TableHead(h, ["History"]),
					TableHead(h, ["Usage"], `text-right ${WIDE_CELL}`),
					TableHead(h, ["Status"], `${LAST_CELL} ${WIDE_CELL}`),
				),
			),
			TableBody(h).children(
				...Group(h, "Data", [
					...(expectedIssues(migration) === 0 ? [] : [issueRow(h, migration)]),
					...Arr.map(plannedHistory(migration), (row) => signalRow(h, state, migration, row)),
				]),
				...Group(
					h,
					"Setup",
					Arr.map(setupKinds(migration), (kind) => itemRow(h, migration, kind)),
				),
				...Group(h, "Stays where it is", staysRows(h, migration)),
			),
		),
	)
}
