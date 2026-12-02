// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { Html } from "@effect/ui/html"
import { HStack } from "@maple/views/kit/Stack"

/** A query panel's header bar on the sunken wash (Effect UI), as `page/kit/query-panel-bar`. */
export const QueryPanelBar = <M>(h: Html.H<M>) =>
	HStack(h, { gap: "2", className: "px-3 py-2 bg-surface-sunken" })
