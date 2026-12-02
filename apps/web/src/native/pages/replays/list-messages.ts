// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** `/replays`' messages, and the Commands that answer with them. */
import { Command, UiSchema } from "@effect/ui"
import { SessionTag } from "@maple/domain/query-engine"
import { RELOAD_SPIN, SEARCH_DEBOUNCE } from "@maple/views/data/timing"
import { FilterSectionsMessage, ReadRememberedFilterSections } from "@maple/views/kit/filters/FilterSections"
import { RangeHistogramEvent } from "@maple/views/kit/filters/RangeHistogram"
import { Duration, Effect, Schema } from "effect"
import { VirtualWindow } from "../../../page/replays/kit/virtualize"
import { ReplaysSearch } from "../../../route/search"
import { TimeSearchPatch } from "../../kit/TimeRangePicker"
import { ReplaysTag } from "../../queries/replays-list"

const Facet = Schema.Literals(["service", "browser", "country", "deviceType", "group", "page"])
const Range = Schema.Literals(["duration", "active"])
const Bound = Schema.UndefinedOr(Schema.Number)

export const ReplaysListMessage = UiSchema.TaggedEnum({
	/** The URL's search now (Back, a shared link): inputs keyed on a changed value resync. */
	ReadRoute: { search: ReplaysSearch },
	ReachedListEnd: {},
	ChangedVirtualWindow: { window: VirtualWindow },
	ClickedLoadMore: {},
	ClickedReload: {},
	CompletedReloadSpin: { version: Schema.Number },
	ClickedResetTimeRange: {},
	PickedTimeRange: { patch: TimeSearchPatch },
	ClickedRetryList: {},
	ChangedQuery: { value: Schema.String },
	CompletedQueryDebounce: { generation: Schema.Number },
	ClickedClearQuery: {},
	ToggledErrorsOnly: {},
	ToggledEngagedOnly: {},
	ToggledTag: { tag: Schema.String },
	ToggledFacetOption: { facet: Facet, name: Schema.String },
	ChangedRangeDraft: { range: Range, min: Schema.String, max: Schema.String },
	CompletedDraftDebounce: { version: Schema.Number },
	CommittedRangeDraft: { range: Range },
	AppliedRange: { range: Range, min: Bound, max: Bound },
	GotHistogramEvent: { range: Range, event: RangeHistogramEvent },
	ChangedUserText: { value: Schema.String },
	ChangedUserIdText: { value: Schema.String },
	SubmittedUser: {},
	SubmittedUserId: {},
	ClickedClearUser: {},
	ClickedClearUserId: {},
	ClickedClearVisitor: {},
	ClickedClearGroupId: {},
	ClickedClearSidebarFilters: {},
	ClickedClearFilters: {},
	ClickedSession: { sessionId: Schema.String, startTime: Schema.String },
	ToggledRun: { key: Schema.String },
	ClickedRowTag: { tag: SessionTag },
	ClickedRowGroup: { group: Schema.String },
	GotFilterSections: { message: FilterSectionsMessage },
	ReadRememberedSections: { remembered: Schema.Record(Schema.String, Schema.Boolean) },
	/** The filter rail's sheet below `lg` asked to close. */
	ClosedRailSheet: {},
})
export type ReplaysListMessage = typeof ReplaysListMessage.Type

/** The toolbar search's debounce. */
export const DebounceReplaysQuery = Command.make(
	"replays/DebounceQuery",
	{ args: { generation: Schema.Number } },
	({ generation }) =>
		Effect.as(Effect.sleep(SEARCH_DEBOUNCE), ReplaysListMessage.CompletedQueryDebounce({ generation })),
)

/** The range filters' 400 ms pause before typed values commit. */
export const DebounceReplaysDraft = Command.make(
	"replays/DebounceRangeDraft",
	{ args: { version: Schema.Number } },
	({ version }) =>
		Effect.as(Effect.sleep(Duration.millis(400)), ReplaysListMessage.CompletedDraftDebounce({ version })),
)

/** How long Reload shows its spinner. */
export const CompleteReplaysReloadSpin = Command.make(
	"replays/CompleteReloadSpin",
	{ args: { version: Schema.Number } },
	({ version }) =>
		Effect.as(Effect.sleep(RELOAD_SPIN), ReplaysListMessage.CompletedReloadSpin({ version })),
)

/** The rail's remembered section states, read on entry. */
export const ReadReplaysFilterSections = () =>
	ReadRememberedFilterSections.make({}).pipe(
		Command.map((remembered) => ReplaysListMessage.ReadRememberedSections({ remembered })),
	)

/** Try again and Reload: every list read refetches. */
export class RefreshReplays extends Command.Service<RefreshReplays>()("replays/Refresh", {
	invalidates: () => [ReplaysTag],
}) {
	static readonly layer = this.toLayer(() => Effect.void)
}
