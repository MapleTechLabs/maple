import { describe, expect, it } from "vitest"
import { coerceErrorsByTypeRows, coerceLogRow, coerceServiceOverviewRow } from "./route-rows"

describe("coerceErrorsByTypeRows", () => {
	it("retains a row with an invalid date and treats valid warehouse times as UTC", () => {
		const [row] = coerceErrorsByTypeRows([{ firstSeen: "invalid", lastSeen: "2026-04-03 12:00:00" }])
		expect(row?.firstSeen.getTime()).toBeNaN()
		expect(row?.lastSeen.toISOString()).toBe("2026-04-03T12:00:00.000Z")
	})
})

describe("coerceServiceOverviewRow", () => {
	it("labels a missing environment unknown, whether absent or empty", () => {
		expect(coerceServiceOverviewRow({ serviceName: "api", environment: "" }, 60).environment).toBe(
			"unknown",
		)
		expect(coerceServiceOverviewRow({ serviceName: "api" }, 60).environment).toBe("unknown")
		expect(
			coerceServiceOverviewRow({ serviceName: "api", environment: "production" }, 60).environment,
		).toBe("production")
	})
})

describe("coerceLogRow", () => {
	it("degrades empty or whitespace-only traceId/spanId to undefined without throwing", () => {
		const emptyRow = coerceLogRow({
			timestamp: "2026-04-03 12:00:00.000",
			exactTimestamp: "2026-04-03 12:00:00.000000000",
			severityText: "INFO",
			severityNumber: 9,
			serviceName: "api",
			body: "hello",
			traceId: "",
			spanId: "",
		})
		expect(emptyRow.traceId).toBeUndefined()
		expect(emptyRow.spanId).toBeUndefined()

		const whitespaceRow = coerceLogRow({
			timestamp: "2026-04-03 12:00:00.000",
			exactTimestamp: "2026-04-03 12:00:00.000000000",
			severityText: "INFO",
			severityNumber: 9,
			serviceName: "api",
			body: "hello",
			traceId: "   ",
			spanId: "\t ",
		})
		expect(whitespaceRow.traceId).toBeUndefined()
		expect(whitespaceRow.spanId).toBeUndefined()

		const validRow = coerceLogRow({
			timestamp: "2026-04-03 12:00:00.000",
			exactTimestamp: "2026-04-03 12:00:00.000000000",
			severityText: "INFO",
			severityNumber: 9,
			serviceName: "api",
			body: "hello",
			traceId: "0af7651916cd43dd8448eb211c80319c",
			spanId: "b7ad6b7169203331",
		})
		expect(validRow.traceId).toBe("0af7651916cd43dd8448eb211c80319c")
		expect(validRow.spanId).toBe("b7ad6b7169203331")
	})

	it("carries the instrumentation scope; a row built without it has none", () => {
		const row = { timestamp: "2026-04-03 12:00:00.000", exactTimestamp: "2026-04-03 12:00:00.000000000" }
		expect(coerceLogRow({ ...row, scopeName: "checkout.payments", scopeVersion: "2.3.1" })).toMatchObject(
			{
				scopeName: "checkout.payments",
				scopeVersion: "2.3.1",
			},
		)
		expect(coerceLogRow(row).scopeName).toBeUndefined()
	})
})
