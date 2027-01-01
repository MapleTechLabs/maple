/** The Events tab: every event name in the window, and the way into a funnel or paths from one. */
import { formatNumber, pluralize } from "@maple/ui/lib/format"
import { Button } from "@maple/views/kit/Button"
import { CompactSearchInput } from "@maple/views/kit/CompactSearchInput"
import { Badge } from "@maple/views/kit/Display"
import { DocsLink } from "@maple/views/kit/DocsLink"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { Icon } from "@maple/views/kit/Icon"
import { Meter } from "@maple/views/kit/Meter"
import { Panel, PanelHeader } from "@maple/views/kit/Panel"
import { SegmentedSelect } from "@maple/views/kit/SegmentedSelect"
import { FilteredEmpty } from "@maple/views/kit/SignalEmptyState"
import { HStack, VStack } from "@maple/views/kit/Stack"
import {
	NumericTableCell,
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
} from "@maple/views/kit/Table"
import { TableSkeleton } from "@maple/views/kit/TableSkeleton"
import { Typography } from "@maple/views/kit/Typography"
import { Number as Num, Array as Arr, Option, Order, String as Str } from "effect"
import * as AsyncData from "@maple/views/data/async-data"
import { docsUrl } from "../../kit/docs"
import { StatRail, StatRailItem, StatRailItemSkeleton } from "../../kit/StatRail"
import { hasPopulationFilter } from "./definition"
import { ProductAnalyticsMessage } from "./messages"
import { EmptyPanel, type H, mostPeopleFirst, type ViewState } from "./Parts"
import { EVENTS_LIMIT } from "./reads"
import { type EventKindFilter, type EventRow, isCustomEvent } from "./rows"

const kindOf = (row: EventRow) =>
	row.kind === "navigation"
		? { label: "Page view", variant: "info" as const }
		: row.kind === "screen"
			? { label: "Screen", variant: "done" as const }
			: { label: "Custom", variant: "live" as const }

const KIND_FILTERS: ReadonlyArray<{ value: EventKindFilter; label: string }> = [
	{ value: "all", label: "All" },
	{ value: "custom", label: "Custom" },
	{ value: "navigation", label: "Page views" },
	{ value: "screen", label: "Screens" },
]

const sum = (rows: ReadonlyArray<EventRow>): number =>
	Arr.reduce(rows, 0, (total, row) => Num.sum(total, row.count))

/** `+12% vs previous period`, or nothing when the previous window is empty, cut short or still loading. */
const deltaOf = (state: ViewState, current: number): string | undefined => {
	const previous = Option.getOrUndefined(AsyncData.getData(state.data.previousEvents))
	const before = previous === undefined || previous.length > EVENTS_LIMIT ? 0 : sum(previous)
	if (before === 0) return undefined
	const change = Num.round(Num.multiply(Num.divideUnsafe(Num.subtract(current, before), before), 100), 0)
	return `${change >= 0 ? "+" : ""}${change}% vs previous period`
}

const kindSummary = (rows: ReadonlyArray<EventRow>): string => {
	const pages = Arr.filter(rows, (row) => row.kind === "navigation").length
	const screens = Arr.filter(rows, (row) => row.kind === "screen").length
	const custom = Num.subtract(Num.subtract(rows.length, pages), screens)
	return Arr.join(
		[
			`${custom} custom`,
			...(pages > 0 ? [`${pages} ${pluralize(pages, "page view")}`] : []),
			...(screens > 0 ? [`${screens} ${pluralize(screens, "screen")}`] : []),
		],
		" · ",
	)
}

/** A busy rail of `count` skeleton tiles while the numbers load. */
export const StatRailLoading = (h: H, count: number, columns: 3 | 4) =>
	StatRail(h, { columns, isBusy: true }).children(Arr.makeBy(count, () => StatRailItemSkeleton(h)))

