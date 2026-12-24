/** The uptime monitor page in an HtmlScene on fixture reads, for its scene tests. */
import type * as Policy from "@maple/domain/policy"
import type { AlertDestinationRow, AlertIncidentRow } from "@maple/web-data/collections/alerts"
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing"
import { Locator } from "effect/ui/testing"
import { type LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { Number as Num, DateTime, Array as Arr, Effect, String as Str } from "effect"
import { NOW, ORG } from "../../../kit/alert-test-rows"
import type { UptimeMonitor } from "../../../kit/uptime/derive"
import { httpMonitor } from "../../../kit/uptime/test-monitors"
import { ENTRY_MODEL, type UptimeMonitorModel } from "./def"
import { uptimeMonitorFixtureProps } from "./fixtures"
import { ENGINEER } from "./states"
import type { CheckSample, CheckStats } from "./stats"
import { UptimeMonitorPageNoDeps } from "./UptimeMonitorPage"
import { run, button, link } from "../../../testing/scene-helpers"

export const text = (value: string) => Locator.text(value)
export const region = (name: string) => HtmlLocator.role("region", { name })
export const inside = Locator.inside
export const incidentAlert = Locator.attr("data-slot", "alert")
export const hrefTo = (href: string) => Locator.attr("href", href)

/** An empty 24-hour read; the test fills what it checks. */
export const checkStats = (fields: Partial<CheckStats> = {}): CheckStats => ({
	monitorId: httpMonitor().id,
	window: "24h",
	points: [],
	samples: [],
	samplesTruncated: false,
	samplesFailed: false,
	failedSamples: [],
	failedSamplesFailed: false,
	windowStartMs: Num.subtract(NOW, 86_400_000),
	windowEndMs: NOW,
	checks: 0,
	failures: 0,
	p50Ms: null,
	p95Ms: null,
	p99Ms: null,
	phases: [],
	phasesFailed: false,
	...fields,
})

/** One check `minutesAgo` before the clock. */
export const sample = (minutesAgo: number, fields: Partial<CheckSample> = {}): CheckSample => ({
	at: DateTime.formatIso(DateTime.makeUnsafe(Num.subtract(NOW, Num.multiply(minutesAgo, 60_000)))),
	durationMs: 120,
	ok: true,
	statusCode: 200,
	error: null,
	traceId: Str.repeat(32)("a"),
	phases: null,
	...fields,
})

export type Given = Readonly<{
	monitor?: UptimeMonitor | LoadFailure | null
	/** `null` keeps the read pending (a heartbeat, or before it lands). */
	stats?: CheckStats | LoadFailure | null
	/** The monitor the stats were read for; the page's own unless given. */
	statsMonitorId?: UptimeMonitor["id"]
	destinations?: ReadonlyArray<AlertDestinationRow> | null
	incidents?: ReadonlyArray<AlertIncidentRow> | null
	grants?: ReadonlyArray<Policy.Permission>
	/** `failed`: the chart runtime did not load; otherwise it stays loading and no chart mounts. */
	charts?: "failed" | null
	isSelfHosted?: boolean
	rawMonitorId?: string
	model?: Partial<UptimeMonitorModel>
}>

const isFailure = (value: UptimeMonitor | CheckStats | LoadFailure): value is LoadFailure =>
	"recovery" in value

/** The page on a session holding `grants`, its clock read at `NOW` and its reads answered as `options` says. */
export const given = (options: Given = {}) =>
	Effect.gen(function* () {
		const monitor = options.monitor === undefined ? httpMonitor() : options.monitor
		const stats = options.stats === undefined ? null : options.stats
		const props = uptimeMonitorFixtureProps(ORG, {
			rawMonitorId: options.rawMonitorId,
			monitor: monitor === null || isFailure(monitor) ? undefined : { ok: monitor },
		})
		const s = yield* HtmlScene.make(
			UptimeMonitorPageNoDeps,
			options.isSelfHosted === true
				? { ...props, context: { ...props.context, requiresSession: false } }
				: props,
		)
		s.given(
			{ ...ENTRY_MODEL, nowMs: NOW, ...options.model },
			options.isSelfHosted === true ? {} : { grants: options.grants ?? ENGINEER },
		)
		const pending: Array<
			"monitor" | "stats" | "destinations" | "incidents" | "chartRuntime" | "themeColors"
		> = ["themeColors"]
		if (monitor === null) pending.push("monitor")
		else if (isFailure(monitor)) s.loadFailed("monitor", monitor)
		else s.loaded("monitor", monitor)
		if (stats === null) pending.push("stats")
		else if (isFailure(stats)) s.loadFailed("stats", stats)
		else {
			const own = monitor === null || isFailure(monitor) ? stats.monitorId : monitor.id
			s.loaded("stats", { ...stats, monitorId: options.statsMonitorId ?? own })
		}
		if (options.destinations === null) pending.push("destinations")
		else s.loaded("destinations", options.destinations ?? [])
		if (options.incidents === null) pending.push("incidents")
		else s.loaded("incidents", { _tag: "Rows", rows: options.incidents ?? [] })
		if (options.charts === "failed") s.loadFailed("chartRuntime", toLoadFailure(new Error("network")))
		else pending.push("chartRuntime")
		// A disabled query (no monitor id, a heartbeat's stats) has nothing to keep.
		const enabled = (name: string) =>
			Arr.some(s.queryInfo, (info) => info.name === name && info.args !== undefined)
		Arr.forEach(Arr.filter(pending, enabled), (name) => {
			s.keepPending(name)
		})
		return s
	})

export { run, button, link }
