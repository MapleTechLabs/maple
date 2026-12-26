/** The tools the agent found. A row opens to what the agent reported about that tool. */
import type { V2Migration, V2MigrationItem, V2MigrationTool } from "@maple/domain/http/v2"
import type { MigrationToolState } from "@maple/domain/migration/model"
import { countLabel, formatNumber } from "@maple/ui/lib/format"
import { cn } from "@maple/ui/lib/utils"
import { Button } from "@maple/views/kit/Button"
import { Badge } from "@maple/views/kit/Display"
import { EmptyMessage } from "@maple/views/kit/Empty"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { Icon } from "@maple/views/kit/Icon"
import { ListFooter } from "@maple/views/kit/ListFooter"
import { Panel, PanelHeader } from "@maple/views/kit/Panel"
import { DividedList } from "@maple/views/kit/Rule"
import { Pressable } from "@maple/views/kit/Pressable"
import { SegmentedSelect } from "@maple/views/kit/SegmentedSelect"
import { SkeletonList } from "@maple/views/kit/Skeleton"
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
import { TextLink } from "@maple/views/kit/TextLink"
import { Typography } from "@maple/views/kit/Typography"
import { Array as Arr, Number as Num, Option, String as Str } from "effect"
import type { MigrationQueries, PageState } from "./def"
import { signalsOf, servicesOf, type ToolTab, toolTabs } from "./derive"
import { amountLabel, kindCount, SIGNAL_LABEL } from "./format"
import { MigrationMessage } from "./messages"
import { FIRST_CELL, LAST_CELL, WIDE_CELL } from "./name-cell"
import { isReading, itemsOf, nextCursorOf, readFailure } from "./reads"
import { ToolMark } from "./ToolMark"
import type { H, Part } from "./view-parts"

const TOOL_STATE = {
	found: { label: "Up next", variant: "muted" },
	needs_access: { label: "Needs access", variant: "warn" },
	reading: { label: "Reading", variant: "done" },
	read: { label: "Read", variant: "ok" },
	skipped: { label: "Left out", variant: "muted" },
} as const satisfies { readonly [State in MigrationToolState]: { label: string; variant: string } }

/** Entries of an open tab before "Show all". */
const SHOWN = 5

const NONE = "–"

/** A name inside a sentence; one that starts with an abbreviation ("SLOs") stays as it is. */
const inSentence = (name: string): string => (/^\p{Lu}{2}/u.test(name) ? name : Str.toLowerCase(name))

/** Tools name their own groups in the plural, such as "Log pipelines". */
const groupNoun = (count: number, name: string): string => {
	const plural = inSentence(name)
	return count === 1 ? Str.replace(/s$/u, "")(Str.replace(/ies$/u, "ys")(plural)) : plural
}

/** "12 services, 1,284 errors, 4 dashboards, 410 GB of logs". */
const holdsLabel = (migration: V2Migration, tool: V2MigrationTool): string => {
	const services = servicesOf(migration, tool.id).length
	const items = Arr.flatMap(toolTabs(migration, tool.id), (tab) =>
		tab._tag === "Items" && tab.kind !== "issue"
			? [
					tab.kindName === null
						? kindCount(tab.count, tab.kind)
						: `${formatNumber(tab.count)} ${groupNoun(tab.count, tab.kindName)}`,
				]
			: [],
	)
	const data = Arr.flatMap(tool.signals, (signal) => {
		if (signal.unavailable !== null) return []
		if (signal.signal === "issues")
			return signal.records === null ? [] : [countLabel(signal.records, "error", "errors", "en-US")]
		const name = Str.toLowerCase(SIGNAL_LABEL[signal.signal])
		const amount = amountLabel(signal.signal, signal)
		if (amount === null) return []
		return [
			signal.signal === "events" || signal.bytes === null
				? `${amount} ${name}`
				: `${amount} of ${name}`,
		]
	})
	const parts = [...(services === 0 ? [] : [countLabel(services, "service")]), ...items, ...data]
	const isRead = tool.state === "read" || tool.state === "skipped"
	return parts.length === 0 ? "" : `${Arr.join(parts, ", ")}${isRead ? "" : " so far"}`
}

const muted = (h: H, text: string) =>
	Typography(h, { size: "ui", tone: "muted", className: "wrap-anywhere" }).children(text)

type Column = Readonly<{ label: string; isWide?: boolean; isEnd?: boolean }>
type Entry = Readonly<{
	key: string
	name: string
	phoneDetail: string | null
	cells: ReadonlyArray<Part | null>
}>

