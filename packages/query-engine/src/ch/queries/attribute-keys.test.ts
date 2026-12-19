import { describe, expect, it } from "vitest"
import { compileUnsafe } from "@maple-dev/effect-orm/clickhouse"
import {
	attributeKeysQuery,
	metricInstrumentationScopesQuery,
	metricScopedAttributeKeysQuery,
	resourceAttributeKeysQuery,
	resourceAttributeValuesQuery,
	serviceScopedAttributeKeysQuery,
} from "./attribute-keys"
import { OrgId } from "@maple/domain"
import { Array as Arr, String as Str } from "effect"

const baseParams = {
	orgId: OrgId.make("org_1"),
	startTime: "2024-01-01 00:00:00",
	endTime: "2024-01-02 00:00:00",
}

it("attributeKeysQuery", () => {
	{
		// restricts to the requested keys when given
		const q = attributeKeysQuery({ scope: "span", keys: ["messaging.destination.name", "user.id"] })
		const { sql } = compileUnsafe(q, baseParams)
		expect.soft(sql).toMatch(/AttributeKey IN \('messaging\.destination\.name', 'user\.id'\)/)
		expect.soft(sql).toContain("OrgId = 'org_1'")
	}
	{
		// interpolates the scope literal for resource
		const q = attributeKeysQuery({ scope: "resource" })
		const { sql } = compileUnsafe(q, baseParams)
		expect.soft(sql).toContain("AttributeScope = 'resource'")
		expect.soft(sql).not.toMatch(/__PARAM_\w+__/)
	}
	{
		// interpolates the scope literal for metric
		const q = attributeKeysQuery({ scope: "metric" })
		const { sql } = compileUnsafe(q, baseParams)
		expect.soft(sql).toContain("AttributeScope = 'metric'")
		expect.soft(sql).not.toMatch(/__PARAM_\w+__/)
	}
})

describe("a signal's resource attributes", () => {
	it("reads the trace scope as a plain literal, with no probe", () => {
		const { sql } = compileUnsafe(resourceAttributeKeysQuery({ signal: "traces" }), baseParams)
		expect(sql).toContain("AttributeScope = 'resource'")
		expect(sql).not.toContain("SELECT count()")
		// Values default to traces: the pipe behind `resource_attribute_values` is unchanged.
		const values = compileUnsafe(resourceAttributeValuesQuery({ attributeKey: "host.name" }), baseParams)
		expect(values.sql).not.toContain("SELECT count()")
	})

	it.each([
		["logs", "log_resource"],
		["metrics", "metric_resource"],
	] as const)("reads %s from their own scope, or the trace one where it holds nothing", (signal, scope) => {
		const keys = compileUnsafe(resourceAttributeKeysQuery({ signal, limit: 20 }), baseParams).sql
		const values = compileUnsafe(
			resourceAttributeValuesQuery({ attributeKey: "host.name", signal }),
			baseParams,
		).sql
		for (const sql of [keys, values]) {
			// The probe is one row of the key rollup, bounded to the org and the window.
			expect(sql).toContain(`attribute_keys_hourly.AttributeScope = '${scope}'\n        LIMIT 1)`)
			expect(sql).toContain(`> 0, '${scope}', 'resource'))`)
			expect(Arr.fromIterable(Str.matchAll(/OrgId = 'org_1'/g)(sql))).toHaveLength(2)
			expect(sql).not.toMatch(/__PARAM_\w+__/)
		}
		expect(keys).toContain("LIMIT 20")
		expect(values).toContain("AttributeKey = 'host.name'")
	})
})

const scopedParams = { ...baseParams, metricName: "http.server.duration" }

describe("metricScopedAttributeKeysQuery", () => {
	it("reads the raw table for the metric type and filters by MetricName", () => {
		const q = metricScopedAttributeKeysQuery({ metricType: "gauge" })
		const { sql } = compileUnsafe(q, scopedParams)
		expect(sql).toContain("FROM metrics_gauge")
		expect(sql).toContain("arrayJoin(mapKeys(metrics_gauge.Attributes)) AS attributeKey")
		expect(sql).toContain("count() AS usageCount")
		expect(sql).toContain("MetricName = 'http.server.duration'")
		expect(sql).toContain("OrgId = 'org_1'")
		expect(sql).toContain("GROUP BY attributeKey")
		expect(sql).toContain("LIMIT 200")
		expect(sql).not.toMatch(/__PARAM_\w+__/)
	})
})

describe("metricInstrumentationScopesQuery", () => {
	it("counts the metric's datapoints per scope name and version, busiest first", () => {
		const { sql } = compileUnsafe(
			metricInstrumentationScopesQuery({ metricType: "histogram" }),
			scopedParams,
		)
		expect(sql).toContain("FROM metrics_histogram")
		expect(sql).toContain("count() AS usageCount")
		expect(sql).toContain("MetricName = 'http.server.duration'")
		expect(sql).toContain("OrgId = 'org_1'")
		expect(sql).toContain("GROUP BY scopeName, scopeVersion")
		expect(sql).toContain("ORDER BY usageCount DESC")
		expect(sql).toContain("LIMIT 20")
		expect(sql).not.toMatch(/__PARAM_\w+__/)
	})
})

it("serviceScopedAttributeKeysQuery", () => {
	{
		// reads only the named service's spans, capped, from raw traces
		const q = serviceScopedAttributeKeysQuery({ scope: "span" })
		const { sql } = compileUnsafe(q, { ...baseParams, serviceName: "maple-ios" })
		expect.soft(sql).toContain("FROM traces")
		expect.soft(sql).toContain("ServiceName = 'maple-ios'")
		expect.soft(sql).toContain("OrgId = 'org_1'")
		expect.soft(sql).toContain("LIMIT 20000")
		expect.soft(sql).toContain("mapKeys(")
		expect.soft(sql).not.toContain("attribute_keys_hourly")
	}
	{
		// reads ResourceAttributes for the resource scope
		const q = serviceScopedAttributeKeysQuery({ scope: "resource" })
		const { sql } = compileUnsafe(q, { ...baseParams, serviceName: "api" })
		expect.soft(sql).toContain("ResourceAttributes")
		expect.soft(sql).not.toContain("SpanAttributes")
	}
})
