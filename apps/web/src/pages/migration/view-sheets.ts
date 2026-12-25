/** The page's side sheets: the items with what became of them, and a signal's days counted in both tools. */
import type { V2Migration, V2MigrationDay, V2MigrationItem } from "@maple/domain/http/v2"
import { dayCheckOf, numbersMatch } from "@maple/domain/migration/check"
import { countLabel, formatNumber } from "@maple/ui/lib/format"
import { cn } from "@maple/ui/lib/utils"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { Button, LinkButton } from "@maple/views/kit/Button"
import { Checkbox } from "@maple/views/kit/Checkbox"
import { Badge } from "@maple/views/kit/Display"
import { EmptyMessage } from "@maple/views/kit/Empty"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { Icon } from "@maple/views/kit/Icon"
import { Label } from "@maple/views/kit/Label"
import { ListFooter } from "@maple/views/kit/ListFooter"
import { Panel } from "@maple/views/kit/Panel"
import { DividedList } from "@maple/views/kit/Rule"
import { SelectControl, selectOptions } from "@maple/views/kit/SelectControl"
import { SidePanelSheet } from "@maple/views/kit/Sheet"
import { SkeletonList } from "@maple/views/kit/Skeleton"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { styleText } from "@maple/views/kit/style-text"
import {
	NumericTableCell,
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
import { formatTimestampInTimezone } from "@maple/ui/lib/timezone-format"
import { Array as Arr, Number as Num, Option } from "effect"
import { AsyncResult } from "effect/reactivity"
import { failureOf, latestValueOf } from "../../queries/result"
import type { MigrationQueries, MigrationSheet, PageState } from "./def"
import { isOpen, presentKinds } from "./derive"
import { dayLabel, KIND_LABEL, SIGNAL_LABEL, toolNameOf } from "./format"
import { type ItemFilter, MigrationMessage } from "./messages"
import { BACK_TO_LIST_ID, FIRST_CELL, itemRowId, LAST_CELL, SHEET_WIDE_CELL } from "./name-cell"
import { Comparison, differenceLabel } from "./view-comparison"
import { ChangeButton, type H, KindIcon, type Part, RowList, TurnOnAlertsButton } from "./view-parts"

type BadgeLook = Readonly<{ label: string; variant: "ok" | "warn" | "muted" | "done" | "live" }>

/** What became of an item, in one word. */
export const itemBadge = (item: Pick<V2MigrationItem, "state" | "check_state">): BadgeLook => {
	switch (item.state) {
		case "found":
			return { label: "Up next", variant: "muted" }
		case "cannot_move":
			return { label: "Can't move", variant: "warn" }
		case "stays":
			return { label: "Stays", variant: "muted" }
		case "skipped":
			return { label: "Left out", variant: "muted" }
		case "created":
			switch (item.check_state) {
				case "unchecked":
					return { label: "Created", variant: "done" }
				case "matches":
					return { label: "Matches", variant: "ok" }
				case "differs":
					return { label: "Differs", variant: "live" }
				case "accepted":
					return { label: "Accepted", variant: "ok" }
			}
	}
}

/** The outcomes to filter by, over the two states an item has. */
const OUTCOMES = [
	{ value: "all", label: "Every result", state: null, checkState: null },
	{ value: "created", label: "In Maple", state: "created", checkState: null },
	{ value: "matches", label: "Matches", state: "created", checkState: "matches" },
	{ value: "differs", label: "Differs", state: null, checkState: "differs" },
	{ value: "accepted", label: "Accepted", state: null, checkState: "accepted" },
	{ value: "cannot_move", label: "Can't move", state: "cannot_move", checkState: null },
	{ value: "stays", label: "Stays", state: "stays", checkState: null },
	{ value: "skipped", label: "Left out", state: "skipped", checkState: null },
] as const

const outcomeOf = (filter: ItemFilter) =>
	Option.getOrElse(
		Arr.findFirst(
			OUTCOMES,
			(outcome) => outcome.state === filter.state && outcome.checkState === filter.checkState,
		),
		() => OUTCOMES[0],
	)

const listTitle = (filter: ItemFilter): string => {
	const { value, label } = outcomeOf(filter)
	if (filter.kind === null) return value === "all" ? "Everything that was found" : label
	return value === "all" ? KIND_LABEL[filter.kind] : `${KIND_LABEL[filter.kind]}: ${label}`
}

const Filters = (h: H, migration: V2Migration, filter: ItemFilter) => {
	const kinds = presentKinds(migration)
	return HStack(h, { gap: "2", wrap: true }).children(
		SelectControl(h, {
			id: "migration-item-kind",
			size: "sm",
			className: "w-40",
			ariaLabel: "Kind",
			value: filter.kind ?? "all",
			entries: selectOptions([
				{ value: "all", label: "Every kind" },
				...Arr.map(kinds, (kind) => ({ value: kind, label: KIND_LABEL[kind] })),
			]),
			onChange: (value) =>
				MigrationMessage.PickedItemFilter({
					filter: {
						...filter,
						kind: Option.getOrNull(Arr.findFirst(kinds, (kind) => kind === value)),
					},
				}),
		}),
		SelectControl(h, {
			id: "migration-item-outcome",
			size: "sm",
			className: "w-40",
			ariaLabel: "Result",
			value: outcomeOf(filter).value,
			entries: selectOptions(OUTCOMES),
			onChange: (value) =>
				Option.getOrUndefined(
					Option.map(
						Arr.findFirst(OUTCOMES, (outcome) => outcome.value === value),
						({ state, checkState }) =>
							MigrationMessage.PickedItemFilter({
								filter: { kind: filter.kind, state, checkState },
							}),
					),
				),
		}),
	)
}

const ItemRow = (h: H, migration: V2Migration, item: V2MigrationItem) => {
	const badge = itemBadge(item)
	const note = item.reason ?? item.check?.summary ?? null
	return HStack(h, { as: "li", gap: "3", className: "px-4 py-2.5" })
		.key(item.id)
		.children(
			KindIcon(h, item.kind),
			VStack(h, { gap: "0.5", grow: true, shrink: true }).children(
				TextLinkButton(h, {
					tone: "inherit",
					size: "ui",
					weight: "medium",
					className: "max-w-full text-left break-words",
				})
					.id(itemRowId(item.id))
					.on("click", MigrationMessage.OpenedItem({ itemId: item.id }))
					.children(item.name),
				Typography(h, { size: "xs", tone: "muted", className: "break-words" }).children(
					note === null
						? toolNameOf(migration, item.tool)
						: `${toolNameOf(migration, item.tool)}. ${note}`,
				),
			),
			Badge(h, { variant: badge.variant }).children(badge.label),
		)
}

type ItemReads = MigrationQueries["items"]

const itemsOf = (reads: ItemReads): ReadonlyArray<V2MigrationItem> =>
	Arr.flatMap(reads, (entry) => latestValueOf(entry.result)?.data ?? [])

const readFailure = (reads: ItemReads): LoadFailure | null =>
	Option.getOrNull(
		Arr.findFirst(
			Arr.map(reads, (entry) => failureOf(entry.result)),
			(failure) => failure !== null,
		),
	)

const failed = (h: H, failure: LoadFailure, title: string, variant?: "row") =>
	ErrorState(h, { failure, title, variant, onRetry: MigrationMessage.ClickedRetry() })

const ItemsList = (
	h: H,
	migration: V2Migration,
	filter: ItemFilter,
	reads: ItemReads,
): ReadonlyArray<Part | false | null> => {
	const items = itemsOf(reads)
	const failure = readFailure(reads)
	const isLoading = Arr.some(reads, (entry) => AsyncResult.isInitial(entry.result))
	const cursor = Option.getOrNull(
		Option.flatMap(Arr.last(reads), (entry) =>
			Option.fromNullishOr(latestValueOf(entry.result)?.nextCursor),
		),
	)
	const title = "Couldn't load the list"
	return [
		Filters(h, migration, filter),
		items.length === 0
			? failure !== null
				? failed(h, failure, title)
				: isLoading
					? SkeletonList(h, { rows: 8, label: "Loading the list" })
					: Panel(h).children(EmptyMessage(h).children("Nothing here with this filter"))
			: Panel(h).children(
					RowList(
						h,
						Arr.map(items, (item) => ItemRow(h, migration, item)),
					),
					failure !== null && failed(h, failure, title, "row"),
				),
		items.length > 0 &&
			ListFooter(h, {
				shown: items.length,
				noun: "items",
				singular: "item",
				hasMore: cursor !== null,
				isLoading,
				onLoadMore: cursor === null ? undefined : MigrationMessage.ClickedMoreItems({ cursor }),
			}),
	]
}

const external = (h: H, href: string, label: string) =>
	LinkButton(h, { href, variant: "outline", size: "sm" }, [Icon(h, "ExternalLinkIcon"), label]).attrs({
		target: "_blank",
		rel: "noopener noreferrer",
	})

const ItemDetail = (
	h: H,
	state: PageState,
	migration: V2Migration,
	item: V2MigrationItem,
): ReadonlyArray<Part | false | null> => {
	const { check } = item
	const tool = toolNameOf(migration, item.tool)
	const time = (at: string) =>
		formatTimestampInTimezone(at, { timeZone: state.clock.timeZone, style: "range" })
	const badge = itemBadge(item)
	return [
		HStack(h, { gap: "2", wrap: true }).children(
			Badge(h, { variant: badge.variant }).children(badge.label),
			Typography(h, { size: "xs", tone: "muted" }).children(`From ${tool}`),
		),
		Comparison(
			h,
			item,
			tool,
			check === null ? "" : `Compared from ${time(check.from)} to ${time(check.to)}.`,
		),
		item.reason !== null &&
			Typography(h, { as: "p", size: "ui", className: "break-words text-pretty" }).children(
				item.reason,
			),
		HStack(h, { gap: "2", wrap: true }).children(
			item.maple_url !== null &&
				LinkButton(h, { href: item.maple_url, variant: "outline", size: "sm" }, ["Open in Maple"]),
			item.source_url !== null && external(h, item.source_url, `Open in ${tool}`),
		),
	]
}

const ItemsSheet = (
	h: H,
	state: PageState,
	migration: V2Migration,
	sheet: Extract<MigrationSheet, { readonly _tag: "Items" }>,
	reads: ItemReads,
) => {
	const open = Option.getOrNull(Arr.findFirst(itemsOf(reads), (item) => item.id === sheet.openItem))
	const failure = readFailure(reads)
	return SidePanelSheet(h, {
		id: "migration-sheet",
		open: true,
		onClose: MigrationMessage.ClosedSheet(),
		size: "form",
		title: open?.name ?? listTitle(sheet.filter),
		description:
			open === null ? "What became of each one, with the reason where it can't move." : undefined,
		body: [
			VStack(h, { gap: "4" }).children(
				...(open === null
					? ItemsList(h, migration, sheet.filter, reads)
					: [
							...ItemDetail(h, state, migration, open),
							failure !== null &&
								failed(h, failure, "Couldn't load the latest comparison", "row"),
						]),
			),
		],
		footer: (dialog) =>
			open === null
				? [dialog.close(Button(h, { variant: "outline" }, ["Close"]))]
				: [
						Button(h, { variant: "outline" }, ["Back to the list"])
							.id(BACK_TO_LIST_ID)
							.on("click", MigrationMessage.ClosedItem()),
						open.check_state === "differs" &&
							isOpen(migration) &&
							ChangeButton(h, state, {
								label: "Accept the difference",
								kind: "accept",
								message: MigrationMessage.ClickedChange({
									kind: "accept",
									change: {
										accept_item: open.id,
										...(open.check !== null && {
											accept_checked_at: open.check.checked_at,
										}),
									},
								}),
							}),
					],
	})
}

type DayResult = Readonly<{
	label: string
	tone: "ok" | "warn" | "muted"
	/** What is missing, for a day that does not match. */
	detail?: string
}>

const KNOWN = "Already in Maple"
const MATCH = "Match"

/** All of the day was sent and nothing of it imported, because the service or an earlier migration brought it. */
const isKnown = (day: V2MigrationDay) =>
	day.cut_records > 0 &&
	day.cut_records >= day.uploaded_records &&
	(day.source_records === null || numbersMatch(day.source_records, day.uploaded_records))

/** Whether all of a day was sent, and all that was imported is in Maple. */
export const dayResult = (day: V2MigrationDay): DayResult => {
	if (day.error !== null) return { label: "Failed", tone: "warn", detail: day.error }
	if (!day.uploaded) return { label: "Still to come", tone: "muted" }
	if (day.refused_records > 0)
		return {
			label: `${day.refused_records.toLocaleString("en-US")} left out`,
			tone: "warn",
			detail: "Maple could not read them.",
		}
	if (isKnown(day)) return { label: KNOWN, tone: "ok" }
	switch (dayCheckOf(day)) {
		case "open":
			return Num.sum(day.imported_records, day.cut_records) < day.uploaded_records
				? { label: "Still to import", tone: "muted" }
				: { label: "Not compared yet", tone: "muted" }
		case "matches":
			return { label: MATCH, tone: "ok" }
		case "differs": {
			const { source_records: counted, maple_records: inMaple } = day
			return counted !== null && !numbersMatch(counted, day.uploaded_records)
				? {
						label: differenceLabel(counted, day.uploaded_records),
						tone: "warn",
						detail: `${day.uploaded_records.toLocaleString("en-US")} were sent.`,
					}
				: {
						label: differenceLabel(day.imported_records, inMaple ?? 0),
						tone: "warn",
						detail: `${day.imported_records.toLocaleString("en-US")} were imported.`,
					}
		}
	}
}

const BAR_TONE = { ok: "bg-severity-debug", warn: "bg-severity-warn", muted: "bg-surface-strong" } as const

/** The days oldest first, as high as what the old tool counts. */
const DayBars = (h: H, days: ReadonlyArray<V2MigrationDay>) => {
	const sizeOf = (day: V2MigrationDay) => day.source_records ?? day.uploaded_records
	const highest = Arr.reduce(days, 1, (top, day) => Num.max(top, sizeOf(day)))
	const oldestFirst = Arr.reverse(days)
	return VStack(h, { gap: "1.5" }).children(
		HStack(h, { gap: "0.5", align: "end", className: "h-24" })
			.attrs({ role: "img", "aria-label": `${countLabel(days.length, "day")}, listed below` })
			.children(
				Arr.map(oldestFirst, (day) =>
					h.div
						.attrs({
							class: cn("min-w-0 flex-1 rounded-2xs", BAR_TONE[dayResult(day).tone]),
							title: `${dayLabel(day.day)}: ${formatNumber(sizeOf(day))}`,
							style: styleText({
								height: `${Num.max(2, Num.multiply(Num.divideUnsafe(sizeOf(day), highest), 100))}%`,
							}),
						})
						.key(day.day),
				),
			),
		HStack(h, { justify: "between" }).children(
			...Arr.map(Arr.getSomes([Arr.head(oldestFirst), Arr.last(oldestFirst)]), (day) =>
				Typography(h, { size: "2xs", tone: "muted" }).children(dayLabel(day.day)),
			),
		),
	)
}

const DAY_ICON = {
	ok: { icon: "CircleCheckIcon", className: "text-severity-info" },
	warn: { icon: "AlertWarningIcon", className: "text-severity-warn" },
	muted: { icon: "ClockIcon", className: "text-muted-foreground" },
} as const

const DayRow = (h: H, day: V2MigrationDay) => {
	const result = dayResult(day)
	const { icon, className } = DAY_ICON[result.tone]
	return TableRow(h)
		.key(day.day)
		.children(
			WrappingTableCell(h, FIRST_CELL).children(
				HStack(h, { gap: "2", align: "start" }).children(
					Icon(h, icon, { size: 16, className: cn("mt-0.5 shrink-0", className) }),
					VStack(h, { gap: "0.5", shrink: true }).children(
						Typography(h, { size: "ui", weight: "medium" }).children(dayLabel(day.day)),
						result.detail !== undefined &&
							Typography(h, { size: "xs", tone: "muted", className: "break-words" }).children(
								result.detail,
							),
					),
				),
			),
			NumericTableCell(h, SHEET_WIDE_CELL).children(
				Typography(h, { size: "ui", tone: "muted" }).children(
					day.source_records === null ? "–" : day.source_records.toLocaleString("en-US"),
				),
			),
			NumericTableCell(h).children(
				Typography(h, { size: "ui" }).children(
					day.uploaded && !isKnown(day)
						? (day.maple_records ?? day.imported_records).toLocaleString("en-US")
						: "–",
				),
			),
			TableCell(h, `text-right ${LAST_CELL}`).children(
				Typography(h, {
					size: "ui",
					tone: result.tone === "warn" ? "warning" : "muted",
				}).children(result.label),
			),
		)
}

/** "23 of 30 days match"; a day Maple had already is never compared, so it is counted apart. */
const daysSummary = (days: ReadonlyArray<V2MigrationDay>): string => {
	const countOf = (label: string) => Arr.filter(days, (day) => dayResult(day).label === label).length
	const known = countOf(KNOWN)
	if (known === days.length) return "Maple already had these days"
	if (
		Arr.every(
			days,
			(day) => day.error === null && (dayResult(day).label === KNOWN || dayCheckOf(day) === "open"),
		)
	)
		return "The days are compared once all of them are imported"
	const summary = `${countOf(MATCH)} of ${countLabel(days.length, "day")} ${days.length === 1 ? "matches" : "match"}`
	return known === 0 ? summary : `${summary}, ${known} already in Maple`
}

const DaysTable = (h: H, tool: string, days: ReadonlyArray<V2MigrationDay>) => {
	// What needs a look comes first; the rest stays newest first.
	const sorted = [
		...Arr.filter(days, (day) => dayResult(day).tone === "warn"),
		...Arr.filter(days, (day) => dayResult(day).tone !== "warn"),
	]
	return VStack(h, { gap: "5" }).children(
		VStack(h, { gap: "2" }).children(
			Typography(h, { size: "ui", weight: "medium" }).children(daysSummary(days)),
			DayBars(h, days),
		),
		Panel(h).children(
			Table(h, { ariaLabel: "Every day, counted in both" }).children(
				TableHeader(h).children(
					TableRow(h).children(
						TableHead(h, ["Day"], FIRST_CELL),
						TableHead(h, [`Counted by ${tool}`], `text-right ${SHEET_WIDE_CELL}`),
						TableHead(h, ["In Maple"], "text-right"),
						TableHead(h, [], LAST_CELL),
					),
				),
				TableBody(h).children(Arr.map(sorted, (day) => DayRow(h, day))),
			),
		),
	)
}

const DaysSheet = (
	h: H,
	migration: V2Migration,
	sheet: Extract<MigrationSheet, { readonly _tag: "Days" }>,
	read: MigrationQueries["days"],
) => {
	const tool = toolNameOf(migration, sheet.tool)
	const days = latestValueOf(read)
	const failure = failureOf(read)
	return SidePanelSheet(h, {
		id: "migration-sheet",
		open: true,
		onClose: MigrationMessage.ClosedSheet(),
		size: "form",
		title: `${SIGNAL_LABEL[sheet.signal]} from ${tool}`,
		description: "Every day is counted in both tools. Days start at midnight UTC.",
		body: [
			days !== null && failure !== null && failed(h, failure, "Couldn't load the days", "row"),
			days === null
				? failure !== null
					? failed(h, failure, "Couldn't load the days")
					: SkeletonList(h, { rows: 8, label: "Loading the days" })
				: days.length === 0
					? Panel(h).children(EmptyMessage(h).children("No day was sent yet"))
					: DaysTable(h, tool, days),
		],
		footer: (dialog) => [dialog.close(Button(h, { variant: "outline" }, ["Close"]))],
	})
}

/** The last look before the alerts notify people: each one can stay off. */
const AlertsSheet = (
	h: H,
	state: PageState,
	migration: V2Migration,
	{ off }: Extract<MigrationSheet, { readonly _tag: "Alerts" }>,
) => {
	const alerts = migration.alerts_to_turn_on
	const picked = Arr.filter(alerts, ({ id }) => !Arr.contains(off, id))
	return SidePanelSheet(h, {
		id: "migration-sheet",
		open: true,
		onClose: MigrationMessage.ClosedSheet(),
		size: "form",
		title: `${countLabel(alerts.length, "alert")} to turn on`,
		description: "Each one matches your old alert, or you accepted the difference.",
		body: [
			VStack(h, { gap: "3" }).children(
				Panel(h).children(
					DividedList(h, { as: "div", bordered: false }).children(
						Arr.map(alerts, (alert) => {
							const inputId = `migration-alert-${alert.id}`
							return Label(h, {
								className: "flex items-center gap-3 px-4 py-2.5 text-ui font-normal",
							})
								.id(`${inputId}-label`)
								.key(alert.id)
								.children(
									...Checkbox(h, {
										id: `${inputId}-root`,
										inputId,
										isChecked: !Arr.contains(off, alert.id),
										isDisabled: state.model.pending !== null,
										onToggle: MigrationMessage.ToggledAlert({ itemId: alert.id }),
									}),
									Typography(h, { size: "ui", className: "min-w-0 break-words" }).children(
										alert.name,
									),
								)
						}),
					),
				),
				Typography(h, { as: "p", size: "xs", tone: "muted" }).children(
					"The others stay off. You can turn them on later in Alerts.",
				),
			),
		],
		footer: () => [
			ChangeButton(h, state, {
				label: "Leave them off",
				kind: "enable_alerts",
				message: MigrationMessage.ClickedTurnOnAlerts({ itemIds: [] }),
				permission: "alerts:manage",
				variant: "outline",
			}),
			TurnOnAlertsButton(
				h,
				state,
				Arr.map(picked, ({ id }) => id),
			),
		],
	})
}

export const OpenSheet = (h: H, state: PageState, migration: V2Migration, queries: MigrationQueries) => {
	const { sheet } = state.model
	if (sheet === null) return null
	// The page can move on to another migration meanwhile: this is not the one asked for.
	if (sheet.migrationId !== migration.id) return null
	switch (sheet._tag) {
		case "Items":
			return ItemsSheet(h, state, migration, sheet, queries.items)
		case "Days":
			return DaysSheet(h, migration, sheet, queries.days)
		case "Alerts":
			// Nothing is left to choose once it is over.
			return isOpen(migration) ? AlertsSheet(h, state, migration, sheet) : null
	}
}
