// `/product-analytics`' rows: what each read answers, decoded with these schemas.
import { Schema } from "effect"

export { Breakdowns } from "../../../page/kit/analytics-filter-rail"

/** `ProductEventName`: one event name in the window, how often and by how many. */
export const EventRow = Schema.Struct({
	eventName: Schema.String,
	/** `navigation` for page views, `custom` for `track()` calls, `screen` for mobile screens. */
	kind: Schema.String,
	count: Schema.Number,
	sessions: Schema.Number,
	persons: Schema.Number,
})
export type EventRow = typeof EventRow.Type

/** `track()` calls and server events; page views (`navigation`) and mobile screens are the others. */
export const isCustomEvent = (row: EventRow): boolean => row.kind !== "navigation" && row.kind !== "screen"

/** `FunnelWidgetRow`: one step's bar, with the drop-off view's timing and leavers. */
export const FunnelRow = Schema.Struct({
	name: Schema.String,
	value: Schema.Number,
	p50Ms: Schema.optionalKey(Schema.Number),
	p90Ms: Schema.optionalKey(Schema.Number),
	sinceStartP50Ms: Schema.optionalKey(Schema.Number),
	sinceStartP90Ms: Schema.optionalKey(Schema.Number),
	leavers: Schema.optionalKey(Schema.Array(Schema.Struct({ name: Schema.String, count: Schema.Number }))),
})
export type FunnelRow = typeof FunnelRow.Type

/** One step of one breakdown group, in the query's group rank. */
export const FunnelGroupRow = Schema.Struct({
	name: Schema.String,
	value: Schema.Number,
	group: Schema.String,
})
export type FunnelGroupRow = typeof FunnelGroupRow.Type

/** A `track()` property key in use, for the breakdown picker. */
export const AttributeKeyRow = Schema.Struct({ attributeKey: Schema.String, usageCount: Schema.Number })
export type AttributeKeyRow = typeof AttributeKeyRow.Type

/** A page people viewed in the window, for a page step's suggestions. */
export const PageRow = Schema.Struct({ pagePath: Schema.String, pageViews: Schema.Number })
export type PageRow = typeof PageRow.Type

/** `PathsWidgetRow`: one hop between two nodes. */
export const PathsRow = Schema.Struct({
	hop: Schema.Number,
	fromNode: Schema.String,
	toNode: Schema.String,
	count: Schema.Number,
})
export type PathsRow = typeof PathsRow.Type

export const EventKindFilter = Schema.Literals(["all", "custom", "navigation", "screen"])
export type EventKindFilter = typeof EventKindFilter.Type