/** The first column names the entry; a phone shows only those that are not `isWide`. */
const EntryTable = (h: H, label: string, columns: ReadonlyArray<Column>, entries: ReadonlyArray<Entry>) => {
	const last = Num.decrement(columns.length)
	const classOf = (index: number) =>
		cn(
			index === 0 && FIRST_CELL,
			index === last && LAST_CELL,
			columns[index]?.isEnd === true && "text-right",
			columns[index]?.isWide === true && WIDE_CELL,
		)
	return Table(h, { ariaLabel: label }).children(
		TableHeader(h).children(
			TableRow(h).children(
				...Arr.map(columns, (column, index) => TableHead(h, [column.label], classOf(index))),
			),
		),
		TableBody(h).children(
			Arr.map(entries, (entry) =>
				TableRow(h)
					.key(entry.key)
					.children(
						WrappingTableCell(h, classOf(0)).children(
							Typography(h, { size: "ui", className: "wrap-anywhere" }).children(entry.name),
							entry.phoneDetail !== null &&
								Typography(h, {
									size: "xs",
									tone: "muted",
									className: "block wrap-anywhere @2xl/page:hidden",
								}).children(entry.phoneDetail),
						),
						...Arr.map(entry.cells, (cell, index) =>
							(Num.increment(index) === last ? TableCell : WrappingTableCell)(
								h,
								classOf(Num.increment(index)),
							).children(cell),
						),
					),
			),
		),
	)
}

const servicesTable = (h: H, migration: V2Migration, tool: V2MigrationTool, limit: number) => {
	const services = Arr.take(servicesOf(migration, tool.id), limit)
	// One repository needs no column of its own.
	const hasRepositories = Arr.dedupe(Arr.map(migration.services, ({ repository }) => repository)).length > 1
	return EntryTable(
		h,
		"Services",
		[
			{ label: "Service" },
			{ label: "Runs on", isWide: true },
			...(hasRepositories ? [{ label: "Repository" }] : []),
			{ label: "Set up in", isWide: true },
		],
		Arr.map(services, (service) => ({
			key: service.name,
			name: service.name,
			phoneDetail:
				Arr.join(
					Arr.getSomes([Option.fromNullOr(service.runtime), Option.fromNullOr(service.setup_path)]),
					", ",
				) || null,
			cells: [
				muted(h, service.runtime ?? NONE),
				...(hasRepositories ? [muted(h, service.repository ?? NONE)] : []),
				Typography(h, { size: "xs", tone: "muted", mono: true, className: "break-all" }).children(
					service.setup_path ?? NONE,
				),
			],
		})),
	)
}

const dataTable = (h: H, migration: V2Migration, tool: V2MigrationTool) =>
	EntryTable(
		h,
		"Data",
		[{ label: "Data" }, { label: "Goes back" }, { label: "Size" }],
		Arr.map(signalsOf(migration, tool.id), (signal) => ({
			key: signal.signal,
			name: SIGNAL_LABEL[signal.signal],
			phoneDetail: null,
			cells:
				signal.unavailable !== null
					? [muted(h, signal.unavailable), muted(h, NONE)]
					: [
							muted(h, signal.days === null ? "Unknown" : countLabel(signal.days, "day")),
							muted(
								h,
								signal.signal === "issues"
									? (signal.records?.toLocaleString("en-US") ?? "Unknown")
									: (amountLabel(signal.signal, signal) ?? "Unknown"),
							),
						],
		})),
	)

const itemsTable = (h: H, tab: ToolTab, tool: V2MigrationTool, items: ReadonlyArray<V2MigrationItem>) =>
	EntryTable(
		h,
		tab.label,
		[{ label: "Name" }, { label: "Details", isWide: true }, { label: "", isEnd: true }],
		Arr.map(items, (item) => ({
			key: item.id,
			name: item.name,
			phoneDetail: item.detail ?? item.reason,
			cells: [
				muted(h, item.detail ?? item.reason ?? NONE),
				item.source_url === null
					? null
					: TextLink(h, { href: item.source_url, size: "xs", tone: "muted" })
							.attrs({
								target: "_blank",
								rel: "noopener noreferrer",
								"aria-label": `Open ${item.name} in ${tool.name}`,
							})
							.children(`Open in ${tool.name}`, Icon(h, "ExternalLinkIcon", { size: 14 })),
			],
		})),
	)

/** The entries of an open tab: a table in a box of its own, so the tabs don't read as its header. */
const TabBody = (
	h: H,
	migration: V2Migration,
	tool: V2MigrationTool,
	tab: ToolTab,
	isAll: boolean,
	reads: MigrationQueries["toolItems"],
) => {
	const limit = isAll ? Number.POSITIVE_INFINITY : SHOWN
	const showAll =
		!isAll &&
		tab.count > SHOWN &&
		tab._tag !== "Data" &&
		h.div
			.class("border-t border-border px-1.5 py-1.5")
			.children(
				Button(h, { variant: "ghost", size: "sm" }, [
					`Show all ${tab.count.toLocaleString("en-US")}`,
				]).on("click", MigrationMessage.ClickedShowAll()),
			)
	const box = (...children: ReadonlyArray<Part | false | null>) =>
		h.div.class("overflow-hidden rounded-lg border border-border bg-background").children(...children)
	switch (tab._tag) {
		case "Services":
			return box(servicesTable(h, migration, tool, limit), showAll)
		case "Data":
			return box(dataTable(h, migration, tool))
		case "Items": {
			const items = itemsOf(reads)
			const failure = readFailure(reads)
			const isLoading = isReading(reads)
			const cursor = nextCursorOf(reads)
			const failed =
				failure !== null &&
				ErrorState(h, {
					failure,
					title: `Couldn't load ${inSentence(tab.label)}`,
					variant: "row",
					onRetry: MigrationMessage.ClickedRetry(),
				})
			if (items.length === 0)
				return box(
					failure !== null
						? failed
						: isLoading
							? SkeletonList(h, { rows: SHOWN, label: "Loading" })
							: EmptyMessage(h).children(`No ${inSentence(tab.label)} listed`),
				)
			return VStack(h, { gap: "2" }).children(
				box(itemsTable(h, tab, tool, Arr.take(items, limit)), failed, showAll),
				isAll &&
					cursor !== null &&
					ListFooter(h, {
						shown: items.length,
						total: tab.count,
						noun: "entries",
						singular: "entry",
						hasMore: true,
						isLoading,
						onLoadMore: MigrationMessage.ClickedMoreToolItems({ cursor }),
					}),
			)
		}
	}
}

