import { describe, expect, it } from "@effect/vitest"
import { Array as Arr, Record as Rec, Schema } from "effect"
import { migrationSpecDocument, MigrationLogRecord, MigrationSpanRecord } from "./spec"

describe("migration spec", () => {
	it("publishes the time's pattern and description", () => {
		const document = migrationSpecDocument()
		const time = JSON.stringify(document.records.logs)
		expect(time).toContain("ISO 8601 with a time zone, up to nanoseconds.")
		expect(time).toContain('"pattern":"^\\\\d{4}-')
		expect(Rec.keys(document.records)).toEqual(["logs", "traces", "metrics", "events", "issues"])
	})

	it("takes only times that exist", () => {
		const isLog = Schema.is(MigrationLogRecord)
		const at = (time: string) => isLog({ type: "log", time, service: "api", body: "" })
		expect(Arr.map(["2026-12-22T14:03:07.123456789Z", "2026-12-22T14:03:07+02:00"], at)).toEqual([
			true,
			true,
		])
		const wrong = [
			"2026-13-22T14:03:07Z",
			"2026-12-22T25:03:07Z",
			"2026-12-22T14:03:07",
			"2026-12-22T14:03:07+25:00",
			"2026-02-30T14:03:07Z",
		]
		expect(Arr.filter(wrong, at)).toEqual([])
		expect(at("2028-02-29T14:03:07Z")).toBe(true)
	})

	it("takes durations up to the longest history, and publishes that bound", () => {
		const isSpan = Schema.is(MigrationSpanRecord)
		const lasting = (duration_ms: number) =>
			isSpan({
				type: "span",
				trace_id: "0123456789abcdef0123456789abcdef",
				span_id: "0123456789abcdef",
				name: "GET /",
				service: "api",
				time: "2026-12-22T14:03:07Z",
				duration_ms,
			})
		expect(Arr.map([0, 0.0015, 31_622_400_000], lasting)).toEqual([true, true, true])
		expect(Arr.map([-1, 31_622_400_001, 1e308], lasting)).toEqual([false, false, false])
		expect(JSON.stringify(migrationSpecDocument().records.traces)).toContain('"maximum":31622400000')
	})
})
