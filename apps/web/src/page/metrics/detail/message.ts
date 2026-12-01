import { ChartEnvMessages } from "@maple/views/charts/chart-env"
import { RequestMode } from "@maple/views/data/keyed"
import { Schema } from "effect"
import { MetricExemplarRow } from "@maple/domain/http"
import * as AddToDashboard from "./add-to-dashboard"
import { CaretMessage } from "./where-editor"
import { defineMessageUnion } from "foldkit/message"
import * as Chart from "@maple/views/charts/chart"
import { LoadFailure } from "@maple/views/data/load-failure"
import { TimeWindow } from "../../../data/time-range"
import * as Combobox from "@maple/views/ui/combobox"
import * as CopyButton from "@maple/views/ui/copy-button"
import * as Select from "@maple/views/ui/select"
import { MetricRow } from "../../../native/pages/metrics/shared"
import * as SavedViews from "../../kit/saved-views"
import * as TimeRangePicker from "../../kit/time-range-picker"
import {
	AttributeKeyRow,
	AutocompleteLookup,
	BreakdownRow,
	MetricDistribution,
	TimeseriesRows,
} from "./model"
import { LookupNames } from "../../kit/autocomplete-lookups"

const result = <A extends Schema.Top>(schema: A) => ({
	key: Schema.String,
	result: Schema.Result(schema, LoadFailure),
})

export const Message = defineMessageUnion({
	CompletedResolveWindow: { window: TimeWindow, nowMs: Schema.Number, mode: RequestMode },
	CompletedFetchCatalog: result(Schema.Array(MetricRow)),
	CompletedFetchAutocomplete: { lookup: AutocompleteLookup, ...result(LookupNames) },
	CompletedFetchAttributeKeys: result(Schema.Array(AttributeKeyRow)),
	CompletedFetchTimeseries: result(TimeseriesRows),
	CompletedFetchBreakdown: result(Schema.Array(BreakdownRow)),
	CompletedFetchExemplars: result(Schema.Array(MetricExemplarRow)),
	CompletedFetchDistribution: result(MetricDistribution),
	CompletedFetchCellExemplars: result(Schema.Array(MetricExemplarRow)),
	/** A histogram's chart: its aggregation's line, or the bucket heatmap. */
	ChangedChartDisplay: { display: Schema.Literals(["line", "distribution"]) },
	ClearedCellSelection: {},
	ClickedExemplar: { traceId: Schema.String, spanId: Schema.String },
	GotDistributionChartMessage: { message: Chart.Message },
	ChangedWhereInput: { value: Schema.String },
	PressedWhereEnter: {},
	GotCaretMessage: { message: CaretMessage },
	MovedWhereSuggestion: { step: Schema.Number },
	DismissedWhereSuggestions: {},
	AppliedWhereSuggestion: { index: Schema.Number },
	PressedWhereTab: {},
	PressedWhereEnterOnList: {},
	CompletedPlaceWhereCaret: {},
	CompletedFetchAttributeValues: result(Schema.Array(Schema.String)),
	CompletedWhereDebounce: { generation: Schema.Number },
	ChangedStepInput: { value: Schema.String },
	CommittedStepInput: {},
	ClickedBreakdownValue: { groupBy: Schema.String, value: Schema.String },
	ClickedCreateAlert: {},
	BuiltAlertLink: { url: Schema.String },
	ClickedAddToDashboard: {},
	GotAddToDashboardMessage: { message: AddToDashboard.Message },
	ClickedCopyLink: {},
	ReadLocationHref: { href: Schema.String },
	...ChartEnvMessages,
	ClickedReload: {},
	/** The chart's failure card: asks again for the failed content reads only, no Reload spin. */
	ClickedRetryChart: {},
	CompletedReloadSpin: { version: Schema.Number },
	ClickedResetTimeRange: {},
	GotAggregationSelectMessage: { message: Select.Message },
	GotGroupByComboboxMessage: { message: Combobox.Message },
	GotBreakdownComboboxMessage: { message: Combobox.Message },
	GotCopyLinkMessage: { message: CopyButton.Message },
	GotCopyPromqlMessage: { message: CopyButton.Message },
	GotChartMessage: { message: Chart.Message },
	GotTimePickerMessage: { message: TimeRangePicker.Message },
	GotSavedViewsMessage: { message: SavedViews.Message },
})
export type Message = typeof Message.Type
