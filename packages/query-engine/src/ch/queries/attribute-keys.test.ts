import { describe, expect, it } from "vitest"
import { compileUnsafe } from "@maple-dev/effect-orm/clickhouse"
import {
	attributeKeysQuery,
	logAttributeValuesQuery,
	metricAttributeValuesQuery,
	metricInstrumentationScopesQuery,
	metricScopedAttributeKeysQuery,
	metricScopedAttributeValuesQuery,
	resourceAttributeKeysQuery,
	resourceAttributeValuesQuery,
	serviceScopedAttributeKeysQuery,
	serviceScopedAttributeValuesQuery,
	spanAttributeValuesQuery,
} from "./attribute-keys"
import { OrgId } from "@maple/domain"
import { Array as Arr, String as Str } from "effect"

const baseParams = {
	orgId: OrgId.make("org_1"),
	startTime: "2024-01-01 00:00:00",
	endTime: "2024-01-02 00:00:00",
}

describe("attributeKeysQuery", () => {
	it("compiles basic attribute keys query", () => {
		const q = attributeKeysQuery({ scope: "span" })
		const { sql } = compileUnsafe(q, baseParams)
		expect(sql).toContain("FROM attribute_keys_hourly")
		expect(sql).toContain("sum(attribute_keys_hourly.UsageCount) AS usageCount")
		expect(sql).toContain("AttributeScope = 'span'")
		expect(sql).toContain("GROUP BY attributeKey")
		expect(sql).toContain("LIMIT 200")
		expect(sql).not.toMatch(/__PARAM_\w+__/)
	})

	it("restricts to the requested keys when given", () => {
		const q = attributeKeysQuery({ scope: "span", keys: ["messaging.destination.name", "user.id"] })
		const { sql } = compileUnsafe(q, baseParams)
		expect(sql).toMatch(/AttributeKey IN \('messaging\.destination\.name', 'user\.id'\)/)
		expect(sql).toContain("OrgId = 'org_1'")
	})

	it("interpolates the scope literal for resource", () => {
		const q = attributeKeysQuery({ scope: "resource" })
		const { sql } = compileUnsafe(q, baseParams)
		expect(sql).toContain("AttributeScope = 'resource'")
		expect(sql).not.toMatch(/__PARAM_\w+__/)
	})

	it("interpolates the scope literal for metric", () => {
		const q = attributeKeysQuery({ scope: "metric" })
		const { sql } = compileUnsafe(q, baseParams)
		expect(sql).toContain("AttributeScope = 'metric'")
		expect(sql).not.toMatch(/__PARAM_\w+__/)
	})

	it("applies custom limit", () => {
		const q = attributeKeysQuery({ scope: "resource", limit: 50 })
		const { sql } = compileUnsafe(q, baseParams)
		expect(sql).toContain("LIMIT 50")
	})
})

describe("spanAttributeValuesQuery", () => {
	it("compiles span attribute values", () => {
		const q = spanAttributeValuesQuery({ attributeKey: "http.method" })
		const { sql } = compileUnsafe(q, baseParams)
		expect(sql).toContain("FROM attribute_values_hourly")
		expect(sql).toContain("sum(attribute_values_hourly.UsageCount) AS usageCount")
		expect(sql).toContain("AttributeScope = 'span'")
		expect(sql).toContain("AttributeKey = 'http.method'")
		expect(sql).toContain("GROUP BY attributeValue")
		expect(sql).toContain("LIMIT 50")
	})

	it("applies custom limit", () => {
		const q = spanAttributeValuesQuery({ attributeKey: "http.method", limit: 100 })
		const { sql } = compileUnsafe(q, baseParams)
		expect(sql).toContain("LIMIT 100")
	})
})

