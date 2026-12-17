import type { LogsQuery } from "@maple/views/logs/explorer/query"
import { Array as Arr, Record as Rec } from "effect"
import { describe, expect, test } from "vitest"
import { logsQueryOf, paramsOf } from "./query"

describe("the logs hash", () => {
	test("a link from before the shared explorer opens on the same filters", () => {
		expect(
			logsQueryOf(new URLSearchParams("service=api&severity=ERROR&q=boom&attrs=log%3Aa%3D1")),
		).toMatchObject({
			services: ["api"],
			// The old scalar matched every spelling of its level.
			severities: ["ERROR", "Error", "error"],
			search: "boom",
			attrs: ["log:a=1"],
		})
	})

	test("round-trips every explorer param", () => {
		const query: LogsQuery = {
			services: ["api", "worker"],
			excludedSeverities: ["DEBUG"],
			deploymentEnvs: ["prod"],
			deploymentEnvMatchMode: "contains",
			attrs: ["!res:host.name=web-1"],
			attributeFilters: [{ key: "http.route", value: "/pay", matchMode: "contains" }],
			columns: ["http.route"],
			minSeverity: 13,
			eventNames: ["checkout.order.placed", "cart.item.added"],
			eventsOnly: true,
			search: "timeout",
			traceId: "4bf92f3577b34da6a3ce929d0e0e4736",
			mode: "patterns",
		}
		const params = new URLSearchParams()
		Arr.forEach(Rec.toEntries(paramsOf(query)), ([key, value]) => {
			if (typeof value === "string") params.set(key, value)
			else if (Arr.isArray(value)) Arr.forEach(value, (entry) => params.append(key, String(entry)))
		})
		expect(logsQueryOf(params)).toMatchObject(query)
	})

	test("reads a severity floor by number or level, and drops what is neither", () => {
		expect(logsQueryOf(new URLSearchParams("minSeverity=17")).minSeverity).toBe(17)
		expect(logsQueryOf(new URLSearchParams("minSeverity=warn")).minSeverity).toBe(13)
		expect(logsQueryOf(new URLSearchParams("minSeverity=loud")).minSeverity).toBeUndefined()
	})
})
