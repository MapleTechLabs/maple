// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { Html } from "@effect/ui/html"
import { gridClass, type GridOptions as FoldkitGridOptions } from "../ui/grid"

// `Grid` (Effect UI): a CSS grid of equal columns on the spacing scale, as `../ui/grid`.

export { gridClass, type GridGap } from "../ui/grid"

export type GridOptions = Omit<FoldkitGridOptions<never>, "attributes">

export const Grid = <M>(h: Html.H<M>, options: GridOptions = {}) => h.div.class(gridClass(options))
