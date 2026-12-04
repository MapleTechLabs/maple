// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { AlertFlowPublicId } from "@maple/domain/http/v2"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Array as Arr, Effect, Schema } from "effect"
import { defineNativePage } from "../../native/island"
import { FLOW, FLOW_ID, FLOWS, RUN } from "../../native/model/alerts/flows/test-fixtures"
import { flowEditorPageSpec } from "../../native/pages/alerts/flows/editor"
import { flowEditorIslandFixturePage } from "../../native/pages/alerts/flows/editor/fixtures"
import { flowsListPageSpec } from "../../native/pages/alerts/flows/list"
import { flowsListIslandFixturePage } from "../../native/pages/alerts/flows/list/fixtures"
import { flowRunPageSpec } from "../../native/pages/alerts/flows/run"
import { flowRunIslandFixturePage, RUN_URL_ID } from "../../native/pages/alerts/flows/run/fixtures"
import { AppRoute } from "../../route"
import type { LabData } from "../lab-state"
import { nativeShellLab } from "../native-shell-lab"

// `/lab/alert-flows?item=<state>&data=worst`: the alert flow list, canvas editor and run pages
// (Effect UI) inside the real shell, over the fixtures their tests read.

const ITEMS = [
	"list",
	"empty",
	"list-loading",
	"list-failed",
	"editor",
	"new",
	"invalid",
	"run",
	"run-flow-failed",
	"run-flow-deleted",
	"run-gone",
] as const
type Item = (typeof ITEMS)[number]

const WORST_NAME =
	"Checkout and payments correlated outage for the EU region, after-hours, with leadership on the last step"

const named = <A extends { readonly name: string }>(value: A, data: LabData): A =>
	data === "worst" ? { ...value, name: WORST_NAME } : value

const failure = (message: string) => Effect.fail(toLoadFailure(new Error(message)))
const gone = (code: string) => Effect.fail({ ...toLoadFailure(new Error("Not found")), code })

const listOf = (item: Item, data: LabData) => {
	switch (item) {
		case "empty":
			return Effect.succeed([])
		case "list-loading":
			return null
		case "list-failed":
			return failure("The API is down")
		default:
			return Effect.succeed(Arr.map(FLOWS, (flow, index) => (index === 0 ? named(flow, data) : flow)))
	}
}

const runPage = (item: Item, data: LabData) =>
	flowRunIslandFixturePage(
		item === "run-gone" ? gone("alert_flow_run_not_found") : Effect.succeed(RUN),
		item === "run-flow-failed"
			? failure("The API is down")
			: item === "run-flow-deleted"
				? gone("alert_flow_not_found")
				: Effect.succeed(named(FLOW, data)),
	)

const routeOf = (item: Item): AppRoute => {
	switch (item) {
		case "editor":
		case "invalid":
			return AppRoute.AlertFlow({ flowId: Schema.encodeSync(AlertFlowPublicId)(FLOW_ID) })
		case "new":
			return AppRoute.AlertFlowNew({ search: {} })
		case "run":
		case "run-flow-failed":
		case "run-flow-deleted":
		case "run-gone":
			return AppRoute.AlertFlowRun({ runId: RUN_URL_ID })
		default:
			return AppRoute.AlertFlows()
	}
}

export const lab = nativeShellLab("Alert flows", {
	path: "/lab/alert-flows",
	items: ITEMS,
	route: routeOf,
	orgId: "org_lab_alert_flows",
	page: (item, data) => {
		switch (item) {
			case "editor":
			case "new":
			case "invalid":
				return defineNativePage("AlertFlow", flowEditorIslandFixturePage(item), flowEditorPageSpec)
			case "run":
			case "run-flow-failed":
			case "run-flow-deleted":
			case "run-gone":
				return defineNativePage("AlertFlowRun", runPage(item, data), flowRunPageSpec)
			default:
				return defineNativePage(
					"AlertFlows",
					flowsListIslandFixturePage(listOf(item, data)),
					flowsListPageSpec,
				)
		}
	},
})
