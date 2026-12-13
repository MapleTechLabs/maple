import { QueryEngineValidationError } from "@maple/domain/http"
import {
	WarehouseDecodeError,
	WarehouseInvalidInputError,
	WarehouseQueryError,
	WarehouseUnreachableError,
} from "@maple/web-data/warehouse/effect-utils"
import { describe, expect, test } from "vitest"
import { isTransientWidgetError, planWidget } from "./widget-data"

const operation = "widget"

describe("which widget fetch failures are retried", () => {
	test("a dropped connection and a failed warehouse read are retried", () => {
		expect(isTransientWidgetError(new WarehouseUnreachableError({ operation, message: "offline" }))).toBe(
			true,
		)
		expect(isTransientWidgetError(new WarehouseQueryError({ operation, message: "502" }))).toBe(true)
	})

	test("a bad query, an unreadable answer and a too-wide range are not", () => {
		expect(isTransientWidgetError(new WarehouseInvalidInputError({ operation, message: "bad" }))).toBe(
			false,
		)
		expect(isTransientWidgetError(new WarehouseDecodeError({ operation, message: "shape" }))).toBe(false)
		expect(
			isTransientWidgetError(
				new QueryEngineValidationError({ message: "Time range too large", details: [] }),
			),
		).toBe(false)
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

	test("changing an unused dashboard variable leaves the request reusable", () => {
		const original = plan("org_a", "api", "eu")
		expect(plan("org_a", "api", "us")).toEqual(original)
		expect(original.params).toMatchObject({ queries: [{ whereClause: "service.name = 'api'" }] })
	})

	test("switching service or organization invalidates both the read and the displayed result", () => {
		const original = plan("org_a", "api", "eu")
		for (const changed of [plan("org_a", "worker", "eu"), plan("org_b", "api", "eu")]) {
			expect(changed.key).not.toEqual(original.key)
			expect(changed.shape).not.toEqual(original.shape)
		}
	})

	test("an unfinished metric widget waits for a metric selection", () => {
		const gate = planWidget({
			orgId: "org_a",
			window,
			dataSource: {
				kind: "query",
				resultShape: "timeseries",
				queries: [
					{ id: "p", name: "P95", dataSource: "metrics", aggregation: "p95", metricName: "" },
				],
			},
		})
		expect(gate).toMatchObject({ _tag: "Config", title: "No metric selected" })
	})
})