const ToolRow = (
	h: H,
	state: PageState,
	migration: V2Migration,
	tool: V2MigrationTool,
	reads: MigrationQueries["toolItems"],
) => {
	const tabs = toolTabs(migration, tool.id)
	const { openTool } = state.model
	const open = openTool?.tool === tool.id ? openTool : null
	const tab = Option.getOrUndefined(
		Option.orElse(
			Arr.findFirst(tabs, ({ id }) => id === open?.tab),
			() => Arr.head(tabs),
		),
	)
	const isOpen = open !== null && tab !== undefined
	const { label, variant } = TOOL_STATE[tool.state]
	// While Maple asks the person for the access, the note stands there.
	const note =
		tool.state === "needs_access" && migration.next_step.code === "needs_access"
			? null
			: (tool.note ?? (tool.adapter === "written" ? "Script by your agent" : null))
	const bodyId = `migration-tool-${tool.id}`
	return h.li.key(tool.id).children(
		Pressable(h, {
			isDisabled: tab === undefined,
			className:
				"flex min-h-10.5 w-full items-center gap-3 px-4 py-1.5 text-left enabled:hover:bg-surface-sunken enabled:active:bg-surface-sunken disabled:opacity-100",
		})
			.attrs({
				"aria-expanded": isOpen ? "true" : "false",
				"aria-controls": isOpen ? bodyId : undefined,
			})
			.on("click", MigrationMessage.ToggledTool({ tool: tool.id }))
			.children(
				Icon(h, "ChevronRightIcon", {
					size: 14,
					className: cn(
						"shrink-0 text-muted-foreground transition-transform",
						isOpen && "rotate-90",
						tab === undefined && "invisible",
					),
				}),
				VStack(h, {
					as: "span",
					gap: "0.5",
					grow: true,
					shrink: true,
					className: "@2xl/page:flex-row @2xl/page:items-center @2xl/page:gap-4",
				}).children(
					HStack(h, {
						as: "span",
						gap: "2",
						className: "@2xl/page:w-60 @2xl/page:shrink-0",
					}).children(
						ToolMark(h, tool.id, tool.name),
						VStack(h, { as: "span", gap: "0", shrink: true }).children(
							Typography(h, {
								as: "span",
								size: "ui",
								weight: "medium",
								className: "wrap-anywhere",
							}).children(tool.name),
							note !== null &&
								Typography(h, { as: "span", size: "xs", tone: "muted" }).children(note),
						),
					),
					Typography(h, {
						as: "span",
						size: "ui",
						tone: "muted",
						className: "wrap-anywhere",
					}).children(holdsLabel(migration, tool)),
				),
				Badge(h, { variant }).children(label),
			),
		open !== null &&
			tab !== undefined &&
			VStack(h, { gap: "3", align: "start", className: "px-4 pt-1 pb-4 @2xl/page:ps-10.5" })
				.id(bodyId)
				.children(
					tabs.length > 1 &&
						// The padding keeps a tab's focus ring inside the scrolling box.
						h.div
							.class(
								"-m-1 max-w-[calc(100%+--spacing(2))] overflow-x-auto overflow-y-hidden scroll-fade-x p-1 [scrollbar-width:none]",
							)
							.children(
								SegmentedSelect(h, {
									size: "sm",
									ariaLabel: `What ${tool.name} holds`,
									value: tab.id,
									options: Arr.map(tabs, ({ id, label: name, count }) => ({
										value: id,
										label: `${name} ${count.toLocaleString("en-US")}`,
									})),
									onChange: (id) => MigrationMessage.PickedToolTab({ tab: id }),
								}),
							),
					h.div.class("w-full").children(TabBody(h, migration, tool, tab, open.isAll, reads)),
				),
	)
}

export const ToolsPanel = (
	h: H,
	state: PageState,
	migration: V2Migration,
	reads: MigrationQueries["toolItems"],
) =>
	Panel(h).children(
		PanelHeader(h, {
			title: "Tools your agent found",
			description: "It counts what each tool holds. Nothing is changed there.",
		}),
		DividedList(h, { as: "ul", bordered: false, className: "divide-border" }).children(
			Arr.map(migration.tools, (tool) => ToolRow(h, state, migration, tool, reads)),
		),
	)
