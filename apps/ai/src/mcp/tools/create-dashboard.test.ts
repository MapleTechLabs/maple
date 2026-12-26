import { describe, expect, it } from "vitest"
import { buildBreakdownQuerySpec } from "@maple/query-engine/query-builder"
import { dataSourceQuerySet } from "@maple/widgets/dashboard"

import { buildSimpleWidgets, normalizeGroupBy } from "./create-dashboard"
import { Option } from "effect"

describe("normalizeGroupBy", () => {
	it("leaves builder tokens and aliases invalid for the source alone", () => {
		expect(normalizeGroupBy("service.name", "traces")).toBe("service.name")
		expect(normalizeGroupBy("span_name", "logs")).toBe("span_name")
		expect(normalizeGroupBy("attr.signal", "metrics")).toBe("attr.signal")
		expect(normalizeGroupBy("resource.host.name", "metrics")).toBe("resource.host.name")
	})
})

describe("buildSimpleWidgets", () => {
	const cpu = {
		title: "Idle CPU by host",
		source: "metrics" as const,
		metric_name: "system.cpu.utilization",
		metric_type: "gauge" as const,
		group_by: "resource.host.name",
		where: 'attr.state = "idle"',
		unit: "percent",
	}
	const { where: _where, ...withoutWhere } = cpu

	it("totals the number of a count and averages the rest", () => {
		const reduced = (metric: string) =>
			buildSimpleWidgets([{ title: "Orders", visualization: "stat", source: "traces", metric }])
		expect(reduced("count")).toMatchObject([
			{ dataSource: { transform: { reduceToValue: { aggregate: "sum" } } } },
		])
		expect(reduced("p95_duration")).toMatchObject([
			{ dataSource: { transform: { reduceToValue: { aggregate: "avg" } } } },
		])
	})

	it("accepts an attr.<key> group_by for logs", () => {
		{
			const widgets = buildSimpleWidgets([
				{ title: "Errors by tenant", source: "logs", group_by: "attr.tenantId" },
			])
			const draft = typeof widgets === "string" ? undefined : dataSourceQuerySet(widgets[0]?.dataSource)
			expect.soft(draft?.queries[0]?.groupBy).toEqual(["attr.tenantId"])
		}
		{
			// quotes service so a double quote cannot open a second clause
			const widgets = buildSimpleWidgets([{ ...withoutWhere, service: 'x" AND attr.a = "1' }])
			const draft = typeof widgets === "string" ? undefined : dataSourceQuerySet(widgets[0]?.dataSource)
			expect.soft(draft?.queries[0]?.whereClause).toBe(`service.name = 'x" AND attr.a = "1'`)
		}
		{
			// still scopes by the retired service_name, and prefers service when both are set
			const draftOf = (spec: Parameters<typeof buildSimpleWidgets>[0][number]) => {
				const widgets = buildSimpleWidgets([spec])
				return typeof widgets === "string" ? undefined : dataSourceQuerySet(widgets[0]?.dataSource)
			}
			expect
				.soft(draftOf({ ...withoutWhere, service_name: "old" })?.queries[0]?.whereClause)
				.toBe('service.name = "old"')
			expect
				.soft(
					draftOf({ ...withoutWhere, service: "new", service_name: "old" })?.queries[0]
						?.whereClause,
				)
				.toBe('service.name = "new"')
		}
		{
			// groups a traces widget by a span attribute
			const widgets = buildSimpleWidgets([
				{
					title: "Spans by namespace",
					source: "traces",
					visualization: "table",
					group_by: "attr.code.namespace",
				},
			])
			const draft = typeof widgets === "string" ? undefined : dataSourceQuerySet(widgets[0]?.dataSource)
			const query = draft?.queries[0]
			const spec = Option.getOrUndefined(
				Option.map(Option.fromUndefinedOr(query), buildBreakdownQuerySpec),
			)
			expect.soft(spec?.error ?? null).toBeNull()
			expect.soft(spec?.query).toMatchObject({
				source: "traces",
				groupBy: "attribute",
				filters: { groupByAttributeKeys: ["code.namespace"] },
			})
		}
	})
})
