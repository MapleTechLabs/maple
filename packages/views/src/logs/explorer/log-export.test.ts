import { Array as Arr, Record as Rec, Schema, String as Str } from "effect"
import { describe, expect, it } from "vitest"
import { FIXTURE_ERROR_LOG, fixtureLog } from "../fixtures"
import { logsToCsv, logsToJson } from "./log-export"

const decodeJson = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Array(Schema.Unknown)))

describe("logsToCsv", () => {
	it("keeps every column when the rows share no attribute key", () => {
		// 300 rows with 10 keys of their own each: 3,000 attribute columns.
		const logs = Arr.makeBy(300, (row) => ({
			...fixtureLog(row),
			body: "b",
			resourceAttributes: {},
			logAttributes: Rec.fromEntries(
				Arr.makeBy(10, (key) => [`k${row}.${key}`, `v${row}.${key}`] as const),
			),
		}))
		const lines = Str.split("\r\n")(logsToCsv(logs))
		const header = Str.split(",")(lines[0] ?? "")
		expect(lines).toHaveLength(302)
		expect(header).toHaveLength(3_009)
		const row = Str.split(",")(lines[8] ?? "")
		expect(row).toHaveLength(3_009)
		expect(row[header.indexOf("attr.k7.3")]).toBe("v7.3")
		expect(Arr.filter(row.slice(9), (cell) => cell !== "")).toHaveLength(10)
	})

	it("carries the scope, the trace and the span of a log that has them", () => {
		expect(logsToCsv([FIXTURE_ERROR_LOG])).toContain(
			`2026-10-01 11:58:30.023412000,ERROR,17,checkout,checkout.payments,2.3.1,${FIXTURE_ERROR_LOG.traceId},${FIXTURE_ERROR_LOG.spanId},`,
		)
	})
})

describe("logsToJson", () => {
	it("is an array of the logs as the Raw tab writes them, scope included", () => {
		expect(decodeJson(logsToJson([FIXTURE_ERROR_LOG]))).toMatchObject([
			{
				timestamp: "2026-10-01 11:58:30.023412000",
				serviceName: "checkout",
				scopeName: "checkout.payments",
				scopeVersion: "2.3.1",
				logAttributes: { "exception.type": "PaymentError" },
			},
		])
	})
})
