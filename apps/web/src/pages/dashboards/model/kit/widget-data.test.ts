import { WarehouseQueryError, WarehouseUnreachableError } from "@maple/web-data/warehouse/effect-utils"
import { describe, expect, test } from "vitest"
import { isTransientWidgetError, planWidget, readWindowOf } from "./widget-data"

const operation = "widget"

describe("which widget fetch failures are retried", () => {
	test("a dropped connection and a failed warehouse read are retried", () => {
		expect(isTransientWidgetError(new WarehouseUnreachableError({ operation, message: "offline" }))).toBe(
			true,
		)
		expect(isTransientWidgetError(new WarehouseQueryError({ operation, message: "502" }))).toBe(true)
	})
})

test("a link out of a tile keeps the window of the rows shown while another one loads", () => {
	const request = (startTime: string, endTime: string) => ({
		key: startTime,
		shape: "list",
		endpoint: "list",
		params: { startTime, endTime },
	})
	const shown = request("2026-07-14 00:00:00", "2026-07-15 00:00:00")
	const gate = { _tag: "Request" as const, request: request("2026-07-15 00:00:00", "2026-07-16 00:00:00") }
	expect(readWindowOf(gate, shown)).toEqual(shown.params)
	expect(readWindowOf(gate, null)).toEqual(gate.request.params)
	expect(readWindowOf(null, shown)).toBeUndefined()
})

describe("dashboard query planning", () => {
	const window = { startTime: "2026-07-15 12:00:00", endTime: "2026-07-15 18:00:00" }
	const selected = (value: string) => ({ value, isAll: false, options: [] })
	const plan = (orgId: string, service: string, region: string) => {
		const gate = planWidget({
			orgId,
			window,
			variables: {
				names: ["service", "region"],
				values: { service: selected(service), region: selected(region) },
			},
			dataSource: {
				kind: "query",
				resultShape: "timeseries",
				queries: [
					{
						id: "a",
						name: "A",
						dataSource: "logs",
						aggregation: "count",
						whereClause: "service.name = '$service'",
					},
				],
			},
		})
		if (gate._tag !== "Request") throw new Error(`Unexpected widget gate ${gate._tag}`)
		return gate.request
	}

	test("switching service or organization invalidates both the read and the displayed result", () => {
		const original = plan("org_a", "api", "eu")
		for (const changed of [plan("org_a", "worker", "eu"), plan("org_b", "api", "eu")]) {
			expect(changed.key).not.toEqual(original.key)
			expect(changed.shape).not.toEqual(original.shape)
		}
	})
})
