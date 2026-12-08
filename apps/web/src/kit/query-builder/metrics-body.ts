import { MAX_METRICS_GROUP_BY_KEYS } from "@maple/domain/query-engine"
import { Array as Arr, Schema, String as Str } from "effect"

// A metrics query's body: the metric picker, the where clause, and the two aggregation stages: each
// series reduced within the interval, then the series combined by any number of fields. The where
// editor's values are scoped to the picked metric.

/** A metric's own keys: data-point labels and resource attributes. */
export const MetricKeysSchema = Schema.Struct({
	attributes: Schema.Array(Schema.String),
	resources: Schema.Array(Schema.String),
})

export type MetricKeys = typeof MetricKeysSchema.Type

/** The fields the series are combined by: any of the metric's labels, resources, or its service. */
const isKeyField = (field: string): boolean =>
	Str.startsWith("attr.")(field) || Str.startsWith("resource.")(field)

/**
 * What the picker offers next and what it says when nothing is left: once the
 * query groups by as many attr.* and resource.* keys as it can use, no more are
 * offered, so the chips always match what the query groups by.
 */
export const groupByChoicesOf = (
	offered: ReadonlyArray<string>,
	selected: ReadonlyArray<string>,
): Readonly<{ items: ReadonlyArray<string>; emptyText: string }> => {
	const isFull = Arr.filter(selected, isKeyField).length >= MAX_METRICS_GROUP_BY_KEYS
	return {
		items: Arr.filter(offered, (field) => !selected.includes(field) && !(isFull && isKeyField(field))),
		// The list is empty for a search with no match too; only say "all" or "at most" when it is true.
		emptyText: Arr.every(offered, (field) => selected.includes(field))
			? "All fields selected"
			: isFull
				? `At most ${MAX_METRICS_GROUP_BY_KEYS} attribute fields`
				: "No fields match",
	}
}
