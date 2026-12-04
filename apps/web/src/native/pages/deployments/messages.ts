// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The Deployments page's messages. Recording happens from CI, so the page only reads. */
import { Command, UiSchema } from "@effect/ui"
import { Clock, Effect, Schema } from "effect"
import { DeploymentsTag } from "../../queries/deployments"

export const DeploymentsMessage = UiSchema.TaggedEnum({
	/** The clock, read once on entry for relative times. */
	ReadClock: { nowMs: Schema.Number },
	ClickedRetry: {},
	/** The rail's sheet below `lg` asked to close. */
	ClosedRailSheet: {},
})
export type DeploymentsMessage = typeof DeploymentsMessage.Type

/** Try again: the list and the open deploy refetch. */
export class RetryDeployments extends Command.Service<RetryDeployments>()("deployments/Retry", {
	invalidates: () => [DeploymentsTag],
}) {
	static readonly layer = this.toLayer(() => Effect.void)
}

export const ReadClock = Command.make("deployments/ReadClock", {}, () =>
	Effect.map(Clock.currentTimeMillis, (nowMs) => DeploymentsMessage.ReadClock({ nowMs })),
)
