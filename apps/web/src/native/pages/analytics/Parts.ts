// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// What the web analytics views read: the page's own state beside each read as the Foldkit page's
// Keyed slot held it, so the views carry over from the Foldkit page.
import type { Html } from "@effect/ui/html"
import type {
	SearchConsoleIntegrationStatus,
	SearchConsoleLandingPage,
	SearchConsoleOverview,
	SearchConsolePoint,
	SearchConsoleQueryRow,
	SearchConsoleSortKey,
} from "@maple/domain/http"
import type * as Chart from "@maple/views/charts/chart"
import type { ThemeColors } from "@maple/views/charts/theme-colors"
import type { Keyed } from "@maple/views/data/keyed"
import type { LoadFailure } from "@maple/views/data/load-failure"
import type { SignalPresenceData } from "@maple/views/data/signal-presence"
import type { FilterSectionsModel } from "@maple/views/kit/filters/FilterSections"
import type { Breakdowns } from "../../kit/AnalyticsFilterRail"
import type { AnalyticsWindow } from "../../queries/analytics"
import type { AnalyticsMessage } from "./messages"
import { type Search, searchSortOf as sortOf, showsOverviewContent as showsOverview } from "./reads"
import type {
	AiCrawlers,
	AiReferralPoint,
	AnalyticsEvent,
	AnalyticsPage,
	Live,
	PageviewsPoint,
	PanelState,
	SearchSort,
	SearchTable,
	Summary,
	TimeseriesPoint,
	TraceSample,
} from "./rows"

export type H = Html.H<AnalyticsMessage>

/** A read as the views take it: its data; `key` is always `null` here (the views only read `data`). */
export type Slot<A> = Keyed<A, LoadFailure>

export type Model = Readonly<{
	search: Search
	window: AnalyticsWindow | null
	nowMs: number
	breakdowns: Slot<Breakdowns>
	events: Slot<ReadonlyArray<typeof AnalyticsEvent.Type>>
	live: Slot<typeof Live.Type>
	summary: Slot<Summary>
	mix: Slot<Summary>
	/** The mix read is the summary's own (the filter is already every agent). */
	mixIsSummary: boolean
	timeseries: Slot<ReadonlyArray<typeof TimeseriesPoint.Type>>
	pageviews: Slot<ReadonlyArray<typeof PageviewsPoint.Type>>
	pages: Slot<ReadonlyArray<typeof AnalyticsPage.Type>>
	previousSummary: Slot<Summary>
	previousPageviews: Slot<ReadonlyArray<typeof PageviewsPoint.Type>>
	aiReferrals: Slot<ReadonlyArray<typeof AiReferralPoint.Type>>
	previousAiReferrals: Slot<ReadonlyArray<typeof AiReferralPoint.Type>>
	aiCrawlers: Slot<AiCrawlers>
	traceSamples: Slot<ReadonlyArray<typeof TraceSample.Type>>
	searchStatus: Slot<SearchConsoleIntegrationStatus>
	searchOverview: Slot<SearchConsoleOverview>
	searchTimeseries: Slot<ReadonlyArray<typeof SearchConsolePoint.Type>>
	searchQueries: Slot<ReadonlyArray<typeof SearchConsoleQueryRow.Type>>
	searchLanding: Slot<ReadonlyArray<SearchConsoleLandingPage>>
	searchSorts: Readonly<Record<string, SearchSort>>
	searchMetric: SearchConsoleSortKey | null
	presence: SignalPresenceData
	pickedMetric: string | null
	panels: Readonly<Record<string, PanelState>>
	expandedPanel: string | null
	failedFavicons: ReadonlyArray<string>
	filterSections: FilterSectionsModel
	chart: Chart.Model
	/** `null` until the theme's colours are read: the charts wait for them. */
	themeColors: ThemeColors | null
	isReloading: boolean
}>

/** The expand dialog's id: its title and description are named after it. */
export const EXPAND_DIALOG_ID = "analytics-expand-dialog"

const defaultPanel: PanelState = { pickedTab: null, query: "", sortKey: null, sortDir: "desc" }
/** Cards whose first sort is read as the breakdowns land: by sessions, unless their views were already in. */
const SEEDED_PANELS: ReadonlyArray<string> = ["content", "events"]
export const panelOf = (model: Pick<Model, "panels">, panel: string): PanelState =>
	model.panels[panel] ??
	(SEEDED_PANELS.includes(panel) ? { ...defaultPanel, sortKey: "count" } : defaultPanel)

export const searchSortOf = (model: Pick<Model, "searchSorts">, table: SearchTable): SearchSort =>
	sortOf(model.searchSorts, table)

export const showsOverviewContent = (model: Pick<Model, "search" | "presence">): boolean =>
	showsOverview(model.search, model.presence)

/** The Search tab's reads that need the status's property. */
export const SEARCH_DATA_SLOTS = [
	"searchOverview",
	"searchTimeseries",
	"searchQueries",
	"searchLanding",
] as const
