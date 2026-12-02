// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** `/product-analytics`' messages, and the Commands that answer with them. */
import { Command, UiSchema } from "@effect/ui"
import { FunnelKeyBy, FunnelStep, FunnelVariant, PathsAnchor, PathsDirection } from "@maple/query-model"
import * as Chart from "@maple/views/charts/chart"
import { RELOAD_SPIN } from "@maple/views/data/timing.helpers"
import { FilterSectionsMessage, ReadRememberedFilterSections } from "@maple/views/kit/filters/FilterSections"
import { Duration, Effect, Schema } from "effect"
import { ProductAnalyticsSearch } from "../../../route/search"
import { StepEdit, StepScope } from "../../kit/FunnelSteps"
import { TimeSearchPatch } from "../../kit/TimeRangePicker"
import { EventsTag, FunnelTag, PathsTag, PRODUCT_ANALYTICS_TAGS } from "../../queries/product-analytics"
import { EventKindFilter } from "./rows"

/** The panels a Try again refetches. */
export const RetrySlot = Schema.Literals(["events", "funnel", "funnelBreakdown", "paths"])
export type RetrySlot = typeof RetrySlot.Type

export const ProductAnalyticsMessage = UiSchema.TaggedEnum({
	/** The URL's search now: the drafts follow a definition this page did not write. */
	ReadRoute: { search: ProductAnalyticsSearch },
	ClickedReload: {},
	CompletedReloadSpin: { version: Schema.Number },
	ClickedResetTimeRange: {},
	ClickedRetry: { slot: RetrySlot },
	/** A rail option: `key` is any analytics filter; the page keeps its own (`FilterKey`). */
	ToggledFilter: { key: Schema.String, value: Schema.String },
	ChangedFilter: { key: Schema.String, value: Schema.UndefinedOr(Schema.String) },
	ClickedClearFilters: {},
	FailedFavicon: { host: Schema.String },
	ChangedEventsQuery: { value: Schema.String },
	PickedEventsKind: { kind: EventKindFilter },
	/** The empty list's Clear: the name filter and the kind both go. */
	ClickedClearEventsFilters: {},
	/** An Events row's Funnel: a new funnel starting at that event. */
	ClickedStartFunnel: { step: FunnelStep },
	/** An Events row's Paths, or a paths table's "Paths from here". */
	ClickedStartPaths: { anchor: PathsAnchor },
	ClickedSuggestedFunnel: { steps: Schema.Array(FunnelStep) },
	/** `isTyping`: a keystroke in a name, held back until typing pauses; anything picked runs now. */
	ChangedStep: { scope: StepScope, edit: StepEdit, isTyping: Schema.Boolean },
	/** The breakdown select: `""` clears it. */
	PickedBreakdown: { value: Schema.String },
	/** The Steps panel's "Filter by property": shows a filter line per event step, or clears them all. */
	ToggledStepFilters: {},
	/** Enter in a step's filter: run it now instead of waiting out the typing pause. */
	SubmittedStepFilter: {},
	/** A typed step value held still long enough to run. */
	PausedTyping: { version: Schema.Number },
	PickedKeyBy: { keyBy: FunnelKeyBy },
	PickedWindow: { seconds: Schema.Number },
	PickedVariant: { variant: FunnelVariant },
	PickedDirection: { direction: PathsDirection },
	PickedDepth: { depth: Schema.Number },
	PickedBranches: { branches: Schema.Number },
	PickedTimeRange: { patch: TimeSearchPatch },
	GotFilterSections: { message: FilterSectionsMessage },
	ReadRememberedSections: { remembered: Schema.Record(Schema.String, Schema.Boolean) },
	GotChartMessage: { message: Chart.Message },
	/** The filter rail's sheet below `lg` asked to close. */
	ClosedRailSheet: {},
})
export type ProductAnalyticsMessage = typeof ProductAnalyticsMessage.Type

/** Typing in a step holds the URL back this long, so a run waits for the name. */
const TYPING_PAUSE = Duration.millis(450)

export const WaitForTypingPause = Command.make(
	"productAnalytics/WaitForTypingPause",
	{ args: { version: Schema.Number } },
	({ version }) => Effect.as(Effect.sleep(TYPING_PAUSE), ProductAnalyticsMessage.PausedTyping({ version })),
)

/** How long Reload shows its spinner. */
export const CompleteReloadSpin = Command.make(
	"productAnalytics/CompleteReloadSpin",
	{ args: { version: Schema.Number } },
	({ version }) =>
		Effect.as(Effect.sleep(RELOAD_SPIN), ProductAnalyticsMessage.CompletedReloadSpin({ version })),
)

/** The rail's remembered section states, read on entry. */
export const ReadProductAnalyticsFilterSections = () =>
	ReadRememberedFilterSections.make({}).pipe(
		Command.map((remembered) => ProductAnalyticsMessage.ReadRememberedSections({ remembered })),
	)

/** Reload: every read of the page refetches. */
export class RefreshProductAnalytics extends Command.Service<RefreshProductAnalytics>()(
	"productAnalytics/Refresh",
	{ invalidates: () => [...PRODUCT_ANALYTICS_TAGS] },
) {
	static readonly layer = this.toLayer(() => Effect.void)
}

/** The tag of the reads behind a retried panel; a funnel's three reads share one. */
const tagOf = (slot: RetrySlot) => {
	switch (slot) {
		case "events":
			return EventsTag
		case "funnel":
		case "funnelBreakdown":
			return FunnelTag
		case "paths":
			return PathsTag
	}
}

/** Try again: the failed panel's reads refetch. */
export class RetryProductAnalytics extends Command.Service<RetryProductAnalytics>()(
	"productAnalytics/Retry",
	{ args: { slot: RetrySlot }, invalidates: ({ slot }) => [tagOf(slot)] },
) {
	static readonly layer = this.toLayer(() => Effect.void)
}
