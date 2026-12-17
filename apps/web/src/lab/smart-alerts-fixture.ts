import { isoTimestamp } from "@maple/domain/http/v2"
import type { V2SmartAlertsShadow, V2SmartAlertsShadowDecision } from "@maple/domain/http/v2"
import type { SmartAlertsShadowDecisionKind } from "@maple/domain/smart-alerts-shadow"
import { Array as Arr, Duration, Number as Num } from "effect"
import type { SmartAlertsDecisionPage } from "../pages/alerts/model/smart/data"
import { DECISION_KINDS } from "../pages/alerts/model/smart/decisions"

// Sample Smart Alerts shadow reads for the page's lab and tests: a status per worker state and
// decisions across a few services. The only sample rows the page has.

/** The fixture's clock: a minute boundary, so every row's minute reads whole. */
export const SMART_ALERTS_NOW = Date.UTC(2026, 11, 17, 9, 42)

const MINUTE = Duration.toMillis(Duration.minutes(1))
const minutesAgo = (minutes: number): number => Num.subtract(SMART_ALERTS_NOW, Num.multiply(minutes, MINUTE))

export const SMART_ALERTS_VERSION = "25.0.0-shadow.1"

type RowSpec = readonly [
	minutesAgo: number,
	kind: SmartAlertsShadowDecisionKind,
	service: string,
	reason: string,
]

const decisionOf = ([minutes, decision, service_name, reason]: RowSpec): V2SmartAlertsShadowDecision => ({
	object: "smart_alerts_shadow.decision",
	minute: isoTimestamp(minutesAgo(minutes)),
	decision,
	service_name,
	reason,
	// The worker reports a minute a little after it ends.
	recorded_at: isoTimestamp(Num.sum(minutesAgo(Num.subtract(minutes, 2)), 7_000)),
})

const RECENT: ReadonlyArray<RowSpec> = [
	[3, "update", "checkout-api", "error rate still 3.8%, p95 latency up to 2.4s"],
	[4, "held", "search-gateway", "p95 latency 640ms over a 590ms baseline, inside the normal band"],
	[6, "page", "checkout-api", "error rate 4.1% over a 0.6% baseline for 3 minutes"],
	[6, "database_review", "orders-db", "query time on orders_by_customer up 3.1x, lock waits rising"],
	[9, "warn", "checkout-api", "error rate 1.9% over a 0.6% baseline for 2 minutes"],
	[14, "held", "notifications", "queue lag 41s over a 30s baseline, recovering"],
	[21, "warn", "payments-worker", "p95 latency 1.9s over a 1.1s baseline for 5 minutes"],
	[27, "held", "web-frontend", "error rate 0.9% over a 0.7% baseline, below the paging margin"],
	[33, "recurrence_review", "inventory-sync", "same latency spike at 09:10 UTC on 4 of the last 7 days"],
	[38, "database_review", "orders-db", "connections at 86% of the pool for 6 minutes"],
	[46, "held", "payments-worker", "retry rate 2.2% over a 1.8% baseline, one minute only"],
	[52, "warn", "search-gateway", "throughput down 38% against the same hour last week"],
	[61, "update", "payments-worker", "error rate back to 0.4%, latency still elevated"],
	[64, "page", "payments-worker", "error rate 6.3% over a 0.4% baseline for 4 minutes"],
	[66, "warn", "payments-worker", "error rate 2.1% over a 0.4% baseline for 2 minutes"],
	[78, "held", "checkout-api", "p95 latency 410ms over a 380ms baseline, inside the normal band"],
	[93, "database_review", "sessions-cache", "evictions up 5.4x after the 08:05 deploy"],
	[107, "held", "notifications", "error rate 0.5% over a 0.3% baseline, too few requests to judge"],
	[118, "recurrence_review", "search-gateway", "throughput dip repeats every weekday near 07:45 UTC"],
	[131, "warn", "web-frontend", "error rate 1.4% over a 0.7% baseline for 3 minutes"],
	[144, "diagnostic", "inventory-sync", "calibration cutoff set after 120 minutes of history"],
	[152, "held", "orders-db", "query time up 1.3x, below the review margin"],
	[167, "database_review", "orders-db", "replica lag 14s over a 2s baseline for 5 minutes"],
	[181, "diagnostic", "checkout-api", "baseline rebuilt after a gap of 11 minutes in telemetry"],
	[196, "recurrence_review", "payments-worker", "third error burst in 24 hours with the same shape"],
]