const Stats = (h: H, state: ViewState, rows: ReadonlyArray<EventRow>, isCapped: boolean) => {
	const total = sum(rows)
	const top = Arr.reduce<EventRow, EventRow | undefined>(
		Arr.filter(rows, isCustomEvent),
		undefined,
		(best, row) => (best === undefined || row.persons > best.persons ? row : best),
	)
	return StatRail(h, { columns: 3 }).children(
		StatRailItem(h, {
			eyebrow: "Events",
			value: formatNumber(total),
			delta: isCapped ? undefined : deltaOf(state, total),
			subline: isCapped ? `across the top ${EVENTS_LIMIT} names` : undefined,
		}),
		StatRailItem(h, {
			eyebrow: "Event names",
			value: isCapped ? `${EVENTS_LIMIT}+` : formatNumber(rows.length),
			subline: kindSummary(rows),
		}),
		StatRailItem(h, {
			eyebrow: "Top custom event",
			value: top?.eventName ?? "–",
			valueClassName: "truncate font-mono text-lg",
			subline: Option.getOrUndefined(
				Option.map(
					Option.fromUndefinedOr(top),
					(top) =>
						`${formatNumber(top.persons)} ${pluralize(top.persons, "person", "people")}${
							isCapped ? ` · of the top ${EVENTS_LIMIT} names` : ""
						}`,
				),
			),
		}),
	)
}

/** Most people first, then most events. */
const mostReachedFirst = Order.combine(
	mostPeopleFirst,
	Order.flip(Order.mapInput(Order.Number, (row: EventRow) => row.count)),
)

const visibleRows = (state: ViewState, rows: ReadonlyArray<EventRow>): ReadonlyArray<EventRow> => {
	const query = Str.toLowerCase(Str.trim(state.eventsQuery))
	const ofKind = Arr.filter(rows, (row) =>
		state.eventsKind === "all"
			? true
			: state.eventsKind === "custom"
				? isCustomEvent(row)
				: row.kind === state.eventsKind,
	)
	const matching = Arr.filter(
		ofKind,
		(row) => query === "" || Str.includes(query)(Str.toLowerCase(row.eventName)),
	)
	return Arr.sort(matching, mostReachedFirst)
}

const isFiltered = (state: ViewState) => Str.trim(state.eventsQuery) !== "" || state.eventsKind !== "all"

/** The filter runs over the names the page holds, so an empty answer is not proof. */
const CappedFilterNote = (h: H) =>
	Typography(h, { size: "xs", tone: "muted", as: "p", className: "border-t px-4 py-2.5" }).children(
		`Filters the top ${EVENTS_LIMIT} names only. Narrow the time range or use the page's filters to reach the rest.`,
	)

const RowActions = (h: H, row: EventRow) =>
	HStack(h, { gap: "1", justify: "end" }).children(
		Button(h, { variant: "ghost", size: "xs" }, [Icon(h, "FilterIcon"), "Funnel"])
			.attrs({ "aria-label": `Build a funnel from ${row.eventName}` })
			.on(
				"click",
				ProductAnalyticsMessage.ClickedStartFunnel({
					step: { kind: "event", eventName: row.eventName },
				}),
			),
		Button(h, { variant: "ghost", size: "xs" }, [Icon(h, "BranchForkIcon"), "Paths"])
			.attrs({ "aria-label": `Paths from ${row.eventName}` })
			.on(
				"click",
				ProductAnalyticsMessage.ClickedStartPaths({
					anchor: { kind: "event", eventName: row.eventName },
				}),
			),
	)

