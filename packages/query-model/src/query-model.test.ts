import { Schema } from "effect"
import { describe, expect, it } from "vitest"
import {
	ALERT_REDUCER_TO_SERIES_REDUCER,
	ALERT_REDUCERS,
	QuerySetSchema,
	QueryBuilderQueryDraftSchema,
	SERIES_REDUCER_TO_ALERT_REDUCER,
	SERIES_REDUCERS,
	TimeRangeSchema,
} from "./index"

const decodeDraft = Schema.decodeUnknownSync(QueryBuilderQueryDraftSchema)
const decodeQuerySet = Schema.decodeUnknownSync(QuerySetSchema)
const decodeTimeRange = Schema.decodeUnknownSync(TimeRangeSchema)

it("QueryBuilderQueryDraftSchema", () => {
	{
		// keeps every optional field absent rather than defaulting it
		// The stored shape is partial on purpose — the editor-state type in
		// `@maple/query-engine/query-builder` is the total one. A default here
		// would write fields the user never set back into their document.
		const decoded = decodeDraft({ id: "a", name: "A", aggregation: "count", dataSource: "traces" })
		expect.soft(decoded).toEqual({ id: "a", name: "A", aggregation: "count", dataSource: "traces" })
	}
	{
		// round-trips a fully-populated metrics draft
		const draft = {
			id: "q1",
			name: "A",
			enabled: true,
			hidden: false,
			whereClause: "service.name = 'api'",
			aggregation: "rate",
			stepInterval: "1m",
			orderByDirection: "desc" as const,
			addOns: { groupBy: true, having: false, orderBy: false, limit: false, legend: false },
			groupBy: ["service.name"],
			having: "",
			orderBy: "",
			limit: "10",
			seriesLimit: "5",
			legend: "{{service.name}}",
			dataSource: "metrics" as const,
			signalSource: "default" as const,
			metricName: "http.server.duration",
			metricType: "histogram" as const,
			isMonotonic: false,
		}
		expect.soft(decodeDraft(draft)).toEqual(draft)
	}

	// rejects an unknown data source
	expect(() => decodeDraft({ id: "a", name: "A", aggregation: "count", dataSource: "spans" })).toThrow()

	{
		// carries the traces-only valueField
		const traces = decodeDraft({
			id: "a",
			name: "A",
			aggregation: "avg",
			dataSource: "traces",
			valueField: "attr.result.rowCount",
		})
		expect.soft(traces).toMatchObject({ valueField: "attr.result.rowCount" })
	}
	{
		// drops an unknown key instead of rejecting the draft
		// Leniency is deliberate for a STORED schema: a draft written by a newer
		// client, or one carrying a field since removed, must still decode — a
		// rejection here propagates up to `parseStoredDashboard` and locks the
		// whole dashboard out of editing. Unknown keys are dropped, not kept, so
		// the next read-modify-write doesn't persist them back.
		const decoded = decodeDraft({
			id: "a",
			name: "A",
			aggregation: "avg",
			dataSource: "logs",
			valueField: "x",
			somethingFromTheFuture: 1,
		})
		expect.soft(decoded).not.toHaveProperty("valueField")
		expect.soft(decoded).not.toHaveProperty("somethingFromTheFuture")
	}
})

describe("QuerySetSchema", () => {
	it("accepts an empty query list", () => {
		// A widget mid-edit can legitimately have no queries, and a stored schema
		// that rejects is a stored schema that locks the document out of editing.
		expect(decodeQuerySet({ queries: [] }).queries).toEqual([])
	})
})

it("series reducers", () => {
	// maps every alert reducer onto a series reducer
	for (const reducer of ALERT_REDUCERS) {
		expect.soft(SERIES_REDUCERS).toContain(ALERT_REDUCER_TO_SERIES_REDUCER[reducer])
	}

	// round-trips every alert reducer through the series spelling and back
	for (const reducer of ALERT_REDUCERS) {
		expect.soft(SERIES_REDUCER_TO_ALERT_REDUCER[ALERT_REDUCER_TO_SERIES_REDUCER[reducer]]).toBe(reducer)
	}

	// leaves the widget-only reducer unmapped rather than defaulting it
	// The whole point of the partial map: "create alert from chart" must be
	// able to tell that a count tile has no alert equivalent, instead of
	// silently sending `identity`.
	expect.soft(SERIES_REDUCER_TO_ALERT_REDUCER.count).toBeUndefined()
	expect.soft(ALERT_REDUCERS).not.toContain("count" as never)
})

describe("TimeRangeSchema", () => {
	it("rejects an absolute range whose instants are not ISO date-times", () => {
		expect(() =>
			decodeTimeRange({ type: "absolute", startTime: "yesterday", endTime: "today" }),
		).toThrow()
	})
})
