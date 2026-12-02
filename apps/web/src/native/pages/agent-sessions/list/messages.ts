// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** `/agent-sessions`' props, Model and messages, and the Commands that answer with them. */
import { Command, UiSchema } from "@effect/ui"
import { AiSessionSortKey } from "@maple/domain/http"
import { RELOAD_SPIN, SEARCH_DEBOUNCE } from "@maple/views/data/timing"
import {
	FilterSectionsMessage,
	FilterSectionsModel,
	ReadRememberedFilterSections,
} from "@maple/views/kit/filters/FilterSections"
import { RangeHistogramEvent } from "@maple/views/kit/filters/RangeHistogram"
import { Duration, Effect, Schema } from "effect"
import { VirtualWindow } from "../../../../page/agent-sessions/kit/virtualize"
import { ListFacet } from "../../../../page/agent-sessions/list/message"
import { RangeKey } from "../../../../page/agent-sessions/list/model"
import { AgentSessionsSearch } from "../../../../route/search"
import { nativePageProps } from "../../../context"

export const ListProps = nativePageProps({ search: AgentSessionsSearch })
export type ListProps = typeof ListProps.Type
export type Search = typeof AgentSessionsSearch.Type

const Draft = Schema.Struct({ min: Schema.String, max: Schema.String })
const Bound = Schema.UndefinedOr(Schema.Number)

export const ListModel = Schema.Struct({
	/** The search the inputs below were last synced to, so a new URL resyncs only what changed. */
	syncedSearch: AgentSessionsSearch,
	/** The toolbar search: what is typed, the debounce run that may commit it, the last value sent. */
	searchInput: Schema.String,
	searchVersion: Schema.Number,
	lastSentQuery: Schema.String,
	rangeDrafts: Schema.Record(Schema.String, Draft),
	rangeDraftVersion: Schema.Number,
	histogramHover: Schema.Record(Schema.String, Schema.Number),
	/** The bar a held press on a histogram went down on, by range: the drag preview's anchor. */
	histogramDrag: Schema.Record(Schema.String, Schema.Number),
	filterSections: FilterSectionsModel,
	/** The loaded table is on screen: its rows' details read follows. */
	hasPaintedTable: Schema.Boolean,
	/** The rows the table's virtualizer has mounted. */
	listWindow: VirtualWindow,
	refreshVersion: Schema.Number,
	isReloading: Schema.Boolean,
})
export type ListModel = typeof ListModel.Type

export const ListMessage = UiSchema.TaggedEnum({
	/** The URL's search now (Back, a shared link): inputs keyed on a changed value resync. */
	ReadRoute: { search: AgentSessionsSearch },
	PaintedTable: {},
	ChangedListWindow: { window: VirtualWindow },
	ReachedListEnd: {},
	ClickedReload: {},
	CompletedReloadSpin: { version: Schema.Number },
	ChangedSearchInput: { value: Schema.String },
	ElapsedSearchDebounce: { version: Schema.Number },
	ToggledErrorsOnly: {},
	ClickedSort: { key: AiSessionSortKey },
	ClickedSessionRow: { url: Schema.String },
	ClickedClearFilters: {},
	ClickedClearAllFilters: {},
	ToggledFacetOption: { facet: ListFacet, name: Schema.String },
	/** An evaluation option (`evaluationOptionKey`): selects it, or clears it when it is the current one. */
	ToggledEvaluation: { key: Schema.String },
	ToggledGrouped: {},
	ChangedRangeDraft: { range: RangeKey, min: Schema.String, max: Schema.String },
	ElapsedRangeDebounce: { range: RangeKey, version: Schema.Number },
	CommittedRangeDraft: { range: RangeKey },
	AppliedRange: { range: RangeKey, min: Bound, max: Bound },
	GotHistogramEvent: { range: RangeKey, event: RangeHistogramEvent },
	GotFilterSections: { message: FilterSectionsMessage },
	ReadRememberedSections: { remembered: Schema.Record(Schema.String, Schema.Boolean) },
	ClosedRailSheet: {},
})
export type ListMessage = typeof ListMessage.Type

export const DebounceSessionsSearch = Command.make(
	"agent-sessions/DebounceSearch",
	{ args: { version: Schema.Number } },
	({ version }) => Effect.as(Effect.sleep(SEARCH_DEBOUNCE), ListMessage.ElapsedSearchDebounce({ version })),
)

export const DebounceSessionsRange = Command.make(
	"agent-sessions/DebounceRange",
	{ args: { range: RangeKey, version: Schema.Number } },
	({ range, version }) =>
		Effect.as(Effect.sleep(Duration.millis(400)), ListMessage.ElapsedRangeDebounce({ range, version })),
)

export const CompleteSessionsReloadSpin = Command.make(
	"agent-sessions/CompleteReloadSpin",
	{ args: { version: Schema.Number } },
	({ version }) => Effect.as(Effect.sleep(RELOAD_SPIN), ListMessage.CompletedReloadSpin({ version })),
)

/** The rail's remembered open sections, read on entry. */
export const ReadSessionsFilterSections = () =>
	ReadRememberedFilterSections.make({}).pipe(
		Command.map((remembered) => ListMessage.ReadRememberedSections({ remembered })),
	)
