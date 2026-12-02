// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Array as Arr, Option } from "effect"
import { defineNativePage } from "../../native/island"
import { uptimeMonitorPageSpec } from "../../native/pages/alerts/uptime-monitor"
import { uptimeMonitorIslandFixturePage } from "../../native/pages/alerts/uptime-monitor/fixtures"
import { CHECK_EVERY_MS } from "../../native/pages/alerts/uptime-monitor/stats-fixture"
import {
	rawMonitorIdOf,
	type UptimeAnswers,
	UPTIME_STATES,
} from "../../native/pages/alerts/uptime-monitor/states"
import { AppRoute } from "../../route"
import type { LabData } from "../native-shell-program"
import { nativeShellLab } from "../native-shell-lab"

// `/lab/uptime?item=<state>&data=worst`: the uptime monitor page (Effect UI) inside the real shell,
// over the states its parity baselines are drawn from, with checks shaped like production (every
// 100 s from 14 hours ago, TTFB carrying the time, a 90-minute stop, a few failures).

const ITEMS = [
	"http",
	"http-1h",
	"http-7d",
	"down",
	"paused",
	"tcp",
	"heartbeat",
	"certificate-expiring",
	"failed-checks",
	"stats-failed",
	"charts-failed",
	"no-checks",
	"member",
	"loading",
	"not-found",
] as const

const WORST_NAME = "checkout-api-eu-west-production-primary-health-endpoint-behind-the-load-balancer"

const answersOf = (item: (typeof ITEMS)[number], data: LabData): UptimeAnswers => {
	const found = Option.getOrElse(
		Option.map(
			Arr.findFirst(UPTIME_STATES, ([name]) => name === item),
			([, answers]) => answers,
		),
		(): UptimeAnswers => ({}),
	)
	const dense: UptimeAnswers = { ...found, checkEveryMs: CHECK_EVERY_MS }
	return data === "worst" && dense.monitor !== undefined && "ok" in dense.monitor
		? { ...dense, monitor: { ok: { ...dense.monitor.ok, name: WORST_NAME } } }
		: dense
}

export const lab = nativeShellLab("Uptime monitor", {
	path: "/lab/uptime",
	items: ITEMS,
	route: AppRoute.AlertsUptimeMonitor({ monitorId: rawMonitorIdOf({}), search: {} }),
	orgId: "org_lab_uptime",
	page: (item, data) => {
		const answers = answersOf(item, data)
		return defineNativePage("AlertsUptimeMonitor", uptimeMonitorIslandFixturePage(answers), {
			...uptimeMonitorPageSpec,
			props: (_route, envelope) => ({
				monitorId: rawMonitorIdOf(answers),
				...envelope,
				// The grants come from the session, as with Clerk.
				context: { ...envelope.context, requiresSession: true },
			}),
		})
	},
})
