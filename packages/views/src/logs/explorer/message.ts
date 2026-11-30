import { Schema } from "effect"
import { defineMessageUnion } from "foldkit/message"
import * as Chart from "../../charts/chart"
import { ChartEnvMessages } from "../../charts/chart-env"
import { LoadFailure } from "../../data/load-failure"
import * as FilterSections from "../../ui/filters/filter-sections"
import * as LogsStream from "../../ui/logs/logs-stream"
import { Density } from "../../ui/logs/viewer"
import * as Popover from "../../ui/popover"
import * as ToggleGroup from "../../ui/toggle-group"
import * as Tooltip from "../../ui/tooltip"
import * as LogDetail from "../log-sheet"
import {
	LogAttributeKey,
	LogFacets,
	LogPattern,
	LogPatterns,
	LogsSearchPage,
	LogVolumeBucket,
} from "../log-source"
import { Facet } from "./query"

const result = <A extends Schema.Top>(schema: A) => ({
	key: Schema.String,
	result: Schema.Result(schema, LoadFailure),
})

export const Message = defineMessageUnion({
	CompletedReadSource: { hasPatterns: Schema.Boolean },
	CompletedFetchFirstPage: result(LogsSearchPage),
	CompletedFetchNextPage: { generation: Schema.Number, ...result(LogsSearchPage) },
	CompletedFetchFacets: result(LogFacets),
	CompletedFetchVolume: result(Schema.Array(LogVolumeBucket)),
	CompletedFetchAttributeKeys: result(Schema.Array(LogAttributeKey)),
	CompletedFetchPatterns: result(LogPatterns),
	CompletedReadPreferences: { wrap: Schema.Boolean, density: Density, locale: Schema.String },
	CompletedSavePreference: {},
	...ChartEnvMessages,
	/** The filter sidebar mounted (inline, or in a drawer on small screens): its facets read goes out. */
	MountedFilterRail: {},
	/** "Try again" on the stream's or the patterns' error panel. */
	ClickedRetry: {},
	/** "Try again" under the stream, after a later page failed. */
	ClickedRetryNextPage: {},
	ClickedRetryFacets: {},
	ToggledFacetOption: { facet: Facet, name: Schema.String },
	ClickedOnlyFacetOption: { facet: Facet, name: Schema.String },
	ClickedExcludeFacetOption: { facet: Facet, name: Schema.String },
	ClickedClearAllFilters: {},
	RemovedFilterChip: { chipId: Schema.String },
	ClickedClearFilterChips: {},
	ChangedSearchText: { text: Schema.String },
	ElapsedSearchDebounce: { generation: Schema.Number },
	ClickedWrap: {},
	ClickedDensity: {},
	ClickedClearNamespacePin: {},
	ToggledColumn: { key: Schema.String },
	ClickedPattern: { pattern: LogPattern },
	GotStreamMessage: { message: LogsStream.Message },
	GotFilterSectionsMessage: { message: FilterSections.Message },
	GotToolbarTooltipMessage: { message: Tooltip.Message },
	GotColumnsPopoverMessage: { message: Popover.Message },
	GotSearchHelpMessage: { message: Popover.Message },
	GotModeToggleMessage: { message: ToggleGroup.Message },
	GotDetailMessage: { message: LogDetail.Message },
	GotVolumeChartMessage: { message: Chart.Message },
	PressedVolumeChart: {},
	ReleasedVolumeChart: {},
	LeftVolumeChart: {},
})
export type Message = typeof Message.Type
