import type { Attribute, ChildAttribute, Html, HtmlBuilder } from "foldkit/html"
import { spacedClass, type SpacedBaseOptions } from "./spaced.helpers"
export { spacedClass, type SpacedSpace, type SpacedBaseOptions } from "./spaced.helpers"

export type SpacedOptions<M> = SpacedBaseOptions &
	Readonly<{
		attributes?: ReadonlyArray<Attribute<M> | ChildAttribute>
	}>

/** A spaced `div`. */
export const spaced = <M>(
	h: HtmlBuilder<M>,
	options: SpacedOptions<M>,
	children: ReadonlyArray<Html | string>,
): Html => h.div([h.Class(spacedClass(options)), ...(options.attributes ?? [])], children)
