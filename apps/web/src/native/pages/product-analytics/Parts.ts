// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** What the three tabs share: their state, control bar, empty panel and the step inputs' suggestions. */
import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import type { RailSheets } from "../../kit/DashboardPage"
import type { FunnelKeyBy } from "@maple/query-model"
import { pluralize } from "@maple/ui/lib/format"
import type * as Chart from "@maple/views/charts/chart"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "@maple/views/kit/Empty"
import type { FilterSectionsModel } from "@maple/views/kit/filters/FilterSections"
import { Panel } from "@maple/views/kit/Panel"
import { SegmentedSelect } from "@maple/views/kit/SegmentedSelect"
import { HStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import { Array as Arr, Option, Order } from "effect"
import * as AsyncData from "@maple/views/data/async-data"
import type { StepDraft, StepSuggestion } from "../../kit/FunnelSteps"
import type { Search } from "./definition"
import type { ProductAnalyticsMessage } from "./messages"
import type {
	AttributeKeyRow,
	Breakdowns,
	EventKindFilter,
	EventRow,
	FunnelGroupRow,
	FunnelRow,
	PageRow,
	PathsRow,
} from "./rows"

export type H = Html.H<ProductAnalyticsMessage>

type Read<A> = AsyncData.AsyncData<A, LoadFailure>

/** Every read the page shows, as the Foldkit page held it: none yet, refreshing, failed or answered. */
export type PageData = Readonly<{
	breakdowns: Read<Breakdowns>
	events: Read<ReadonlyArray<EventRow>>
	previousEvents: Read<ReadonlyArray<EventRow>>
	funnel: Read<ReadonlyArray<FunnelRow>>
	previousFunnel: Read<ReadonlyArray<FunnelRow>>
	funnelBreakdown: Read<ReadonlyArray<FunnelGroupRow>>
	attributeKeys: Read<ReadonlyArray<AttributeKeyRow>>
	userPropertyKeys: Read<ReadonlyArray<AttributeKeyRow>>
	groupPropertyKeys: Read<ReadonlyArray<AttributeKeyRow>>
	pages: Read<ReadonlyArray<PageRow>>
	paths: Read<ReadonlyArray<PathsRow>>
}>

/** What the tabs draw from: the URL, what is being edited, and the reads. */
export type ViewState = Readonly<{
	search: Search
	steps: ReadonlyArray<StepDraft>
	anchor: StepDraft
	showsStepFilters: boolean
	/** Bumped when the drafts are replaced from outside: the name inputs start again. */
	draftsVersion: number
	eventsQuery: string
	eventsKind: EventKindFilter
	failedFavicons: ReadonlyArray<string>
	filterSections: FilterSectionsModel
	chart: Chart.Model
	isReloading: boolean
	data: PageData
	/** Below `lg` the rail is a sheet; absent, it draws inline. */
	rails?: RailSheets<ProductAnalyticsMessage> | undefined
}>

/** A labelled segmented control in a tab's control bar. */
export const LabelledSegment = <T extends string>(
	h: H,
	options: Readonly<{
		label: string
		value: T
		options: ReadonlyArray<{ value: T; label: string }>
		onChange: (value: T) => ProductAnalyticsMessage
	}>,
	extra?: View.Content<ProductAnalyticsMessage>,
) =>
	HStack(h, { gap: "2" }).children(
		Typography(h, { size: "xs", tone: "muted", className: "shrink-0" }).children(options.label),
		SegmentedSelect(h, {
			options: options.options,
			value: options.value,
			onChange: options.onChange,
			size: "xs",
			ariaLabel: options.label,
		}),
		extra,
	)

/** The ruled row of controls under an editor. */
export const ControlsBar = (h: H) =>
	HStack(h, { wrap: true, className: "gap-x-5 gap-y-2 border-t px-3 py-2.5" })

/** A panel holding one empty state: a title and what to do about it. */
export const EmptyPanel = <const C extends View.Children<ProductAnalyticsMessage>>(
	h: H,
	title: string,
	description: C,
) =>
	Panel(h).children(
		Empty(h).children(
			EmptyHeader(h).children(EmptyTitle(h).children(title), EmptyDescription(h).children(description)),
		),
	)

const eventRowsOf = (state: ViewState): ReadonlyArray<EventRow> =>
	Option.getOrElse(AsyncData.getData(state.data.events), () => [])

/** Events by the people who sent them, most first. */
export const mostPeopleFirst = Order.flip(Order.mapInput(Order.Number, (row: EventRow) => row.persons))

/** The window's event names, most reached first, for the step inputs. */
export const eventSuggestions = (state: ViewState): ReadonlyArray<StepSuggestion> =>
	Arr.map(Arr.sort(eventRowsOf(state), mostPeopleFirst), (row) => ({
		name: row.eventName,
		count: row.persons,
	}))

/** The window's viewed pages, most viewed first; the rail's entry pages until that read answers. */
export const pageSuggestions = (state: ViewState): ReadonlyArray<StepSuggestion> =>
	Option.match(AsyncData.getData(state.data.pages), {
		onSome: (rows) => Arr.map(rows, (row) => ({ name: row.pagePath, count: row.pageViews })),
		onNone: () =>
			Option.getOrElse(
				Option.map(AsyncData.getData(state.data.breakdowns), (breakdowns) => breakdowns.entryPaths),
				() => [],
			),
	})

/** What a funnel or path counts, as people read it: "1 person", "12 sessions". */
export const countNoun = (keyBy: FunnelKeyBy, count: number): string => {
	switch (keyBy) {
		case "person":
			return pluralize(count, "person", "people")
		case "visitor":
			return pluralize(count, "visitor")
		case "user":
			return pluralize(count, "user")
		case "group":
			return pluralize(count, "group")
		case "session":
			return pluralize(count, "session")
	}
}

/** A table column header for the same count. */
export const countHeader = (keyBy: FunnelKeyBy): string =>
	({ person: "People", visitor: "Visitors", user: "Users", group: "Groups", session: "Sessions" })[keyBy]
