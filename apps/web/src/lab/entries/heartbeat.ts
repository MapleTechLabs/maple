// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Array as Arr, Option } from "effect"
import { defineNativePage } from "../../native/island"
import { uptimeMonitorPageSpec } from "../../native/pages/alerts/uptime-monitor"
import { uptimeMonitorIslandFixturePage } from "../../native/pages/alerts/uptime-monitor/fixtures"
import {
	rawMonitorIdOf,
	type UptimeAnswers,
	UPTIME_STATES,
} from "../../native/pages/alerts/uptime-monitor/states"
import { AppRoute } from "../../route"
import { nativeShellLab } from "../native-shell-lab"

// `/lab/heartbeat`: a nightly job's heartbeat monitor page (Effect UI) with its Ping URL panel, over
// fixtures. Its create form is `/lab/uptime-form?item=heartbeat`.

const ITEMS = ["nightly"] as const

const answers: UptimeAnswers = Option.getOrElse(
	Option.map(
		Arr.findFirst(UPTIME_STATES, ([name]) => name === "heartbeat-nightly"),
		([, found]) => found,
	),
	(): UptimeAnswers => ({}),
)

export const lab = nativeShellLab("Heartbeat monitor", {
	path: "/lab/heartbeat",
	items: ITEMS,
	route: AppRoute.AlertsUptimeMonitor({ monitorId: rawMonitorIdOf(answers), search: {} }),
	orgId: "org_lab_heartbeat",
	page: () =>
		defineNativePage("AlertsUptimeMonitor", uptimeMonitorIslandFixturePage(answers), {
			...uptimeMonitorPageSpec,
			props: (_route, envelope) => ({
				monitorId: rawMonitorIdOf(answers),
				...envelope,
				context: { ...envelope.context, requiresSession: true },
			}),
		}),
})
