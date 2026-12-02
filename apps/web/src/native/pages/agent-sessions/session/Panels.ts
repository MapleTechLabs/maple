// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The open view's panel. */
import type { Html } from "@effect/ui/html"
import type { SessionMessage as Msg, SessionView } from "./messages"
import type { SessionCtx } from "./SessionView"

export const ViewPanel = (h: Html.H<Msg>, _ctx: SessionCtx, view: SessionView) => [
	h.div.attr("data-session-view", view),
]
