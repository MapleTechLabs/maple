// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { Html } from "@effect/ui/html"
import { columnClass, type ColumnBaseOptions } from "../ui/column.helpers"

// `Column` (Effect UI): a cell's width in a row of flex cells, as `../ui/column`.

export { columnClass, type ColumnMin, type ColumnWidth } from "../ui/column.helpers"

export type ColumnOptions = ColumnBaseOptions

export const Column = <M>(h: Html.H<M>, options: ColumnOptions = {}) => h.div.class(columnClass(options))
