// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { Html } from "@effect/ui/html"
import { HStack } from "@maple/views/kit/Stack"

/** A panel's filter row above its list (Effect UI), as `page/kit/panel-toolbar`: wrapping, ruled below. */
export const PanelToolbar = <M>(h: Html.H<M>) =>
	HStack(h, { gap: "2", align: "center", wrap: true, className: "border-b px-4 py-2.5" })
