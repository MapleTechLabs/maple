// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The Devices page's messages, and Try again. */
import { Command, UiSchema } from "@effect/ui"
import { Effect, Schema } from "effect"
import { DevicesTag } from "../../../queries/security-devices"

export const DevicesMessage = UiSchema.TaggedEnum({
	ClickedRetry: {},
	/** A policy row opened or closed its failing devices, by `source:connectionId:policyId`. */
	ToggledPolicy: { key: Schema.String },
	/** The rail's sheet below `lg` asked to close. */
	ClosedRailSheet: {},
})
export type DevicesMessage = typeof DevicesMessage.Type

/** Try again: the clock and the findings read again. */
export class RetryDevices extends Command.Service<RetryDevices>()("securityDevices/Retry", {
	invalidates: () => [DevicesTag],
}) {
	static readonly layer = this.toLayer(() => Effect.void)
}
