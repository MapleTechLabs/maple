/** The Smart Alerts page's messages, and the Command that reads its clock. */
import { V2SmartAlertsSettings } from "@maple/domain/http/v2"
import { AlertDestinationId } from "@maple/primitives"
import { Command, UiSchema } from "effect/ui"
import { Clock, Effect, Schema } from "effect"
import { SettingsRow } from "../model/smart/settings"

export const SmartAlertsMessage = UiSchema.TaggedEnum({
	ReadClock: { nowMs: Schema.Number },
	/** A minute passed with the tab shown: the worker has likely reported again. */
	TickedLive: { nowMs: Schema.Number },
	ClickedRetry: {},
	/** Try again on the destinations after their live sync failed or stalled. */
	ClickedReconnect: {},
	ClickedLoadMore: { cursor: Schema.String },
	/** A filter tab: `all`, or a decision kind. */
	SelectedDecision: { value: Schema.String },
	ClickedClearFilter: {},
	FailedLoadProviderLogo: { type: Schema.String },
	/** An entry of a row's "Add destination" menu: a destination's id. */
	PickedDestination: { row: SettingsRow, value: Schema.String },
	ClickedRemoveDestination: { row: SettingsRow, id: AlertDestinationId },
	ClickedNewDestination: { target: Schema.NullOr(SettingsRow) },
	ClosedDestinationDialog: {},
	CreatedDestination: { id: AlertDestinationId },
	ToastedFromDialog: {
		type: Schema.Literals(["success", "error"]),
		title: Schema.String,
		description: Schema.String,
	},
	ClickedSaveSettings: {},
	ClickedDiscardSettings: {},
	SavedSettings: { settings: V2SmartAlertsSettings },
	FailedSaveSettings: { error: Schema.String },
})
export type SmartAlertsMessage = typeof SmartAlertsMessage.Type

/** The clock, read on entry for the relative times. */
export const ReadSmartAlertsClock = Command.make("smartAlerts/ReadClock", {}, () =>
	Effect.map(Clock.currentTimeMillis, (nowMs) => SmartAlertsMessage.ReadClock({ nowMs })),
)
