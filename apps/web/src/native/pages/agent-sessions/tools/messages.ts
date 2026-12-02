// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The Tools tab's props and messages. */
import { UiSchema } from "@effect/ui"
import * as Chart from "@maple/views/charts/chart"
import { Schema } from "effect"
import { SortState } from "../../../../page/kit/table-sort"
import { ToolMetric, ToolPercentile } from "../../../../page/kit/tools/model"
import { FacetKey } from "../../../../page/kit/tools/toolbar"
import { AgentSessionToolsSearch } from "../../../../route/search"
import { nativePageProps } from "../../../context"
import { TimeMessages } from "../Parts"

export const ToolsProps = nativePageProps({ search: AgentSessionToolsSearch })
export type ToolsProps = typeof ToolsProps.Type
export type Search = typeof AgentSessionToolsSearch.Type

export const ToolsMessage = UiSchema.TaggedEnum({
	...TimeMessages,
	ChangedSearchInput: { value: Schema.String },
	CompletedSearchDebounce: { version: Schema.Number },
	ToggledFailingOnly: {},
	ClickedMetric: { metric: ToolMetric },
	RemovedScopeChip: { kind: Schema.Literals(["tool", "model"]) },
	ClickedClearScope: {},
	ClickedTableSort: { key: Schema.String },
	PickedFacet: { facet: FacetKey, value: Schema.UndefinedOr(Schema.String) },
	ClickedPercentile: { percentile: ToolPercentile, index: Schema.Number },
	ArrowedPercentile: { index: Schema.Number },
	CompletedFocusToggle: {},
	GotChartMessage: { message: Chart.Message },
	/** The table sparks: no focus or tooltip to keep. */
	GotSparkMessage: {},
	/** The URL's search box now: a search from outside the box replaces what is typed. */
	ReadRouteQuery: { q: Schema.String },
})
export type ToolsMessage = typeof ToolsMessage.Type

export const ToolsModel = Schema.Struct({
	/** The tool search: what is typed, the debounce run that may still commit it, the last query sent. */
	searchInput: Schema.String,
	searchVersion: Schema.Number,
	lastSentQuery: Schema.String,
	/** The URL's query when last read. */
	routeQuery: Schema.String,
	/** Reload's count: the window re-reads up to now on each. */
	refreshVersion: Schema.Number,
	isReloading: Schema.Boolean,
	/** The table's client-side sort (calls descending). */
	tableSort: SortState,
	/** The scope chart's crosshair and tooltip. */
	chart: Chart.Model,
	percentileHighlight: Schema.Number,
})

export type ToolsModel = typeof ToolsModel.Type
