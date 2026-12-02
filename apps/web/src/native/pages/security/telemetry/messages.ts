// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The Exposure and Runtimes tabs' messages, and Try again. */
import { Command, UiSchema } from "@effect/ui"
import { Effect } from "effect"
import { SecurityTelemetryTag } from "../../../queries/security-telemetry"

export const TelemetryMessage = UiSchema.TaggedEnum({
	ClickedRetry: {},
	/** The rail's sheet below `lg` asked to close. */
	ClosedRailSheet: {},
})
export type TelemetryMessage = typeof TelemetryMessage.Type

/** Try again: the clock and the shown tab's read, again. */
export class RetryTelemetry extends Command.Service<RetryTelemetry>()("securityTelemetry/Retry", {
	invalidates: () => [SecurityTelemetryTag],
}) {
	static readonly layer = this.toLayer(() => Effect.void)
}
