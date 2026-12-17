import { createQueryDraft, resetQueryForDataSource } from "@maple/query-client/query-builder"
import { describe, expect, test } from "vitest"
import { applyQueryChange } from "./change"
import { declaredUnits, pageTemporalities, pickedMetric, reportedTemporalities } from "./metric-options"

const OPTIONS = [
	{ value: "shop.orders.created::sum", label: "shop.orders.created (sum)", isMonotonic: true, unit: "" },
	{
		value: "process.cpu.utilization::gauge",
		label: "process.cpu.utilization (gauge)",
		isMonotonic: false,
		unit: "1",
	},
]

describe("metric picker", () => {
	test("a picked metric takes its monotonicity from the listed option and resets the aggregation", () => {
		const change = pickedMetric("shop.orders.created::sum", OPTIONS)
		expect(change).toEqual({
			_tag: "SetMetric",
			metricName: "shop.orders.created",
			metricType: "sum",
			isMonotonic: true,
		})
		const query = resetQueryForDataSource(createQueryDraft(0), "metrics")
		const picked = change === null ? query : applyQueryChange({ ...query, aggregation: "avg" }, change)
		expect(picked.dataSource === "metrics" ? picked.metricName : null).toBe("shop.orders.created")
		expect(picked.aggregation).not.toBe("avg")
	})

	test("picking a counter that reports running totals moves an aggregation of sum to rate", () => {
		const pick = (
			temporalities: ReadonlyArray<"delta" | "cumulative"> | undefined,
			aggregation: string,
		) => {
			const option = {
				value: "shop.orders.created::sum",
				label: "shop.orders.created (sum)",
				isMonotonic: true,
				unit: "",
				temporalities,
			}
			const change = pickedMetric(option.value, [option])
			const query = resetQueryForDataSource(createQueryDraft(0), "metrics")
			return change === null ? null : applyQueryChange({ ...query, aggregation }, change).aggregation
		}
		// Cumulative only: sum adds the same total once per sample, so the draft leaves it.
		expect(pick(["cumulative"], "sum")).toBe("rate")
		expect(pick(["cumulative"], "increase")).toBe("increase")
		// Deltas, a mix, or no known temporality: sum stays the user's choice.
		expect(pick(["delta"], "sum")).toBe("sum")
		expect(pick(["delta", "cumulative"], "sum")).toBe("sum")
		expect(pick([], "sum")).toBe("sum")
		expect(pick(undefined, "sum")).toBe("sum")
	})

	test("a metric's temporalities are every one any of its services reports", () => {
		const row = (metricName: string, temporalities: ReadonlyArray<"delta" | "cumulative">) => ({
			metricName,
			metricType: "sum",
			temporalities,
		})
		expect(
			reportedTemporalities([
				row("jobs.processed", ["cumulative"]),
				row("jobs.processed", ["delta", "cumulative"]),
				row("jobs.queued", []),
			]),
		).toEqual({ "jobs.processed::sum": ["cumulative", "delta"], "jobs.queued::sum": [] })
	})

	test("a full catalog page names no metric's temporalities: a cut row could hold the other one", () => {
		const row = (serviceName: string) => ({
			metricName: "jobs.processed",
			metricType: "sum",
			serviceName,
			temporalities: ["cumulative" as const],
		})
		const rows = [row("api"), row("worker")]
		expect(pageTemporalities(rows, 3)).toEqual({ "jobs.processed::sum": ["cumulative"] })
		// Two rows on a page of two: a third service, reporting deltas, may be past the cut.
		expect(pageTemporalities(rows, 2)).toEqual({})
	})

	test("a metric's unit is the first one any of its services declares", () => {
		const row = (metricName: string, metricType: string, metricUnit: string) => ({
			metricName,
			metricType,
			metricUnit,
		})
		// One catalog row per service: the newest service reports no unit, an older one does.
		expect(
			declaredUnits([
				row("http.server.request.duration", "histogram", ""),
				row("http.server.request.duration", "histogram", "s"),
				row("http.server.request.duration", "histogram", "ms"),
				row("http.server.request.duration", "gauge", " "),
				row("queue.items", "gauge", ""),
			]),
		).toEqual({ "http.server.request.duration::histogram": "s" })
	})

	test("a value that is not name::type picks nothing", () => {
		expect(pickedMetric("orders", OPTIONS)).toBeNull()
		expect(pickedMetric("orders::counter", OPTIONS)).toBeNull()
	})

	test("picking group-by fields turns the breakdown on, clearing them turns it off", () => {
		const query = resetQueryForDataSource(createQueryDraft(0), "metrics")
		const grouped = applyQueryChange(query, {
			_tag: "SetGroupBy",
			groupBy: ["attr.namespace", "resource.host.name"],
		})
		expect([grouped.groupBy, grouped.addOns.groupBy]).toEqual([
			["attr.namespace", "resource.host.name"],
			true,
		])
		const off = applyQueryChange(grouped, { _tag: "SetGroupBy", groupBy: [] })
		expect([off.groupBy, off.addOns.groupBy]).toEqual([[], false])
	})

	test("the across select stores the space aggregation", () => {
		const query = resetQueryForDataSource(createQueryDraft(0), "metrics")
		const maxed = applyQueryChange(query, { _tag: "SetSpaceAggregation", aggregation: "max" })
		expect(maxed.dataSource === "metrics" ? maxed.spaceAggregation : null).toBe("max")
	})
})
