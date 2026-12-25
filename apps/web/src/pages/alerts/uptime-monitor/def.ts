/** The uptime monitor page's component: props, Model, reads, and what is derived from them. */
import type { UptimeMonitorId } from "@maple/domain"
import type { V2UptimeMonitor } from "@maple/domain/http/v2"
import type { LoadFailure } from "@maple/views/data/load-failure"
import type { AsyncResult } from "effect/reactivity"
import * as Policy from "@maple/domain/policy"
import { Html } from "effect/ui/html"
import * as Chart from "@maple/views/charts/chart"
import { LATENCY_SERIES } from "@maple/views/charts/fixed-metric-series"
import { Array as Arr, Option, Schema } from "effect"
import { monitorIdFromUrl, uptimeTabHref } from "../../../kit/uptime/commands"
import type { BreadcrumbEntry } from "../../../breadcrumb"
import { nativePageProps } from "../../../context"
import { AlertDestinationRows, RetrieveUptimeMonitor } from "../../../queries/alerts"
import { LoadChartRuntime, ReadThemeColors } from "../../../queries/chart-env"
import { AlertIncidentRows } from "../../../queries/overview"
import { ReadSessionGrants } from "../../../queries/session-grants"
import { UptimeCheckStats } from "../../../queries/uptime"
import { UptimeMonitorMessage as Msg } from "./messages"
import { ChecksFilter, type CheckStats, UptimeWindow } from "./stats"
import { latestValueOf, successValueOf as valueOf } from "../../../queries/result"

/** `monitorId` is the URL segment as written. */
export const UptimeMonitorProps = nativePageProps({ monitorId: Schema.String })
export type UptimeMonitorProps = typeof UptimeMonitorProps.Type

/** The H1 names the monitor, so the trail stops at the tab. */
export const UPTIME_MONITOR_BREADCRUMBS: ReadonlyArray<BreadcrumbEntry> = [
	{ label: "Alerts", href: "/alerts" },
	{ label: "Uptime", href: uptimeTabHref() },
]

/** An HTTP check's phases in the order they happen, which is also the stack order from the axis up. */
export const PHASES = [
	{ key: "dnsMs", label: "DNS", token: "--chart-1" },
	{ key: "connectMs", label: "Connect", token: "--chart-2" },
	{ key: "tlsMs", label: "TLS", token: "--chart-3" },
	{ key: "ttfbMs", label: "TTFB", token: "--chart-4" },
	{ key: "transferMs", label: "Transfer", token: "--chart-5" },
] as const

/** The tokens the charts resolve: the latency series, the phases and the chrome. */
export const CHART_TOKENS = [
	...Arr.map(LATENCY_SERIES, (entry) => entry.token),
	...Arr.map(PHASES, (phase) => phase.token),
	"--border",
	"--background",
]

/** The incidents stream's first answer, or the open incident is not shown. */
const INCIDENTS_LOAD_TIMEOUT_MS = 10_000

/** The monitor the URL names; `null` when the segment is not a monitor id. */
export const monitorIdOf = (props: UptimeMonitorProps): UptimeMonitorId | null =>
	Option.getOrNull(monitorIdFromUrl(props.monitorId))

export { valueOf }

/** The URL's monitor as last read: a poll that fails keeps it on screen. */
export const monitorOf = (
	props: UptimeMonitorProps,
	result: AsyncResult.AsyncResult<V2UptimeMonitor, LoadFailure>,
): V2UptimeMonitor | null => {
	const monitor = latestValueOf(result)
	return monitor !== null && monitor.id === monitorIdOf(props) ? monitor : null
}

/** Whether `stats` are this page's monitor's: a read keeps the last monitor's while it loads. */
export const isOwnStats = (props: UptimeMonitorProps, stats: CheckStats): boolean =>
	stats.monitorId === monitorIdOf(props)

export const UptimeMonitorDef = Html.component({
	name: "UptimeMonitorPage",
	props: UptimeMonitorProps,
	model: Schema.Struct({
		nowMs: Schema.NullOr(Schema.Number),
		isToggling: Schema.Boolean,
		isChecking: Schema.Boolean,
		window: UptimeWindow,
		checksFilter: ChecksFilter,
		/**
		 * The scatter's hovered check, by its index in `samples`, and the end of the read it indexes:
		 * a newer read draws no card until the pointer moves, since the index would name another check.
		 */
		hoveredCheck: Schema.NullOr(Schema.Struct({ index: Schema.Number, windowEndMs: Schema.Number })),
		chart: Chart.Model,
		phaseChart: Chart.Model,
	}),
	message: Msg,
	queries: {
		monitor: {
			query: RetrieveUptimeMonitor,
			args: ({ props }) => {
				const monitorId = monitorIdOf(props)
				return monitorId === null ? undefined : { orgId: props.context.orgId, monitorId }
			},
		},
		// Read once the monitor is known to probe: heartbeats record no check spans.
		stats: {
			query: UptimeCheckStats,
			args: ({ props, model, queries }) => {
				const monitor = monitorOf(props, queries.monitor)
				return monitor === null || monitor.kind === "heartbeat"
					? undefined
					: {
							orgId: props.context.orgId,
							monitorId: monitor.id,
							window: model.window,
							// Only HTTP checks time their phases.
							withPhases: monitor.config.type === "http",
						}
			},
		},
		destinations: { query: AlertDestinationRows, args: ({ props }) => ({ orgId: props.context.orgId }) },
		incidents: {
			query: AlertIncidentRows,
			args: ({ props }) => ({ orgId: props.context.orgId, loadTimeoutMs: INCIDENTS_LOAD_TIMEOUT_MS }),
		},
		// Self-hosted mode has no session and holds every permission.
		grants: {
			query: ReadSessionGrants,
			args: ({ props }) => (props.context.requiresSession ? { orgId: props.context.orgId } : undefined),
		},
		chartRuntime: { query: LoadChartRuntime, args: () => ({}) },
		themeColors: { query: ReadThemeColors, args: () => ({ tokens: CHART_TOKENS }) },
	},
})

export type Queries = Parameters<Parameters<typeof UptimeMonitorDef.view>[0]>[0]["queries"]
export type UptimeMonitorModel = Parameters<Parameters<typeof UptimeMonitorDef.view>[0]>[1]

export const ENTRY_MODEL: UptimeMonitorModel = {
	nowMs: null,
	isToggling: false,
	isChecking: false,
	window: "24h",
	checksFilter: "all",
	hoveredCheck: null,
	chart: Chart.init(),
	phaseChart: Chart.init(),
}

/** The viewer's grants: all of them without a session, none before it answers. */
export const grantsOf = (
	props: UptimeMonitorProps,
	grants: Queries["grants"],
): ReadonlyArray<Policy.Permission> =>
	!props.context.requiresSession ? Policy.allPermissions : (valueOf(grants) ?? [])

export const canManage = (props: UptimeMonitorProps, grants: Queries["grants"]) =>
	Policy.can(grantsOf(props, grants), "uptime_monitors:manage")
