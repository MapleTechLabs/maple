import { defaultRuleForm } from "@maple/web-data/alerts/form-utils"
import { buildTimeseriesQuerySpec } from "@maple/query-client/query-builder"
import { Option } from "effect"
import { expect, it } from "vitest"
import { createWidgetAlertPrefill } from "../alerts/model/shared/widget-prefill"
import { decodeChartParam } from "../alerts/rule-editor/form"
import { serviceAlertHref } from "./service-alert"

const paramsOf = (href: string) => new URL(href, "https://maple.test").searchParams

const prefillOf = (href: string) =>
	createWidgetAlertPrefill(
		Option.getOrThrow(decodeChartParam(paramsOf(href).get("chart") ?? "")).widget,
		defaultRuleForm(),
	)

it("keeps the environment and the endpoint the page is on", () => {
	const { form, notices } = prefillOf(
		serviceAlertHref("checkout", { environments: ["production"] }, "POST /pay"),
	)
	expect(notices).toEqual([])
	expect(form.name).toBe("Alert - Error rate of POST /pay in production")
	const query = buildTimeseriesQuerySpec(form.queryBuilderDraft).query
	expect(query).toMatchObject({
		metric: "error_rate",
		filters: { serviceName: "checkout", spanName: "POST /pay", environments: ["production"] },
	})
})

it("keeps the named environments beside spans that name none", () => {
	const { form } = prefillOf(serviceAlertHref("checkout", { environments: ["production", "unknown"] }))
	expect(form.name).toBe("Alert - Error rate of checkout in production")
	expect(buildTimeseriesQuerySpec(form.queryBuilderDraft).query).toMatchObject({
		filters: { serviceName: "checkout", environments: ["production"] },
	})
})

it("starts the plain service rule when every environment is shown", () => {
	expect(paramsOf(serviceAlertHref("checkout", {})).get("serviceName")).toBe("checkout")
	expect(paramsOf(serviceAlertHref("checkout", { environments: ["unknown"] })).has("chart")).toBe(false)
})
