import { OrgId } from "@maple/domain"
import { Array as Arr, Schema, String as Str } from "effect"
import { expect as expectView, given, Mount, scene, text, withViewInputs } from "foldkit/scene"
import { ResolveThemeColors, ThemeMessage } from "@maple/views/charts/theme-colors"
import { describe, expect, test } from "vitest"
import type { PageContext } from "../../contract"
import { incidentRow, INCIDENT_ID, NOW, ORG, ruleRow } from "../../kit/alert-test-rows"
import { Message } from "./message"
import type { Model } from "./model"
import { init, update } from "./update"
import { breadcrumbsOf, view as pageView } from "./view"

const orgId = Schema.decodeSync(OrgId)(ORG)
const context: PageContext = { orgId, pinnedNamespace: null, timeZone: "UTC", hasAlertFlows: true }
const pageUpdate = (model: Model, message: Message) => update(model, message, context)
const view = withViewInputs(pageView, { context })()
const route = { _tag: "AlertIncident" as const, incidentId: INCIDENT_ID, search: {} }
const run = (model: Model, messages: ReadonlyArray<Message>) =>
	Arr.reduce(messages, model, (current, message) => pageUpdate(current, message).model)

const FLOW_ID = "0199d000-0000-7000-8000-000000000001"
const RUN_ID = "0199d000-0000-7000-8000-000000000002"

describe("alert incident opened by an alert flow", () => {
	test("is named after the flow and links to the flow and its run, with the rule that started it", () => {
		const model = run(init(route, context).model, [
			Message.ReadClock({ nowMs: NOW }),
			Message.UpdatedIncidents({
				orgId: ORG,
				rows: [
					incidentRow({ rule_name: "Checkout, confirmed", flow_id: FLOW_ID, flow_run_id: RUN_ID }),
				],
			}),
			Message.UpdatedRules({ orgId: ORG, rows: [ruleRow(2)] }),
		])
		scene(
			{ update: pageUpdate, view },
			given(model),
			Mount.resolve(ResolveThemeColors, ThemeMessage.ResolvedThemeColors({ colors: {} })),
			expectView(text("Checkout, confirmed")).toExist(),
			expectView(text("Alert flow")).toExist(),
			expectView(text("This run")).toExist(),
			expectView(text(/started by Rule 2/u)).toExist(),
		)
		expect(Arr.map(breadcrumbsOf(model), (crumb) => crumb.label)).toEqual([
			"Alerts",
			"Checkout, confirmed",
			"Incident",
		])
		expect(
			Arr.some(breadcrumbsOf(model), (crumb) => Str.includes("/alerts/flows/")(crumb.href ?? "")),
		).toBe(true)
	})

	test("once the org's alert flows are withdrawn, the incident links to its rule, not the flow", () => {
		const withdrawn: PageContext = { ...context, hasAlertFlows: false }
		const model = Arr.reduce(
			[
				Message.ReadClock({ nowMs: NOW }),
				Message.UpdatedIncidents({
					orgId: ORG,
					rows: [
						incidentRow({
							rule_name: "Checkout, confirmed",
							flow_id: FLOW_ID,
							flow_run_id: RUN_ID,
						}),
					],
				}),
				Message.UpdatedRules({ orgId: ORG, rows: [ruleRow(2)] }),
			],
			init(route, withdrawn).model,
			(current, message) => update(current, message, withdrawn).model,
		)
		scene(
			{
				update: (m: Model, msg: Message) => update(m, msg, withdrawn),
				view: withViewInputs(pageView, { context: withdrawn })(),
			},
			given(model),
			Mount.resolve(ResolveThemeColors, ThemeMessage.ResolvedThemeColors({ colors: {} })),
			expectView(text("This run")).not.toExist(),
		)
		expect(
			Arr.some(breadcrumbsOf(model), (crumb) => Str.includes("/alerts/flows/")(crumb.href ?? "")),
		).toBe(false)
	})
})