const OLDER: ReadonlyArray<RowSpec> = [
	[214, "held", "web-frontend", "error rate 0.8% over a 0.7% baseline, one minute only"],
	[229, "warn", "notifications", "queue lag 95s over a 30s baseline for 4 minutes"],
	[247, "held", "search-gateway", "p95 latency 610ms over a 590ms baseline, inside the normal band"],
	[263, "database_review", "sessions-cache", "memory at 91% of the limit for 8 minutes"],
	[281, "diagnostic", "payments-worker", "calibration cutoff set after 120 minutes of history"],
	[304, "held", "checkout-api", "retry rate 1.1% over a 0.9% baseline, recovering"],
	[322, "warn", "orders-db", "query time on orders_by_status up 2.2x for 3 minutes"],
	[341, "diagnostic", "search-gateway", "calibration cutoff set after 120 minutes of history"],
]

const WORST: RowSpec = [
	2,
	"page",
	"checkout-and-payments-orchestration-gateway-eu-central-1-blue",
	"error rate 12.7% over a 0.6% baseline for 9 minutes across POST /v2/checkout/sessions/confirm, POST /v2/payments/intents and GET /v2/orders, with p95 latency up to 8.4s and upstream timeouts from the card processor",
]

/** The newest 25 decisions, as page one lists them; `worst` leads with a row that overflows. */
export const smartAlertsRows = (worst = false): ReadonlyArray<V2SmartAlertsShadowDecision> =>
	Arr.map(worst ? [WORST, ...RECENT] : RECENT, decisionOf)

/** The eight older decisions "Load more" appends. */
export const SMART_ALERTS_OLDER_ROWS: ReadonlyArray<V2SmartAlertsShadowDecision> = Arr.map(OLDER, decisionOf)

/** The cursor page one hands out for the older rows. */
export const SMART_ALERTS_NEXT_CURSOR = "off_25"

const NO_DECISIONS: V2SmartAlertsShadow["decision_counts"] = {
	page: 0,
	update: 0,
	warn: 0,
	held: 0,
	database_review: 0,
	recurrence_review: 0,
	diagnostic: 0,
}

export const countsOf = (
	rows: ReadonlyArray<V2SmartAlertsShadowDecision>,
): V2SmartAlertsShadow["decision_counts"] =>
	Arr.reduce(DECISION_KINDS, NO_DECISIONS, (counts, kind) => ({
		...counts,
		[kind]: Arr.filter(rows, (row) => row.decision === kind).length,
	}))

/** The worker has never reported for the org. */
export const SHADOW_WAITING: V2SmartAlertsShadow = {
	object: "smart_alerts_shadow",
	status: "waiting",
	processed_through: null,
	warmup_minutes: 0,
	warmup_required_minutes: 120,
	version: null,
	reported_at: null,
	decision_counts: NO_DECISIONS,
}

/** 84 of the 120 calibration minutes collected, nothing decided yet. */
export const SHADOW_WARMING_UP: V2SmartAlertsShadow = {
	...SHADOW_WAITING,
	status: "warming_up",
	processed_through: isoTimestamp(minutesAgo(2)),
	warmup_minutes: 84,
	version: SMART_ALERTS_VERSION,
	reported_at: isoTimestamp(Num.sum(minutesAgo(1), 7_000)),
}

/** Scoring, with the counts of `rows`. */
export const shadowScoring = (rows: ReadonlyArray<V2SmartAlertsShadowDecision>): V2SmartAlertsShadow => ({
	...SHADOW_WARMING_UP,
	status: "scoring",
	warmup_minutes: 120,
	decision_counts: countsOf(rows),
})

/** The last report arrived 47 minutes ago; what was stored before it stays. */
export const shadowStalled = (rows: ReadonlyArray<V2SmartAlertsShadowDecision>): V2SmartAlertsShadow => ({
	...shadowScoring(rows),
	status: "stalled",
	processed_through: isoTimestamp(minutesAgo(49)),
	reported_at: isoTimestamp(minutesAgo(47)),
})

/** A page of the list. */
export const decisionPage = (
	data: ReadonlyArray<V2SmartAlertsShadowDecision>,
	nextCursor: string | null = null,
): SmartAlertsDecisionPage => ({ data, hasMore: nextCursor !== null, nextCursor })

/** `rows` as the API pages them under a filter: page one, then the older rows behind the cursor. */
export const pagesOf =
	(
		rows: ReadonlyArray<V2SmartAlertsShadowDecision>,
		older: ReadonlyArray<V2SmartAlertsShadowDecision> = [],
	) =>
	(decision: SmartAlertsShadowDecisionKind | null, cursor: string | null): SmartAlertsDecisionPage => {
		const kept = (list: ReadonlyArray<V2SmartAlertsShadowDecision>) =>
			decision === null ? list : Arr.filter(list, (row) => row.decision === decision)
		const rest = kept(older)
		return cursor === null
			? decisionPage(kept(rows), rest.length > 0 ? SMART_ALERTS_NEXT_CURSOR : null)
			: decisionPage(rest)
	}
