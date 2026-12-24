import { describe, expect, it } from "@effect/vitest"
import { Array as Arr, Record as Rec, Schema } from "effect"
import { migrationSpecDocument, MigrationLogRecord } from "./spec"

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
		expect(Arr.map(["2026-13-22T14:03:07Z", "2026-12-22T25:03:07Z", "2026-12-22T14:03:07"], at)).toEqual([
			false,
			false,
			false,
		])
	})
})
