// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The uptime monitor page in an HtmlScene on fixture reads, for its scene tests. */
import type * as Policy from "@maple/domain/policy"
import type { AlertDestinationRow, AlertIncidentRow } from "@maple/web-data/collections/alerts"
import { HtmlLocator, HtmlScene } from "@effect/ui/html/testing"
import { Locator } from "@effect/ui/testing"
import { type LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { Array as Arr, Effect, type Scope, String as Str } from "effect"
import { NOW, ORG } from "../../../../page/kit/alert-test-rows"
import type { UptimeMonitor } from "../../../../page/kit/uptime/derive"
import { httpMonitor } from "../../../../page/kit/uptime/test-monitors"
import { ENTRY_MODEL, type UptimeMonitorModel } from "./def"
import { uptimeMonitorFixtureProps } from "./fixtures"
import { ENGINEER } from "./states"
import type { CheckSample, CheckStats } from "./stats"
import { UptimeMonitorPageNoDeps } from "./UptimeMonitorPage"

/** Runs a scene; its `expect` steps throw on a failed check, so a resolved run is a passed one. */
export const run = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

export const text = (value: string) => Locator.text(value)
export const button = (name: string | RegExp) => HtmlLocator.role("button", { name })
export const link = (name: string | RegExp) => HtmlLocator.role("link", { name })
export const region = (name: string) => HtmlLocator.role("region", { name })
export const inside = Locator.inside
export const incidentAlert = Locator.attr("data-slot", "alert")
export const hrefTo = (href: string) => Locator.attr("href", href)

/** An empty 24-hour read; the test fills what it checks. */
export const checkStats = (fields: Partial<CheckStats> = {}): CheckStats => ({
	window: "24h",
	points: [],
	samples: [],
	samplesTruncated: false,
	samplesFailed: false,
	failedSamples: [],
	failedSamplesFailed: false,
	windowStartMs: NOW - 86_400_000,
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
	at: new Date(NOW - minutesAgo * 60_000).toISOString(),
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
		else s.loaded("stats", stats)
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
