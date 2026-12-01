import { Schema } from "effect"
import * as LogsExplorer from "@maple/views/logs/explorer"
import { SignalPresenceData } from "@maple/views/data/signal-presence"
import * as Menu from "@maple/views/ui/menu"
import { TimeWindow } from "../../../data/time-range"
import { LogsSearch } from "../../../route/search"
import * as InfraCorrelation from "../../kit/infra-correlation"
import * as SavedViews from "../../kit/saved-views"
import * as TimeRangePicker from "../../kit/time-range-picker"
import { AdvancedFilter } from "./advanced-model"

// `/logs`: the shared logs explorer, framed by the dashboard's header (time range, live tail,
// saved views, the advanced filter) and its Infrastructure tab.

export const Model = Schema.Struct({
	search: LogsSearch,
	/** The resolved window and the clock it was resolved at; `null` until the first resolve. */
	window: Schema.NullOr(TimeWindow),
	/** The time zone `window` was resolved in: a new zone re-resolves it. */
	windowZone: Schema.NullOr(Schema.String),
	nowMs: Schema.Number,
	explorer: LogsExplorer.Model,
	/** Asked once the empty state painted. */
	presence: SignalPresenceData.schema,
	timePicker: TimeRangePicker.Model,
	refreshMenu: Menu.Model,
	/** The header's Views control: the saved views of `/logs` and the one this URL is. */
	savedViews: SavedViews.Model,
	/** The sheet's Infrastructure tab, rebuilt per log. */
	detailInfra: InfraCorrelation.Model,
	/** Reloads so far (non-zero stops snapping) and the 600 ms spinner. */
	refreshVersion: Schema.Number,
	isReloading: Schema.Boolean,
	advanced: AdvancedFilter,
})
export type Model = typeof Model.Type
