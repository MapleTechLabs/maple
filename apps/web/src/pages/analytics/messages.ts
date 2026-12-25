/** `/analytics`' messages, and the Commands that answer with them. */
import { Command, UiSchema } from "effect/ui"
import { SearchConsoleSortKey } from "@maple/domain/http"
import * as Chart from "@maple/views/charts/chart"
import { RELOAD_SPIN } from "@maple/views/data/timing.helpers"
import { FilterSectionsMessage, ReadRememberedFilterSections } from "@maple/views/kit/filters/FilterSections"
import { Array as Arr, Effect, Schema } from "effect"
import { AnalyticsSearch } from "../../route/search"
import { SortDir } from "../../kit/table-sort"
import { TimeSearchPatch } from "../../kit/TimeRangePicker"
import { ANALYTICS_TAGS, AnalyticsSlot } from "../../queries/analytics"
import { SearchSortKey, SearchTable } from "./rows"

/** An `AnalyticsFilterKey`. */
export const FilterKey = Schema.Literals([
	"host",
	"pagePath",
	"referrerHost",
	"country",
	"deviceType",
	"browserName",
	"osName",
	"language",
	"utmSource",
	"utmMedium",
	"utmCampaign",
	"visitorType",
	"traffic",
	"eventName",
])
export type FilterKey = typeof FilterKey.Type

const PanelSortKey = Schema.Literals(["name", "count", "views"])

export const AnalyticsMessage = UiSchema.TaggedEnum({
	/** The URL's search now: a tab change drops the other tab's card state. */
	ReadRoute: { search: AnalyticsSearch },
	/** The breakdowns answered: each card's first sort is read once, as it mounts. */
	SettledBreakdowns: {},
	TickedLivePoll: {},
	/** The Search tab re-reads the status while a property runs its first import. */
	TickedSearchImportPoll: {},
	ClickedReload: {},
	CompletedReloadSpin: { version: Schema.Number },
	ClickedResetTimeRange: {},
	ClickedRetrySummary: {},
	ClickedRetryTrend: {},
	ClickedRetryBreakdowns: {},
	ClickedRetryPages: {},
	/** The one page block shown when summary and breakdowns fail the same way: retries both. */
	ClickedRetrySummaryAndBreakdowns: {},
	ClickedRetryAiReferrals: {},
	ClickedRetryAiCrawlers: {},
	/** The Search tab rail's events read. */
	ClickedRetryEvents: {},
	ClickedRetryTraceSamples: {},
	/** Any failed Search tab read, the status included. */
	ClickedRetrySearch: {},
	PickedSearchSite: { siteUrl: Schema.String },
	/** An empty Search window's way out: the last month. */
	ClickedWidenSearchRange: {},
	ClickedSearchSort: { table: SearchTable, key: SearchSortKey },
	PickedSearchMetric: { metric: SearchConsoleSortKey },
	/** A sidebar option or a breakdown row: the value toggles in or out of the URL. */
	/** `host` is the site a page row belongs to, set when the list mixes several sites. */
	ToggledFilter: { key: FilterKey, value: Schema.String, host: Schema.optionalKey(Schema.String) },
	/** A sidebar section picked a single value (or cleared it). */
	ChangedFilter: { key: FilterKey, value: Schema.UndefinedOr(Schema.String) },
	ToggledTraffic: { which: Schema.Literals(["humans", "bots"]), isOn: Schema.Boolean },
	ClickedClearFilters: {},
	PickedMetric: { metric: Schema.String },
	PickedPanelTab: { panel: Schema.String, index: Schema.Number },
	ChangedPanelQuery: { panel: Schema.String, value: Schema.String },
	/** `current` is the column sorted now, the panel's default until someone clicks. */
	ClickedPanelSort: {
		panel: Schema.String,
		key: PanelSortKey,
		current: Schema.Struct({ key: PanelSortKey, dir: SortDir }),
	},
	ClickedExpandPanel: { panel: Schema.String },
	ClickedExpandedRow: { key: FilterKey, value: Schema.String, host: Schema.optionalKey(Schema.String) },
	/** The expand dialog asked to close (Escape, the backdrop, its close button). */
	ClosedExpandDialog: {},
	ClosedRailSheet: {},
	FailedFavicon: { host: Schema.String },
	PickedTimeRange: { patch: TimeSearchPatch },
	GotFilterSections: { message: FilterSectionsMessage },
	ReadRememberedSections: { remembered: Schema.Record(Schema.String, Schema.Boolean) },
	GotChartMessage: { message: Chart.Message },
})
export type AnalyticsMessage = typeof AnalyticsMessage.Type

/** How long Reload shows its spinner. */
export const CompleteReloadSpin = Command.make(
	"analytics/CompleteReloadSpin",
	{ args: { version: Schema.Number } },
	({ version }) => Effect.as(Effect.sleep(RELOAD_SPIN), AnalyticsMessage.CompletedReloadSpin({ version })),
)

/** The rail's remembered section states, read on entry. */
export const ReadAnalyticsFilterSections = () =>
	ReadRememberedFilterSections.make({}).pipe(
		Command.map((remembered) => AnalyticsMessage.ReadRememberedSections({ remembered })),
	)

/** The rail's own reads, which the header's Reload leaves alone (a new window still refetches them). */
const RAIL_SLOTS: ReadonlyArray<AnalyticsSlot> = ["breakdowns", "events"]

/** Reload: every read of the page but the rail's refetches. */
export class RefreshAnalytics extends Command.Service<RefreshAnalytics>()("analytics/Refresh", {
	invalidates: () =>
		Arr.map(
			Arr.filter(AnalyticsSlot.literals, (slot) => !Arr.contains(RAIL_SLOTS, slot)),
			(slot) => ANALYTICS_TAGS[slot],
		),
}) {
	static readonly layer = this.toLayer(() => Effect.void)
}

/** Try again (and the polls): the named slots' reads refetch. */
export class RefetchAnalytics extends Command.Service<RefetchAnalytics>()("analytics/Refetch", {
	args: { slots: Schema.Array(AnalyticsSlot) },
	invalidates: ({ slots }) => Arr.map(slots, (slot) => ANALYTICS_TAGS[slot]),
}) {
	static readonly layer = this.toLayer(() => Effect.void)
}
