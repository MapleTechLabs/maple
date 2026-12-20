import type { Html } from "effect/ui/html"
import { gridClass, type GridBaseOptions } from "./grid.helpers"

// `Grid` (Effect UI): a CSS grid of equal columns on the spacing scale, as `../ui/grid`.

export { gridClass, type GridGap } from "./grid.helpers"

export type GridOptions = GridBaseOptions

export const Grid = <M>(h: Html.H<M>, options: GridOptions = {}) => h.div.class(gridClass(options))
