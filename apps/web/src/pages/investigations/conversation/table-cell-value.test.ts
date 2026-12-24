import { describe, expect, it } from "vitest"
import { classifyCell, columnRole } from "./table-cell-value"

const kindOf = (header: string, cell: string) =>
	classifyCell(cell, { role: columnRole(header), header, knownServices: new Set(["checkout"]) }).kind

describe("a chat table cell", () => {
	it.each([
		["Duration", "4672.46s (~78 min)"],
		["p75", "300ms"],
		["Service latency", "300ms"],
		["Avg", "12 ms"],
		["Max", "3s"],
		["Total time", "2 min"],
	])("reads a %s of %s as a latency", (header, cell) => {
		expect(kindOf(header, cell)).toBe("duration")
	})

	it.each([
		["Window", "15m"],
		["Uptime", "36h"],
		["Interval", "60s"],
		["Service", "15m"],
	])("leaves a %s of %s as the model wrote it", (header, cell) => {
		expect(kindOf(header, cell)).toBe("plain")
	})

	it("still links a known service and flags an error count", () => {
		expect(kindOf("Service", "checkout")).toBe("service")
		expect(kindOf("Avg errors", "5")).toBe("flag")
	})
})
