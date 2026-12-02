import { Schema } from "effect"
import { laterPagesFields } from "../../data/infinite-pages"
import { LogsSearchPage } from "../log-source"

/** Later pages: owned by one first page (`generation`), reset with it. */
export const Pagination = Schema.Struct(laterPagesFields(LogsSearchPage))
export type Pagination = typeof Pagination.Type

export const VolumeBrush = Schema.Struct({
	left: Schema.NullOr(Schema.String),
	right: Schema.NullOr(Schema.String),
	isSelecting: Schema.Boolean,
})
export type VolumeBrush = typeof VolumeBrush.Type

export const LogsWindow = Schema.Struct({ startTime: Schema.String, endTime: Schema.String })
export type LogsWindow = typeof LogsWindow.Type
