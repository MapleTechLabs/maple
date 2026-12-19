import { describe, expect, it } from "vitest"
import { compileUnsafe } from "@maple-dev/effect-orm/clickhouse"
import { OrgId } from "@maple/domain"
import {
	vercelProjectRequestsSQL,
	vercelRequestTimeseriesSQL,
	vercelProjectBreakdownSQL,
} from "./vercel-infra"
import {
	vercelAiGatewayByModelSQL,
	vercelAiGatewaySummarySQL,
	vercelAiGatewayTimeseriesSQL,
} from "./vercel-ai-gateway"
import { vercelFunctionRoutesSQL, vercelFunctionRouteTimeseriesSQL } from "./vercel-functions"
import {
	vercelSpeedInsightsSQL,
	vercelWebAnalyticsSummarySQL,
	vercelWebAnalyticsTopSQL,
} from "./vercel-event-drains"

const window = {
	orgId: OrgId.make("org_1"),
	startTime: "2026-07-02 00:00:00",
	endTime: "2026-07-03 00:00:00",
}
const bucketed = { ...window, bucketSeconds: 300 }
const project = { ...window, projectId: "prj_1" }

describe("vercelProjectRequestsSQL", () => {
	it("counts only records with a request method as requests, per project", () => {
		const { sql } = compileUnsafe(vercelProjectRequestsSQL(), window)
		expect(sql).toContain("FROM logs")
		expect(sql).toContain("logs.OrgId = 'org_1'")
		expect(sql).toContain("ResourceAttributes['cloud.provider'] = 'vercel'")
		expect(sql).toContain("countIf(logs.LogAttributes['http.request.method'] != '') AS requests")
		expect(sql).toContain("BETWEEN 500 AND 599)) AS requests5xx")
		expect(sql).toContain("countIf(logs.SeverityNumber >= 17) AS errorLogs")
		expect(sql).toContain("GROUP BY projectId")
	})
})

describe("vercelRequestTimeseriesSQL", () => {
	it("escapes a project id", () => {
		const { sql } = compileUnsafe(vercelRequestTimeseriesSQL({ projectId: "prj_'x" }), bucketed)
		expect(sql).toContain("= 'prj_\\'x'")
	})
})

describe("vercelFunctionRouteTimeseriesSQL", () => {
	it("narrows to a route and to invocations that called a host only when asked", () => {
		const every = compileUnsafe(vercelFunctionRouteTimeseriesSQL(), {
			...bucketed,
			projectId: "prj_1",
		}).sql
		expect(every).toContain("traces.OrgId = 'org_1'")
		expect(every).not.toContain("hostCalls > 0")
		const narrowed = compileUnsafe(
			vercelFunctionRouteTimeseriesSQL({ route: "/api/checkout", host: "api.stripe.com" }),
			{ ...bucketed, projectId: "prj_1" },
		).sql
		expect(narrowed).toContain("t.route = '/api/checkout'")
		expect(narrowed).toContain("t.hostCalls > 0")
		expect(narrowed).toContain("'api.stripe.com'")
	})

	it("escapes a filter value", () => {
		const { sql } = compileUnsafe(vercelFunctionRouteTimeseriesSQL({ route: "/x'; DROP" }), {
			...bucketed,
			projectId: "prj_1",
		})
		expect(sql).not.toContain("'/x'; DROP'")
	})
})

describe("real users filters", () => {
	it("narrow the other Speed Insights groupings and Web Analytics tables, never their own", () => {
		const device = { dimension: "device", value: "mobile" } as const
		expect(
			compileUnsafe(vercelSpeedInsightsSQL("route", { projectId: "prj_1" }, device), window).sql,
		).toContain("= 'mobile'")
		expect(
			compileUnsafe(vercelSpeedInsightsSQL("device", { projectId: "prj_1" }, device), window).sql,
		).not.toContain("= 'mobile'")
		const country = { dimension: "country", value: "DE" } as const
		expect(
			compileUnsafe(vercelWebAnalyticsSummarySQL({ projectId: "prj_1" }, country), window).sql,
		).toContain("logs.LogAttributes['geo.country.iso_code'] = 'DE'")
		expect(
			compileUnsafe(vercelWebAnalyticsTopSQL("page", { projectId: "prj_1" }, country), window).sql,
		).toContain("= 'DE'")
		expect(
			compileUnsafe(vercelWebAnalyticsTopSQL("country", { projectId: "prj_1" }, country), window).sql,
		).not.toContain("= 'DE'")
	})
})

