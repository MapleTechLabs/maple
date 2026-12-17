import { Array as Arr, Option, String as Str } from "effect"
import { describe, expect, it } from "vitest"
import { describeWarehouseTable, listWarehouseTables, suggestWarehouseTables } from "./warehouse-catalog"

describe("describeWarehouseTable", () => {
	it("returns null for unknown tables", () => {
		expect(describeWarehouseTable("does_not_exist")).toBeNull()
	})

	it("emits ClickHouse type strings (LowCardinality, Map, DateTime64)", () => {
		const info = describeWarehouseTable("logs")
		const orgId = Option.getOrUndefined(Arr.findFirst(info!.columns, (c) => c.name === "OrgId"))
		expect(orgId?.type).toBe("LowCardinality(String)")
		const ts = Option.getOrUndefined(Arr.findFirst(info!.columns, (c) => c.name === "Timestamp"))
		expect(ts?.type).toMatch(/DateTime/)
		const attrs = Option.getOrUndefined(Arr.findFirst(info!.columns, (c) => c.name === "LogAttributes"))
		expect(attrs?.type).toMatch(/^Map\(/)
	})
})

describe("time columns", () => {
	it.each([
		["traces", "Timestamp"],
		["session_replays", "StartTime"],
		["metrics_sum", "TimeUnix"],
		["service_operations_hourly", "Hour"],
		["service_operations_minutely", "Minute"],
	])("names %s's time column as %s", (table, column) => {
		expect(
			Option.getOrUndefined(Arr.findFirst(listWarehouseTables(), (t) => t.name === table))?.timeColumn,
		).toBe(column)
		expect(describeWarehouseTable(table)?.notes?.[0]).toContain(`$__timeFilter(${column})`)
	})
})

describe("suggestWarehouseTables", () => {
	it.each([
		["otel_traces", ["traces"]],
		["Spans", ["traces"]],
		["otel_logs", ["logs"]],
		["otel_metrics_sum", ["metrics_sum"]],
		["default.Traces", ["traces"]],
		["metrics", ["metrics_sum", "metrics_gauge", "metrics_histogram", "metrics_exponential_histogram"]],
		["otel_profiles", ["profiles"]],
		["span_events", ["traces"]],
		["span_links", ["span_links"]],
		["otel_span_links", ["span_links"]],
		["profile", ["profiles"]],
		["nonsense", []],
	])("maps %s to %j", (name, expected) => {
		expect(suggestWarehouseTables(name)).toEqual(expected)
	})
})

describe("OTel table notes", () => {
	const notesOf = (table: string) => Arr.join(describeWarehouseTable(table)?.notes ?? [], "\n")
	const columnsOf = (table: string) => Arr.map(describeWarehouseTable(table)?.columns ?? [], (c) => c.name)
	const typeOf = (table: string, column: string) =>
		Option.getOrUndefined(
			Option.map(
				Arr.findFirst(describeWarehouseTable(table)?.columns ?? [], (c) => c.name === column),
				(c) => c.type,
			),
		)
	/** Every `Identifier` a note names in its own code span. */
	const namedColumns = (notes: string) =>
		Arr.dedupe(Arr.map([...Str.matchAll(/`([A-Z][A-Za-z0-9]*)`/g)(notes)], (match) => match[1] ?? ""))

	it.each(["metrics_histogram", "metrics_exponential_histogram", "metric_catalog", "profiles"])(
		"names only columns %s has",
		(table) => {
			const named = namedColumns(notesOf(table))
			expect(named.length).toBeGreaterThan(4)
			expect(Arr.filter(named, (name) => !columnsOf(table).includes(name))).toEqual([])
		},
	)

	it("explains the span event, span link, scope and schema columns of traces", () => {
		const explained = Arr.filter(columnsOf("traces"), (name) =>
			/^(Events(Timestamp|Name|Attributes)|Links|Scope(Name|Version|SchemaUrl)|TraceState|ResourceSchemaUrl)/.test(
				name,
			),
		)
		expect(explained).toHaveLength(12)
		expect(Arr.filter(explained, (name) => !Str.includes(`\`${name}\``)(notesOf("traces")))).toEqual([])
	})

	it.each([
		["traces", ["Flags", "DroppedAttributesCount", "DroppedEventsCount", "DroppedLinksCount"]],
		["logs", ["ObservedTimestamp", "EventName", "DroppedAttributesCount"]],
	] as const)("lists and explains the fidelity columns of %s", (table, columns) => {
		// Unknown is NULL, so every stored number is Nullable; the event name is always computed.
		const stored = Arr.filter(columns, (name) => name !== "EventName")
		expect(Arr.filter(stored, (name) => !Str.startsWith("Nullable(")(typeOf(table, name) ?? ""))).toEqual(
			[],
		)
		expect(Arr.filter(columns, (name) => !Str.includes(`\`${name}\``)(notesOf(table)))).toEqual([])
		expect(notesOf(table)).toContain("NULL is unknown")
		// A cluster below the migration has no such column: the note must not pass that off as NULL.
		expect(notesOf(table)).toContain("exist from migration 0085 (Maple Local schema v77)")
	})

	it("says what a log's two times mean", () => {
		expect(typeOf("logs", "EventName")).toBe("LowCardinality(String)")
		expect(notesOf("logs")).toContain("`Timestamp` is when the event happened")
		expect(notesOf("logs")).toContain("`ObservedTimestamp` (Nullable DateTime64) is when")
		// Subtracting two DateTime64 values fails before ClickHouse 25.1.
		expect(notesOf("logs")).toContain("`dateDiff('nanosecond', Timestamp, ObservedTimestamp)`")
		expect(notesOf("logs")).not.toContain("ObservedTimestamp - Timestamp")
		expect(notesOf("logs")).toContain("Read the event name as `LogAttributes['event.name']` there")
	})

	it("explains the exemplar arrays on every table that has them, with that table in the example", () => {
		const tables = Arr.filter(listWarehouseTables(), (t) =>
			columnsOf(t.name).includes("ExemplarsTraceId"),
		)
		expect(Arr.map(tables, (t) => t.name).sort()).toEqual([
			"metrics_exponential_histogram",
			"metrics_gauge",
			"metrics_histogram",
			"metrics_sum",
		])
		Arr.forEach(tables, ({ name }) => {
			const exemplarColumns = Arr.filter(columnsOf(name), Str.startsWith("Exemplars"))
			expect(Arr.filter(exemplarColumns, (column) => !Str.includes(column)(notesOf(name)))).toEqual([])
			expect(notesOf(name)).toContain(`FROM ${name} ARRAY JOIN ExemplarsTraceId`)
		})
	})

	it("does not suggest exact quantiles over pre-bucketed histogram rows", () => {
		expect(notesOf("metrics_histogram")).not.toContain("quantilesExact")
		expect(notesOf("metrics_histogram")).toContain("histogram_quantile")
		// The by-hand recipe adds bucket counts, which is only right for delta points.
		expect(notesOf("metrics_histogram")).toContain("AggregationTemporality = 1 GROUP BY ExplicitBounds")
		// An edge at zero is a real answer, and a group with no observations has no percentile.
		expect(notesOf("metrics_histogram")).toContain("if(bucket > length(ExplicitBounds), NULL,")
		expect(notesOf("metrics_histogram")).toContain("HAVING arraySum(counts) > 0")
	})

	it("reads whole hours from metric_catalog, so a window inside one hour is not empty", () => {
		expect(notesOf("metric_catalog")).toContain("Hour >= toStartOfHour($__startTime)")
	})
})
