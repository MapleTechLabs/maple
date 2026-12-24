import { WarehouseQueryError, WarehouseUnreachableError } from "@maple/web-data/warehouse/effect-utils"
import { describe, expect, test } from "vitest"
import { isTransientWidgetError, planWidget, toReadyData } from "./widget-data"

const operation = "widget"

describe("which widget fetch failures are retried", () => {
	test("a dropped connection and a failed warehouse read are retried", () => {
		expect(isTransientWidgetError(new WarehouseUnreachableError({ operation, message: "offline" }))).toBe(
			true,
		)
		expect(isTransientWidgetError(new WarehouseQueryError({ operation, message: "502" }))).toBe(true)
	})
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

test("a stat reads its series when the first bucket held no reading", () => {
	const rows = [{ bucket: "00:00" }, { bucket: "00:05", A: 130 }, { bucket: "00:10", A: 90 }]
	expect(toReadyData(rows, { reduceToValue: { field: "value", aggregate: "max" } })).toEqual({
		_tag: "Value",
		value: 130,
	})
})
