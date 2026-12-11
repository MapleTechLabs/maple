import { Schema, String as Str } from "effect"
import { describe, expect, it } from "vitest"
import { FIXTURE_ERROR_LOG, fixtureLog } from "../fixtures"
import { logExportFile, logsToCsv, logsToJson } from "./log-export"

const decodeJson = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Array(Schema.Unknown)))

describe("logsToCsv", () => {
	it("writes a header, then a row per log with a column per attribute key any row carries", () => {
		const first = { ...fixtureLog(1), logAttributes: { a: "1" }, resourceAttributes: { host: "web-1" } }
		const second = {
			...fixtureLog(2),
			logAttributes: { b: "2", constructor: "x" },
			resourceAttributes: {},
		}
		expect(Str.split("\r\n")(logsToCsv([first, second]))).toEqual([
			"timestamp,severity,severity_number,service,scope_name,scope_version,trace_id,span_id,body,attr.a,attr.b,attr.constructor,resource.host",
			`${first.exactTimestamp},${first.severityText},${first.severityNumber},${first.serviceName},,,,,${first.body},1,,,web-1`,
			`${second.exactTimestamp},${second.severityText},${second.severityNumber},${second.serviceName},,,,,${second.body},,2,x,`,
			"",
		])
	})

	it("carries the scope, the trace and the span of a log that has them", () => {
		expect(logsToCsv([FIXTURE_ERROR_LOG])).toContain(
			`2026-10-01 11:58:30.023412000,ERROR,17,checkout,checkout.payments,2.3.1,${FIXTURE_ERROR_LOG.traceId},${FIXTURE_ERROR_LOG.spanId},`,
		)
	})

	it("quotes cells with commas, quotes or line breaks, and defuses spreadsheet formulas", () => {
		const csv = logsToCsv([
			{ ...fixtureLog(1), body: 'said "hi", then\nleft', logAttributes: { note: "=SUM(A1:A9)" } },
		])
		expect(csv).toContain('"said ""hi"", then\nleft"')
		expect(csv).toContain("'=SUM(A1:A9)")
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

describe("logExportFile", () => {
	it("names the file by the export's instant and its format", () => {
		expect(logExportFile("csv", [], "2026-12-11T13:40:00.000Z")).toMatchObject({
			name: "maple-logs-2026-12-11T13-40-00.000Z.csv",
			type: "text/csv",
		})
		expect(logExportFile("json", [], "2026-12-11T13:40:00.000Z").contents).toBe("[]")
	})
})
