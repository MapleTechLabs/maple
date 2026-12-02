import type { Attribute, ChildAttribute, Html, HtmlBuilder } from "foldkit/html"
import { gridClass, type GridBaseOptions } from "./grid.helpers"
export { gridClass, type GridGap, type GridBaseOptions } from "./grid.helpers"

export type GridOptions<M> = GridBaseOptions &
	Readonly<{
		attributes?: ReadonlyArray<Attribute<M> | ChildAttribute>
	}>

/** A grid `div`. */
export const grid = <M>(
	h: HtmlBuilder<M>,
	options: GridOptions<M>,
	children: ReadonlyArray<Html | string>,
): Html => h.div([h.Class(gridClass(options)), ...(options.attributes ?? [])], children)
