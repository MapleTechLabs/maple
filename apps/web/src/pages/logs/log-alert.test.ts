import { defaultRuleForm } from "@maple/web-data/alerts/form-utils"
import type { LogsQuery } from "@maple/views/logs/explorer/query"
import { buildTimeseriesQuerySpec } from "@maple/query-client/query-builder"
import { Array as Arr, Option } from "effect"
import { expect, it } from "vitest"
import { createWidgetAlertPrefill } from "../alerts/model/shared/widget-prefill"
import { decodeChartParam } from "../alerts/rule-editor/form"
import { logAlertHref } from "./log-alert"

const prefillOf = (query: LogsQuery, pin: string | null = null) => {
	const href = Option.getOrThrow(logAlertHref(query, pin))
	const raw = new URL(href, "https://maple.test").searchParams.get("chart") ?? ""
	return createWidgetAlertPrefill(Option.getOrThrow(decodeChartParam(raw)).widget, defaultRuleForm())
}

it("starts a rule that counts the logs the page shows", () => {
	const { form, notices } = prefillOf(
		{
			services: ["checkout"],
			severities: ["ERROR"],
			search: 'card "declined"',
			deploymentEnvs: ["production"],
			attrs: ["log:http.route=/pay"],
		},
		"shop",
	)
	expect(notices).toEqual([])
	expect(form.name).toBe("Alert - ERROR logs from checkout")
	expect(buildTimeseriesQuerySpec(form.queryBuilderDraft).query).toMatchObject({
		filters: {
			serviceName: "checkout",
			severity: "ERROR",
			search: 'card "declined"',
			attributeFilters: [{ key: "http.route", value: "/pay" }],
			resourceAttributeFilters: [
				{ key: "deployment.environment", value: "production" },
				{ key: "service.namespace", value: "shop" },
			],
		},
	})
})

it("keeps the one severity an advanced filter names, which the list reads in every spelling", () => {
	const { form, notices } = prefillOf({ whereClause: 'severity = "ERROR"', severities: ["ERROR"] })
	expect(notices).toEqual([])
	expect(buildTimeseriesQuerySpec(form.queryBuilderDraft).query).toMatchObject({
		filters: { severity: "ERROR" },
	})
})

it("keeps several services, and says which severity filter a rule cannot hold", () => {
	const services = prefillOf({ services: ["cart", "checkout"] })
	expect(services.notices).toEqual([])
	expect(buildTimeseriesQuerySpec(services.form.queryBuilderDraft).query).toMatchObject({
		filters: {
			resourceAttributeFilters: [{ key: "service.name", value: "cart", or: [{ value: "checkout" }] }],
		},
	})
	const said = (query: LogsQuery) =>
		Arr.join(
			Arr.map(prefillOf(query).notices, (notice) => notice.message),
			" ",
		)
	expect(said({ severities: ["ERROR", "FATAL"] })).toContain("severity = ERROR OR severity = FATAL")
	expect(said({ minSeverity: 13 })).toContain("min_severity")
})

it("offers no rule on an unfiltered stream or one trace's logs", () => {
	expect(Option.isNone(logAlertHref({}, null))).toBe(true)
	expect(Option.isNone(logAlertHref({ traceId: "abc", search: "x" }, null))).toBe(true)
})
