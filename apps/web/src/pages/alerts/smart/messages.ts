// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The Smart Alerts page's messages, and the Command that reads its clock. */
import { Command, UiSchema } from "effect/ui"
import { Clock, Effect, Schema } from "effect"

export const SmartAlertsMessage = UiSchema.TaggedEnum({
	ReadClock: { nowMs: Schema.Number },
	/** A minute passed with the tab shown: the worker has likely reported again. */
	TickedLive: { nowMs: Schema.Number },
	ClickedRetry: {},
	ClickedLoadMore: { cursor: Schema.String },
	/** A filter tab: `all`, or a decision kind. */
	SelectedDecision: { value: Schema.String },
	ClickedClearFilter: {},
})
export type SmartAlertsMessage = typeof SmartAlertsMessage.Type

/** The clock, read on entry for the relative times. */
export const ReadSmartAlertsClock = Command.make("smartAlerts/ReadClock", {}, () =>
	Effect.map(Clock.currentTimeMillis, (nowMs) => SmartAlertsMessage.ReadClock({ nowMs })),
)