const EventsTable = (h: H, state: ViewState, rows: ReadonlyArray<EventRow>) => {
	const shown = visibleRows(state, rows)
	const maxPersons = Num.ReducerMax.combineAll([1, ...Arr.map(rows, (row) => row.persons)])
	if (shown.length === 0)
		return FilteredEmpty(h, {
			noun: "events",
			onClear: ProductAnalyticsMessage.ClickedClearEventsFilters(),
		})
	return Table(h, { variant: "bare", size: "sm", ariaLabel: "Product events" }).children(
		TableHeader(h).children(
			TableRow(h).children(
				TableHead(h, ["Event"]),
				TableHead(h, ["Kind"]),
				TableHead(h, ["Events"], "text-right"),
				TableHead(h, ["Sessions"], "text-right"),
				TableHead(h, ["People"], "text-right"),
				TableHead(h, [Typography(h, { className: "sr-only" }).children("Actions")]),
			),
		),
		TableBody(h).children(
			Arr.map(shown, (row) => {
				const kind = kindOf(row)
				return TableRow(h)
					.key(`${row.kind}:${row.eventName}`)
					.children(
						TableCell(h, "max-w-80").children(
							Typography(h, { size: "xs", mono: true, truncate: true }).children(row.eventName),
						),
						TableCell(h).children(
							Badge(h, { variant: kind.variant, size: "sm" }).children(kind.label),
						),
						NumericTableCell(h).children(formatNumber(row.count)),
						NumericTableCell(h).children(formatNumber(row.sessions)),
						NumericTableCell(h).children(
							HStack(h, { gap: "2.5", justify: "end" }).children(
								formatNumber(row.persons),
								Meter(h, {
									value: row.persons,
									max: maxPersons,
									minVisible: 0.01,
									className: "w-24",
								}),
							),
						),
						TableCell(h, "w-px").children(RowActions(h, row)),
					)
			}),
		),
	)
}

const SendYourOwn = (h: H) =>
	HStack(h, { gap: "2", wrap: true, className: "border-t px-4 py-2.5" }).children(
		Typography(h, { size: "xs", tone: "muted", className: "flex-1" }).children(
			'Send your own with track("name", props) in the browser, POST /v1/events from a server, or a span attribute.',
		),
		DocsLink(h, docsUrl("productEventsApi"), "Event docs"),
	)

export const EventsTab = (h: H, state: ViewState) =>
	AsyncData.matchData(state.data.events, {
		onEmpty: () =>
			VStack(h, { gap: "4" }).children(
				StatRailLoading(h, 3, 3),
				Panel(h).children(TableSkeleton(h, { columns: 6, rows: 8 })),
			),
		onFailure: (failure) =>
			ErrorState(h, {
				failure,
				title: "Couldn't load product events",
				onRetry: ProductAnalyticsMessage.ClickedRetry({ slot: "events" }),
			}),
		onData: (answer) => {
			// The read asks for one name past EVENTS_LIMIT: if it came back, totals and the trend
			// would undercount, so the page says so instead.
			const isCapped = answer.length > EVENTS_LIMIT
			const rows = answer.slice(0, EVENTS_LIMIT)
			if (rows.length === 0 && hasPopulationFilter(state.search))
				return EmptyPanel(h, "No product events match these filters", [
					"Every filter except Site follows the session, so events without one, like those sent from a backend, are left out. Widen the time range or clear the filters.",
				])
			return rows.length === 0
				? EmptyPanel(h, "No product events in this window", [
						"Page views arrive with web analytics. Custom events come from track() in the browser SDK, POST /v1/events from a backend, or an annotated span.",
						HStack(h, { justify: "center", className: "mt-3" }).children(
							DocsLink(h, docsUrl("productEventsApi")),
						),
					])
				: VStack(h, { gap: "4" }).children(
						Stats(h, state, rows, isCapped),
						Panel(h).children(
							PanelHeader(h, {
								title: "All events",
								action: HStack(h, { gap: "2", wrap: true }).children(
									SegmentedSelect(h, {
										options: KIND_FILTERS,
										value: state.eventsKind,
										onChange: (kind) =>
											ProductAnalyticsMessage.PickedEventsKind({ kind }),
										size: "xs",
										ariaLabel: "Event kind",
									}),
									CompactSearchInput(h, {
										value: state.eventsQuery,
										placeholder: "Filter events…",
										ariaLabel: "Filter events",
										onInput: (value) =>
											ProductAnalyticsMessage.ChangedEventsQuery({ value }),
										onClear: ProductAnalyticsMessage.ChangedEventsQuery({ value: "" }),
										className: "w-full sm:w-48",
									}),
								),
							}),
							EventsTable(h, state, rows),
							isCapped && isFiltered(state) ? CappedFilterNote(h) : null,
							SendYourOwn(h),
						),
					)
		},
	})
