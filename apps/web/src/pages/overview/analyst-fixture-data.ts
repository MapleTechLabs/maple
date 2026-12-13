import type { V2UptimeMonitor } from "@maple/domain/http/v2"
import type { AlertIncidentRow } from "@maple/web-data/collections/alerts"
import { DateTime, Number as Num, Array as Arr } from "effect"
import type { SignalPresences } from "@maple/views/data/signal-presence"
import { checkoutSlo, searchSlo, sloStatus, sloUuid } from "../alerts/model/shared/slo-test-fixtures"
import { incidentRow, NOW, ruleId } from "../../kit/alert-test-rows"
import { downMonitor, httpMonitor, monitorId } from "../../kit/uptime/test-monitors"
import { type SloRow, type TopError, topErrorsOf } from "./analyst-data"
import { buildErrorsLabFixture } from "../../lab/errors-fixture"

// The analyst Overview's fixtures, shared by `/lab/analyst-home`, its parity baselines and Story tests.

export const STATES = ["clear", "attention", "no-data", "empty", "loading", "failed"] as const
export type AnalystHomeState = (typeof STATES)[number]

const MINUTE = 60_000
const iso = (msBefore: number) => DateTime.formatIso(DateTime.makeUnsafe(Num.subtract(NOW, msBefore)))

export const CRITICAL_INCIDENT = incidentRow({
	rule_name: "Checkout p95 latency",
	group_key: "checkout-api",
})
export const WARNING_INCIDENT = incidentRow({
	id: "0199a003-0000-7000-8000-000000000002",
	rule_id: ruleId(3),
	incident_key: "rule-3:all",
	dedupe_key: "rule-3:all",
	rule_name: "Search error rate",
	group_key: "search-api",
	signal_type: "error_rate",
	severity: "warning",
	threshold: 0.02,
	last_observed_value: 0.034,
	first_triggered_at: iso(Num.multiply(26, MINUTE)),
	last_triggered_at: iso(Num.multiply(2, MINUTE)),
})

const UP_MONITORS: ReadonlyArray<V2UptimeMonitor> = Arr.map(
	["checkout-api", "search-api", "Marketing site", "Customer dashboard", "Public API"],
	(name, index) => httpMonitor({ id: monitorId(Num.sum(index, 4)), name }),
)
export const DOWN_MONITOR = downMonitor()

const HEALTHY_SLOS: ReadonlyArray<SloRow> = [
	{ slo: checkoutSlo(), status: sloStatus("healthy") },
	{ slo: searchSlo(), status: sloStatus("healthy", { sloId: sloUuid(2), targetPercent: 99.5 }) },
]
const TROUBLED_SLOS: ReadonlyArray<SloRow> = [
	{ slo: checkoutSlo(), status: sloStatus("burning") },
	{ slo: searchSlo(), status: sloStatus("exhausted", { sloId: sloUuid(2), targetPercent: 99.5 }) },
]

/** One SLO counts nothing: its environment is a typo for `production`. */
const SILENT_SLOS: ReadonlyArray<SloRow> = [
	{ slo: checkoutSlo(), status: sloStatus("healthy") },
	{
		slo: searchSlo({ environments: ["prod"] }),
		status: sloStatus("no-data", { sloId: sloUuid(2), targetPercent: 99.5 }),
	},
]

const errorsFixture = buildErrorsLabFixture(NOW)

/** The Errors lab's issues, ranked and joined the way the page's own read joins them. */
export const TOP_ERRORS: ReadonlyArray<TopError> = topErrorsOf(
	Arr.map(errorsFixture.signals, (signal) => signal.issue),
	Arr.flatMap(errorsFixture.signals, (signal) =>
		signal.windowCount === null
			? []
			: [
					{
						fingerprintHash: signal.fingerprintHash,
						errorLabel: signal.title,
						sampleMessage: signal.detail,
						count: signal.windowCount,
						affectedServicesCount: signal.affectedServicesCount ?? 1,
						firstSeen: DateTime.toDateUtc(DateTime.makeUnsafe(signal.firstSeenAt)),
						lastSeen: DateTime.toDateUtc(DateTime.makeUnsafe(signal.lastSeenAt)),
					},
				],
	),
)

export type AnalystHomeData = Readonly<{
	rules: number
	incidents: ReadonlyArray<AlertIncidentRow>
	/** `null`: the uptime read fails. */
	monitors: ReadonlyArray<V2UptimeMonitor> | null
	slos: ReadonlyArray<SloRow>
	errors: ReadonlyArray<TopError>
	traces: "present" | "absent"
}>

const CLEAR: AnalystHomeData = {
	rules: 6,
	incidents: [],
	monitors: UP_MONITORS,
	slos: HEALTHY_SLOS,
	errors: TOP_ERRORS,
	traces: "present",
}

const DATA = {
	clear: CLEAR,
	attention: {
		...CLEAR,
		incidents: [WARNING_INCIDENT, CRITICAL_INCIDENT],
		monitors: [...UP_MONITORS, DOWN_MONITOR],
		slos: TROUBLED_SLOS,
	},
	"no-data": { ...CLEAR, slos: SILENT_SLOS },
	empty: { rules: 0, incidents: [], monitors: [], slos: [], errors: [], traces: "absent" },
	failed: { ...CLEAR, monitors: null },
} as const satisfies Record<Exclude<AnalystHomeState, "loading">, AnalystHomeData>

export const presences = (traces: AnalystHomeData["traces"]): SignalPresences => ({
	traces: { status: traces, lastSeenMs: traces === "present" ? Num.subtract(NOW, MINUTE) : null },
})

/** What each read answers in `state`; `null` while the page is still loading. */
export const analystHomeData = (state: AnalystHomeState): AnalystHomeData | null =>
	state === "loading" ? null : DATA[state]