describe("resourceAttributeValuesQuery", () => {
	it("compiles resource attribute values", () => {
		const q = resourceAttributeValuesQuery({ attributeKey: "host.name" })
		const { sql } = compileUnsafe(q, baseParams)
		expect(sql).toContain("FROM attribute_values_hourly")
		expect(sql).toContain("AttributeScope = 'resource'")
		expect(sql).toContain("AttributeKey = 'host.name'")
		expect(sql).toContain("GROUP BY attributeValue")
	})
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

describe("logAttributeValuesQuery", () => {
	it("compiles log attribute values", () => {
		const q = logAttributeValuesQuery({ attributeKey: "user.id" })
		const { sql } = compileUnsafe(q, baseParams)
		expect(sql).toContain("FROM attribute_values_hourly")
		expect(sql).toContain("AttributeScope = 'log'")
		expect(sql).toContain("AttributeKey = 'user.id'")
		expect(sql).toContain("LIMIT 50")
	})
})

describe("metricAttributeValuesQuery", () => {
	it("compiles metric attribute values", () => {
		const q = metricAttributeValuesQuery({ attributeKey: "deployment.environment" })
		const { sql } = compileUnsafe(q, baseParams)
		expect(sql).toContain("FROM attribute_values_hourly")
		expect(sql).toContain("AttributeScope = 'metric'")
		expect(sql).toContain("AttributeKey = 'deployment.environment'")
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

	it("resolves each metric type to its table", () => {
		for (const [metricType, tableName] of [
			["sum", "metrics_sum"],
			["histogram", "metrics_histogram"],
			["exponential_histogram", "metrics_exponential_histogram"],
		] as const) {
			const { sql } = compileUnsafe(metricScopedAttributeKeysQuery({ metricType }), scopedParams)
			expect(sql).toContain(`FROM ${tableName}`)
		}
	})

	it("applies custom limit", () => {
		const q = metricScopedAttributeKeysQuery({ metricType: "sum", limit: 25 })
		const { sql } = compileUnsafe(q, scopedParams)
		expect(sql).toContain("LIMIT 25")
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

	it.each([
		["sum", "metrics_sum"],
		["gauge", "metrics_gauge"],
		["exponential_histogram", "metrics_exponential_histogram"],
	] as const)("reads a %s metric from %s and takes a limit", (metricType, tableName) => {
		const { sql } = compileUnsafe(
			metricInstrumentationScopesQuery({ metricType, limit: 5 }),
			scopedParams,
		)
		expect(sql).toContain(`FROM ${tableName}`)
		expect(sql).toContain("LIMIT 5")
	})
})

describe("metricScopedAttributeValuesQuery", () => {
	it("groups by the map value for the requested key, filtered by MetricName", () => {
		const q = metricScopedAttributeValuesQuery({
			metricType: "sum",
			attributeKey: "deployment.environment",
		})
		const { sql } = compileUnsafe(q, scopedParams)
		expect(sql).toContain("FROM metrics_sum")
		expect(sql).toContain("MetricName = 'http.server.duration'")
		expect(sql).toContain("Attributes['deployment.environment'] != ''")
		expect(sql).toContain("GROUP BY attributeValue")
		expect(sql).toContain("LIMIT 50")
		expect(sql).not.toMatch(/__PARAM_\w+__/)
	})

	it("reads resource attributes across several named metrics", () => {
		const q = metricScopedAttributeValuesQuery({
			metricType: "gauge",
			scope: "resource",
			metricNames: ["gcp.cloud_run.container.instance.count", "gcp.cloud_sql.cpu.utilization"],
			attributeKey: "cloud.account.id",
		})
		const { sql } = compileUnsafe(q, baseParams)
		expect(sql).toContain("FROM metrics_gauge")
		// oxlint-disable-next-line test-slop/no-sql-text-pin -- scope picks the map column; the negated Attributes check pairs with it
		expect(sql).toContain("ResourceAttributes['cloud.account.id'] AS attributeValue")
		expect(sql).toContain(
			"MetricName IN ('gcp.cloud_run.container.instance.count', 'gcp.cloud_sql.cpu.utilization')",
		)
		expect(sql).not.toMatch(/\bAttributes\['/)
		expect(sql).not.toMatch(/__PARAM_\w+__/)
	})
})

// The pickers cap their rows, so the usage order decides which keys survive the LIMIT.
describe("attribute pickers rank by usage", () => {
	const pickers: ReadonlyArray<readonly [string, () => string]> = [
		["attributeKeysQuery", () => compileUnsafe(attributeKeysQuery({ scope: "span" }), baseParams).sql],
		[
			"spanAttributeValuesQuery",
			() => compileUnsafe(spanAttributeValuesQuery({ attributeKey: "http.method" }), baseParams).sql,
		],
		[
			"resourceAttributeValuesQuery",
			() => compileUnsafe(resourceAttributeValuesQuery({ attributeKey: "host.name" }), baseParams).sql,
		],
		[
			"metricScopedAttributeKeysQuery",
			() => compileUnsafe(metricScopedAttributeKeysQuery({ metricType: "gauge" }), scopedParams).sql,
		],
		[
			"metricScopedAttributeValuesQuery",
			() =>
				compileUnsafe(
					metricScopedAttributeValuesQuery({
						metricType: "sum",
						attributeKey: "deployment.environment",
					}),
					scopedParams,
				).sql,
		],
	]
	for (const [name, compile] of pickers) {
		it(name, () => {
			const sql = compile()
			expect(sql).toContain("ORDER BY usageCount DESC")
		})
	}
})

describe("serviceScopedAttributeKeysQuery", () => {
	it("reads only the named service's spans, capped, from raw traces", () => {
		const q = serviceScopedAttributeKeysQuery({ scope: "span" })
		const { sql } = compileUnsafe(q, { ...baseParams, serviceName: "maple-ios" })
		expect(sql).toContain("FROM traces")
		expect(sql).toContain("ServiceName = 'maple-ios'")
		expect(sql).toContain("OrgId = 'org_1'")
		expect(sql).toContain("LIMIT 20000")
		expect(sql).toContain("mapKeys(")
		expect(sql).not.toContain("attribute_keys_hourly")
	})

	it("reads ResourceAttributes for the resource scope", () => {
		const q = serviceScopedAttributeKeysQuery({ scope: "resource" })
		const { sql } = compileUnsafe(q, { ...baseParams, serviceName: "api" })
		expect(sql).toContain("ResourceAttributes")
		expect(sql).not.toContain("SpanAttributes")
	})
})

describe("serviceScopedAttributeValuesQuery", () => {
	it("lists one key's values for the service", () => {
		const q = serviceScopedAttributeValuesQuery({ scope: "span", attributeKey: "http.route" })
		const { sql } = compileUnsafe(q, { ...baseParams, serviceName: "api" })
		expect(sql).toContain("ServiceName = 'api'")
		expect(sql).toContain("'http.route'")
	})
})
