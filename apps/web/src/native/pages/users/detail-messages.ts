// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** `/users/$userId`'s messages, and the Commands that answer with them. */
import { Command, UiSchema } from "@effect/ui"
import { RELOAD_SPIN } from "@maple/views/data/timing.helpers"
import { Effect, Schema } from "effect"
import { USER_DETAIL_TABS } from "../../../route/search"
import { TimeSearchPatch } from "../../kit/TimeRangePicker"

export const UserDetailMessage = UiSchema.TaggedEnum({
	ClickedReload: {},
	CompletedReloadSpin: { version: Schema.Number },
	ClickedResetTimeRange: {},
	ClickedRetry: {},
	ClickedTab: { tab: Schema.Literals(USER_DETAIL_TABS) },
	ClickedNamespace: { namespace: Schema.NullOr(Schema.String) },
	ClickedClearNamespacePin: {},
	PickedTimeRange: { patch: TimeSearchPatch },
	RejectedTimeRange: { maxRangeSeconds: Schema.Number },
	/** The user rail's sheet below `lg` asked to close. */
	ClosedRailSheet: {},
})
export type UserDetailMessage = typeof UserDetailMessage.Type

/** How long Reload shows its spinner. */
export const CompleteUserReloadSpin = Command.make(
	"users/CompleteUserReloadSpin",
	{ args: { version: Schema.Number } },
	({ version }) => Effect.as(Effect.sleep(RELOAD_SPIN), UserDetailMessage.CompletedReloadSpin({ version })),
)
