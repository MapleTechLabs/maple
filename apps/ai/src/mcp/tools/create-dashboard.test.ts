import { describe, expect, it } from "vitest"
import { buildBreakdownQuerySpec } from "@maple/query-engine/query-builder"
import { dataSourceQuerySet } from "@maple/widgets/dashboard"
import { chartDisplayForMetric } from "@maple/backend/dashboard-templates/helpers"
import { buildSimpleWidgets, normalizeGroupBy } from "./create-dashboard"

describe("normalizeGroupBy", () => {
	it("accepts query_data spellings", () => {
		expect(normalizeGroupBy("service", "traces")).toBe("service.name")
		expect(normalizeGroupBy("span_name", "traces")).toBe("span.name")
		expect(normalizeGroupBy("event_name", "product_events")).toBe("event.name")
	})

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

	it("accepts a resource.<key> group_by where the query builder has one", () => {
		expect(typeof buildSimpleWidgets([cpu])).not.toBe("string")
		for (const source of ["logs", "traces"] as const) {
			const { metric_name: _name, metric_type: _type, where: _clause, ...spec } = cpu
			expect(typeof buildSimpleWidgets([{ ...spec, source }]), source).not.toBe("string")
		}
		expect(buildSimpleWidgets([{ ...cpu, source: "product_events" }])).toContain(
			'invalid group_by "resource.host.name"',
		)
	})

	it("draws an apdex widget as lines, since scores do not stack", () => {
		const widgets = buildSimpleWidgets([{ title: "Apdex", source: "traces", metric: "apdex" }])
		const display = typeof widgets === "string" ? undefined : widgets[0]?.display
		expect(display).toMatchObject({ chartId: chartDisplayForMetric("p95_duration").chartId })
		expect(display?.stacked).not.toBe(true)
	})

	it("accepts an attr.<key> group_by for logs", () => {
		const widgets = buildSimpleWidgets([
			{ title: "Errors by tenant", source: "logs", group_by: "attr.tenantId" },
		])
		const draft = typeof widgets === "string" ? undefined : dataSourceQuerySet(widgets[0]?.dataSource)
		expect(draft?.queries[0]?.groupBy).toEqual(["attr.tenantId"])
	})

	it("AND-s a where clause with service into the query draft", () => {
		const widgets = buildSimpleWidgets([{ ...cpu, service: "node" }])
		const draft = typeof widgets === "string" ? undefined : dataSourceQuerySet(widgets[0]?.dataSource)
		expect(draft?.queries[0]?.whereClause).toBe('service.name = "node" AND attr.state = "idle"')
	})

	it("quotes service so a double quote cannot open a second clause", () => {
		const widgets = buildSimpleWidgets([{ ...withoutWhere, service: 'x" AND attr.a = "1' }])
		const draft = typeof widgets === "string" ? undefined : dataSourceQuerySet(widgets[0]?.dataSource)
		expect(draft?.queries[0]?.whereClause).toBe(`service.name = 'x" AND attr.a = "1'`)
	})

	it("still scopes by the retired service_name, and prefers service when both are set", () => {
		const draftOf = (spec: Parameters<typeof buildSimpleWidgets>[0][number]) => {
			const widgets = buildSimpleWidgets([spec])
			return typeof widgets === "string" ? undefined : dataSourceQuerySet(widgets[0]?.dataSource)
		}
		expect(draftOf({ ...withoutWhere, service_name: "old" })?.queries[0]?.whereClause).toBe(
			'service.name = "old"',
		)
		expect(
			draftOf({ ...withoutWhere, service: "new", service_name: "old" })?.queries[0]?.whereClause,
		).toBe('service.name = "new"')
	})

	it("rejects a where clause on a list widget instead of dropping it", () => {
		const result = buildSimpleWidgets([
			{ title: "Recent logs", source: "logs", visualization: "list", where: 'attr.a = "1"' },
		])
		expect(result).toContain("where is not supported on list widgets")
	})

	it("groups a traces widget by a span attribute", () => {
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
		const spec = query === undefined ? undefined : buildBreakdownQuerySpec(query)
		expect(spec?.error ?? null).toBeNull()
		expect(spec?.query).toMatchObject({
			source: "traces",
			groupBy: "attribute",
			filters: { groupByAttributeKeys: ["code.namespace"] },
		})
	})
})
