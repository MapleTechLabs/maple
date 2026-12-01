// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { Html } from "@effect/ui/html"
import { VStack } from "./Stack"

// A detail side panel's frame (Effect UI), as `../ui/side-panel`: a full-height clipped column on
// the page background. The caller adds the panel's children.

export const SidePanelFrame = <M>(h: Html.H<M>) =>
	VStack(h, { className: "h-full bg-background overflow-hidden" })
