// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { Html } from "@effect/ui/html"
import { cn } from "@maple/ui/lib/utils"

// `ScrollRegion` (Effect UI): the rest of a flex column's height as a native-scrollbar overflow
// region, and `FillRegion`, a non-scrolling box filling it, as `../ui/scroll-region`.

export type ScrollRegionOptions = Readonly<{ className?: string | undefined }>

export const ScrollRegion = <M>(h: Html.H<M>, options: ScrollRegionOptions = {}) =>
	h.div.class(cn("min-h-0 flex-1 overflow-y-auto", options.className))

export const FillRegion = <M>(h: Html.H<M>, options: ScrollRegionOptions = {}) =>
	h.div.class(cn("relative min-h-0 flex-1", options.className))
