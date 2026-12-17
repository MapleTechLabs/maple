import { describe, expect, it } from "vitest"
import { Schema } from "effect"
import { buildLogJsonPayload as expandedRowJson } from "../../kit/logs/log-row-expanded.helpers"
import { FIXTURE_ERROR_LOG, fixtureLog } from "../fixtures"
import { buildLogJsonPayload as sheetJson } from "./derive"

const Payload = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown))
const decode = Schema.decodeUnknownSync(Payload)

describe("a log's JSON", () => {
	it("names the instrumentation scope in the sheet and in the expanded row's copy", () => {
		const scope = { scopeName: "checkout.payments", scopeVersion: "2.3.1" }
		expect(decode(sheetJson(FIXTURE_ERROR_LOG))).toMatchObject(scope)
		expect(decode(expandedRowJson(FIXTURE_ERROR_LOG))).toMatchObject(scope)
	})

	it("leaves the scope out of both when the log has none", () => {
		const log = fixtureLog(0)
		expect(decode(sheetJson(log))).not.toHaveProperty("scopeName")
		expect(decode(expandedRowJson(log))).not.toHaveProperty("scopeName")
		expect(decode(expandedRowJson(log))).not.toHaveProperty("scopeVersion")
	})
})
