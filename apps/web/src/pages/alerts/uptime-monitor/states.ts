/** The uptime monitor page's states, as answers and edits both page versions are drawn from. */
import { UptimeMonitorPublicId } from "@maple/domain/http/v2"
import * as Policy from "@maple/domain/policy"
import type { AlertDestinationRow, AlertIncidentRow } from "@maple/web-data/collections/alerts"
import { type LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { DateTime, Number as Num, Schema } from "effect"
import { destinationRow, incidentRow, NOW } from "../../../kit/alert-test-rows"
import type { UptimeMonitor } from "../../../kit/uptime/derive"
import {
	downMonitor,
	heartbeatMonitor,
	httpMonitor,
	MONITOR_RULE,
	pausedMonitor,
} from "../../../kit/uptime/test-monitors"
import type { CheckStats, ChecksFilter, UptimeWindow } from "./stats"
import { checkStatsFixture } from "./stats-fixture"

export type Answer<A> = Readonly<{ ok: A }> | Readonly<{ failed: LoadFailure }> | undefined

/** What the viewer did on the loaded page, in order. */
export type UptimeEdit = "toggle" | "check" | "hover"

export type UptimeAnswers = Readonly<{
	/** The URL's raw id; absent is the answered monitor's (or the HTTP fixture's). */
	rawMonitorId?: string | undefined
	grants?: ReadonlyArray<Policy.Permission> | undefined
	monitor?: Answer<UptimeMonitor> | undefined
	/** `ok`: the fixture checks for the window; a `CheckStats` for a shaped answer. */
	stats?: "ok" | CheckStats | Readonly<{ failed: LoadFailure }> | undefined
	destinations?: ReadonlyArray<AlertDestinationRow> | undefined
	incidents?: ReadonlyArray<AlertIncidentRow> | undefined
	/** The chart runtime and theme colours: `ready`, `failed`, or still loading. */
	charts?: "ready" | "failed" | undefined
	window?: UptimeWindow | undefined
	checksFilter?: ChecksFilter | undefined
	edits?: ReadonlyArray<UptimeEdit> | undefined
	/** How far apart the fixture's checks are; the baselines' 10 minutes by default, the lab's 100 s. */
	checkEveryMs?: number | undefined
}>

export const ENGINEER = Policy.grantsOf(["org:engineer"])
export const MEMBER = Policy.grantsOf(["org:member"])
export const failure = toLoadFailure(new Error("The warehouse query timed out."))
export const goneFailure: LoadFailure = {
	...failure,
	code: "uptime_monitor_not_found",
	message: "Uptime monitor not found.",
}

export const publicMonitorId = (monitor: UptimeMonitor): string =>
	Schema.encodeSync(UptimeMonitorPublicId)(monitor.id)

/** A check every 10 minutes: enough bars, buckets and failures for every panel, at a size a baseline can hold. */
export const STATE_CHECK_EVERY_MS = 600_000

/** The stats an answer gives for `window` at the page's clock. */
export const statsOf = (
	stats: "ok" | CheckStats,
	window: UptimeWindow,
	checkEveryMs: number = STATE_CHECK_EVERY_MS,
): CheckStats => (stats === "ok" ? checkStatsFixture(window, NOW, checkEveryMs) : stats)

export const TCP = httpMonitor({
	kind: "tcp",
	config: { type: "tcp", host: "db.acme.dev", port: 5432, timeout_ms: 5000 },
})

/** The HTTP monitor with a certificate `days` from the clock. */
export const withCertificate = (days: number): UptimeMonitor => {
	const monitor = httpMonitor()
	const last = monitor.state.last_check
	if (last === null) return monitor
	const certificate = {
		expires_at: DateTime.formatIso(DateTime.makeUnsafe(Num.sum(NOW, Num.multiply(days, 86_400_000)))),
		subject: "checkout.example.com",
		issuer: "R11",
	}
	return httpMonitor({ state: { ...monitor.state, last_check: { ...last, certificate } } })
}

const DAY_MS = 86_400_000

/** A nightly export's heartbeat: a cron at 02:00 UTC, its last 14 pings landing 3 to 14 minutes after. */
export const nightlyHeartbeat = (): UptimeMonitor => {
	const today = Num.subtract(NOW, Num.remainder(NOW, DAY_MS))
	const pings = Array.from({ length: 14 }, (_, index) => ({
		at: DateTime.formatIso(
			DateTime.makeUnsafe(
				Num.sum(
					Num.sum(
						Num.sum(
							Num.subtract(today, Num.multiply(Num.subtract(13, index), DAY_MS)),
							Num.multiply(2, 3_600_000),
						),
						Num.multiply(Num.sum(3, Num.remainder(Num.multiply(index, 7), 12)), 60_000),
					),
					18_000,
				),
			),
		),
		ok: true,
		duration_ms: null,
	}))
	const lastPing = pings[Num.decrement(pings.length)]?.at ?? DateTime.formatIso(DateTime.makeUnsafe(NOW))
	const since = DateTime.formatIso(DateTime.makeUnsafe(Num.subtract(NOW, Num.multiply(21, DAY_MS))))
	return {
		...heartbeatMonitor(),
		config: {
			type: "heartbeat",
			schedule: { type: "cron", expression: "0 2 * * *", timezone: "UTC" },
			grace_seconds: 1800,
		},
		heartbeat_url: "https://api.maple.dev/hb/hb7Qm2xKp9VtR4cWn8LdZs3F",
		destination_ids: [],
		state: {
			status: "up",
			consecutive_failures: 0,
			status_changed_at: since,
			last_check: {
				at: lastPing,
				ok: true,
				status_code: null,
				duration_ms: null,
				error: null,
				trace_id: null,
			},
			recent: pings,
			last_ping_at: lastPing,
		},
		created_at: since,
		updated_at: since,
	}
}

/** The down monitor's open outage incident, on its own rule. */
export const OUTAGE = incidentRow({ signal_type: "uptime", rule_id: MONITOR_RULE, group_key: "__total__" })

const base = (monitor: UptimeMonitor, fields: UptimeAnswers = {}): UptimeAnswers => ({
	grants: ENGINEER,
	monitor: { ok: monitor },
	stats: "ok",
	destinations: [destinationRow({ name: "PagerDuty oncall" })],
	incidents: [],
	charts: "ready",
	...fields,
})

const fixture = checkStatsFixture("24h", NOW, STATE_CHECK_EVERY_MS)

export const UPTIME_STATES: ReadonlyArray<readonly [string, UptimeAnswers]> = [
	["loading", { grants: ENGINEER }],
	["bad-id", { grants: ENGINEER, rawMonitorId: "not-a-monitor" }],
	["not-found", { grants: ENGINEER, monitor: { failed: goneFailure } }],
	["failed", { grants: ENGINEER, monitor: { failed: failure } }],
	[
		"monitor-only",
		base(httpMonitor(), { stats: undefined, destinations: undefined, incidents: undefined }),
	],
	["http", base(httpMonitor())],
	["http-1h", base(httpMonitor(), { window: "1h" })],
	["http-7d", base(httpMonitor(), { window: "7d" })],
	["charts-loading", base(httpMonitor(), { charts: undefined })],
	["charts-failed", base(httpMonitor(), { charts: "failed" })],
	["stats-failed", base(httpMonitor(), { stats: { failed: failure } })],
	["samples-failed", base(httpMonitor(), { stats: { ...fixture, samples: [], samplesFailed: true } })],
	["phases-failed", base(httpMonitor(), { stats: { ...fixture, phases: [], phasesFailed: true } })],
	[
		"no-checks",
		base(httpMonitor(), {
			stats: {
				...fixture,
				points: [],
				samples: [],
				failedSamples: [],
				checks: 0,
				failures: 0,
				phases: [],
			},
		}),
	],
	["no-timed-phases", base(httpMonitor(), { stats: { ...fixture, phases: [] } })],
	["failed-checks", base(httpMonitor(), { checksFilter: "failed" })],
	[
		"failed-checks-error",
		base(httpMonitor(), { checksFilter: "failed", stats: { ...fixture, failedSamplesFailed: true } }),
	],
	["hover", base(httpMonitor(), { edits: ["hover"] })],
	["down", base(downMonitor(), { incidents: [OUTAGE] })],
	["paused", base(pausedMonitor())],
	["heartbeat", base(heartbeatMonitor(), { stats: undefined })],
	["heartbeat-nightly", base(nightlyHeartbeat(), { stats: undefined })],
	["tcp", base(TCP)],
	["certificate-expiring", base(withCertificate(9))],
	["member", base(httpMonitor(), { grants: MEMBER })],
	["destinations-syncing", base(httpMonitor(), { destinations: undefined })],
	["unknown-destination", base(httpMonitor(), { destinations: [] })],
	["toggling", base(httpMonitor(), { edits: ["toggle"] })],
	["checking", base(httpMonitor(), { edits: ["check"] })],
]

/** The URL's id: the answers' raw one, the answered monitor's, or the HTTP fixture's. */
export const rawMonitorIdOf = (answers: UptimeAnswers): string =>
	answers.rawMonitorId ??
	(answers.monitor !== undefined && "ok" in answers.monitor
		? publicMonitorId(answers.monitor.ok)
		: publicMonitorId(httpMonitor()))
