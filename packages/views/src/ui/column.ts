import type { Attribute, ChildAttribute, Html, HtmlBuilder } from "foldkit/html"
import { columnClass, type ColumnBaseOptions } from "./column.helpers"
export { columnClass, type ColumnWidth, type ColumnMin, type ColumnBaseOptions } from "./column.helpers"

export type ColumnOptions<M> = ColumnBaseOptions &
	Readonly<{
		attributes?: ReadonlyArray<Attribute<M> | ChildAttribute>
	}>

/** A row cell (a `div`) at a column's width. */
export const column = <M>(
	h: HtmlBuilder<M>,
	options: ColumnOptions<M>,
	children: ReadonlyArray<Html | string>,
): Html => h.div([h.Class(columnClass(options)), ...(options.attributes ?? [])], children)