describe("request filters", () => {
	it("narrow the request series and the other breakdowns, never a breakdown by its own dimension", () => {
		const filter = { dimension: "region", value: "iad1" } as const
		expect(
			compileUnsafe(vercelRequestTimeseriesSQL({ projectId: "prj_1", filter }), bucketed).sql,
		).toContain("logs.LogAttributes['vercel.proxy.region'] = 'iad1'")
		expect(compileUnsafe(vercelProjectBreakdownSQL("path", "all", filter), project).sql).toContain(
			"logs.LogAttributes['vercel.proxy.region'] = 'iad1'",
		)
		expect(compileUnsafe(vercelProjectBreakdownSQL("region", "all", filter), project).sql).not.toContain(
			"= 'iad1'",
		)
	})
})

describe("vercelFunctionRoutesSQL", () => {
	it("escapes a project id", () => {
		const { sql } = compileUnsafe(vercelFunctionRoutesSQL(), { ...window, projectId: "prj_'x" })
		expect(sql).toContain("= 'prj_\\'x'")
	})
})

describe("Web Analytics", () => {
	it("ranks page views by referrer and custom events by name, skipping empty values", () => {
		const referrers = compileUnsafe(vercelWebAnalyticsTopSQL("referrer"), window).sql
		const events = compileUnsafe(vercelWebAnalyticsTopSQL("event", { projectId: "prj_1" }), window).sql
		expect(referrers).toContain("logs.LogAttributes['vercel.web_analytics.event.type'] = 'pageview'")
		expect(referrers).toContain("logs.LogAttributes['http.request.header.referer'] != ''")
		expect(events).toContain("logs.LogAttributes['vercel.web_analytics.event.type'] = 'event'")
		expect(events).toContain("logs.LogAttributes['vercel.web_analytics.event.name'] AS value")
		expect(events).toContain("ResourceAttributes['vercel.project.id'] = 'prj_1'")
	})
})

describe("AI Gateway", () => {
	it("counts gateway server spans, parented or not, and sums the USD cost", () => {
		const { sql } = compileUnsafe(vercelAiGatewaySummarySQL(), window)
		expect(sql).toContain("traces.ServiceName = 'ai-gateway'")
		expect(sql).toContain("traces.SpanKind = 'Server'")
		expect(sql).not.toContain("ParentSpanId")
		expect(sql).toContain("ResourceAttributes['service.namespace'] = 'vercel'")
		expect(sql).toContain(
			"sumIf(toFloat64OrZero(traces.SpanAttributes['vercel.ai_gateway.cost.total']), traces.SpanAttributes['vercel.ai_gateway.cost.currency'] IN ('', 'USD')) AS costUsd",
		)
		expect(sql).toContain("gen_ai.usage.input_tokens")
		expect(sql).toContain("gen_ai.usage.output_tokens")
	})

	it("scopes to the calling project when given", () => {
		const scope = { projectId: "prj_1" }
		const compiled = [
			compileUnsafe(vercelAiGatewaySummarySQL(scope), window).sql,
			compileUnsafe(vercelAiGatewayByModelSQL(scope), window).sql,
			compileUnsafe(vercelAiGatewayTimeseriesSQL(scope), bucketed).sql,
		]
		for (const sql of compiled) expect(sql).toContain("SpanAttributes['vercel.project.id'] = 'prj_1'")
	})
})
