import { RequestMode } from "@maple/views/data/keyed"
import { Schema } from "effect"
import { defineMessageUnion } from "foldkit/message"
import * as LogsExplorer from "@maple/views/logs/explorer"
import { LoadFailure } from "@maple/views/data/load-failure"
import { SignalPresences } from "@maple/views/data/signal-presence"
import * as Dialog from "@maple/views/ui/dialog"
import * as Menu from "@maple/views/ui/menu"
import { TimeWindow } from "../../../data/time-range"
import { LookupNames } from "../../kit/autocomplete-lookups"
import * as InfraCorrelation from "../../kit/infra-correlation"
import * as SavedViews from "../../kit/saved-views"
import * as TimeRangePicker from "../../kit/time-range-picker"
import { WhereFieldMessage } from "../../kit/where-field"

export const Message = defineMessageUnion({
	CompletedResolveWindow: { window: TimeWindow, nowMs: Schema.Number, mode: RequestMode },
	CompletedLoadSignalPresence: { result: Schema.Result(SignalPresences, LoadFailure) },
	GotExplorerMessage: { message: LogsExplorer.Message },
	ClickedReload: {},
	CompletedReloadSpin: { version: Schema.Number },
	TickedAutoRefresh: {},
	ClickedJumpToLatest: {},
	ClickedResetTimeRange: {},
	ClickedWidenRange: {},
	/** The empty state's actions. */
	ClickedClearSearch: {},
	ClickedClearFilters: {},
	ClickedClearExclusions: {},
	GotTimePickerMessage: { message: TimeRangePicker.Message },
	GotRefreshMenuMessage: { message: Menu.Message },
	GotSavedViewsMessage: { message: SavedViews.Message },
	GotDetailInfraMessage: { message: InfraCorrelation.Message },
	/** The Advanced filter button, or `F` while nothing has focus. */
	ClickedAdvancedFilter: {},
	GotAdvancedDialogMessage: { message: Dialog.Message },
	ChangedAdvancedDraft: { value: Schema.String },
	GotWhereFieldMessage: { message: WhereFieldMessage },
	SubmittedAdvanced: {},
	ClickedClearAdvanced: {},
	/** The applied clause panel's clear button. */
	ClickedClearWhereClause: {},
	CompletedFetchResourceKeys: { key: Schema.String, result: Schema.Result(LookupNames, LoadFailure) },
})
export type Message = typeof Message.Type
