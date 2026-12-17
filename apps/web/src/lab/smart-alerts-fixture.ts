import { AlertDestinationDocument } from "@maple/domain/http"
import { isoTimestamp } from "@maple/domain/http/v2"
import type {
	V2SmartAlertsSettings,
	V2SmartAlertsShadow,
	V2SmartAlertsShadowDecision,
} from "@maple/domain/http/v2"
import type { SmartAlertsShadowDecisionKind } from "@maple/domain/smart-alerts-shadow"
import { Array as Arr, Duration, Number as Num, Option, Schema } from "effect"
import type { SmartAlertsDecisionPage } from "../pages/alerts/model/smart/data"
import { DECISION_KINDS } from "../pages/alerts/model/smart/decisions"
import type { SettingsDraft } from "../pages/alerts/model/smart/settings"

// Sample Smart Alerts reads for the page's lab and tests: a status per worker state, decisions
// across a few services, and an org's destinations. The only sample rows the page has.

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
	/** Sent to a destination: the row reads "Paged", not "Would page". */
	sent?: "sent",
]

const decisionOf = ([
	minutes,
	decision,
	service_name,
	reason,
	sent,
]: RowSpec): V2SmartAlertsShadowDecision => {
	// The worker reports a minute a little after it ends, and delivery follows the report.
	const recordedMs = Num.sum(minutesAgo(Num.subtract(minutes, 2)), 7_000)
	return {
		object: "smart_alerts_shadow.decision",
		minute: isoTimestamp(minutesAgo(minutes)),
		decision,
		service_name,
		reason,
		recorded_at: isoTimestamp(recordedMs),
		notified_at: sent === undefined ? null : isoTimestamp(Num.sum(recordedMs, 3_000)),
	}
}

// Reasons are the worker's own codes: signals for a page or update, the source for a warning,
// why a candidate was held, and the review a pattern was flagged for. The newest page, its
// update and two warnings were sent; the hour-old ones predate the destinations.
const RECENT: ReadonlyArray<RowSpec> = [
	[3, "update", "checkout-api", "severe_errors, latency", "sent"],
	[4, "held", "search-gateway", "service_cooldown"],
	[6, "page", "checkout-api", "severe_errors, http_5xx", "sent"],
	[6, "database_review", "orders-db", "database_latency"],
	[9, "warn", "checkout-api", "errors", "sent"],
	[14, "held", "notifications", "scope_cooldown"],
	[21, "warn", "payments-worker", "latency", "sent"],
	[27, "held", "web-frontend", "daily_limit"],
	[33, "recurrence_review", "inventory-sync", "recurring_latency"],
	[38, "database_review", "orders-db", "database_latency"],
	[46, "held", "payments-worker", "page_overlap"],
	[52, "warn", "search-gateway", "diluted_5xx"],
	[61, "update", "payments-worker", "latency"],
	[64, "page", "payments-worker", "robust_errors, http_5xx"],
	[66, "warn", "payments-worker", "errors"],
	[78, "held", "checkout-api", "service_cooldown"],
	[93, "database_review", "sessions-cache", "database_latency"],
	[107, "held", "notifications", "daily_limit"],
	[118, "recurrence_review", "search-gateway", "recurring_errors"],
	[131, "warn", "web-frontend", "errors"],
	[144, "diagnostic", "inventory-sync", "cutoff_set"],
	[152, "held", "orders-db", "scope_cooldown"],
	[167, "database_review", "orders-db", "database_latency"],
	[181, "diagnostic", "checkout-api", "cutoff_set"],
	[196, "recurrence_review", "payments-worker", "recurring_errors"],
]

const OLDER: ReadonlyArray<RowSpec> = [
	[214, "held", "web-frontend", "daily_limit"],
	[229, "warn", "notifications", "latency"],
	[247, "held", "search-gateway", "service_cooldown"],
	[263, "database_review", "sessions-cache", "database_latency"],
	[281, "diagnostic", "payments-worker", "cutoff_set"],
	[304, "held", "checkout-api", "scope_cooldown"],
	[322, "warn", "orders-db", "latency"],
	[341, "diagnostic", "search-gateway", "cutoff_set"],
]

const WORST: RowSpec = [
	2,
	"page",
	"checkout-and-payments-orchestration-gateway-eu-central-1-blue",
	"severe_errors, robust_errors, request_errors, http_5xx, database_latency, latency, severe_errors, robust_errors, request_errors, http_5xx, database_latency, latency, severe_errors, robust_errors, request_errors, http_5xx",
]

/** The newest 25 decisions, as page one lists them; `worst` leads with a row that overflows. */
export const smartAlertsRows = (worst = false): ReadonlyArray<V2SmartAlertsShadowDecision> =>
	Arr.map(worst ? [WORST, ...RECENT] : RECENT, decisionOf)

/** The same rows with nothing sent, as an org with no destination set stores them. */
export const unsentRows = (
	rows: ReadonlyArray<V2SmartAlertsShadowDecision>,
): ReadonlyArray<V2SmartAlertsShadowDecision> => Arr.map(rows, (row) => ({ ...row, notified_at: null }))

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

const DESTINATION_ID = {
	incidents: "0d1f6b1e-2f4a-4c58-9a51-6c1f0f3a7d01",
	pagerduty: "0d1f6b1e-2f4a-4c58-9a51-6c1f0f3a7d02",
	platform: "0d1f6b1e-2f4a-4c58-9a51-6c1f0f3a7d03",
	email: "0d1f6b1e-2f4a-4c58-9a51-6c1f0f3a7d04",
	legacy: "0d1f6b1e-2f4a-4c58-9a51-6c1f0f3a7d05",
} as const

const destinationBase = {
	enabled: true,
	channelLabel: null,
	memberUserIds: null,
	lastTestedAt: null,
	lastTestError: null,
	createdAt: "2026-11-01T10:00:00.000Z",
	updatedAt: "2026-11-01T10:00:00.000Z",
}

/** The org's alert destinations: a chat channel, PagerDuty, a second channel, email and a disabled webhook. */
export const SMART_ALERTS_DESTINATIONS: ReadonlyArray<AlertDestinationDocument> = Schema.decodeSync(
	Schema.Array(AlertDestinationDocument),
)([
	{
		...destinationBase,
		id: DESTINATION_ID.incidents,
		name: "#incidents",
		type: "discord",
		summary: "Discord webhook · acme/#incidents",
		channelLabel: "#incidents",
	},
	{
		...destinationBase,
		id: DESTINATION_ID.pagerduty,
		name: "PagerDuty Platform on-call",
		type: "pagerduty",
		summary: "Routing key ••••7f3a · Platform service",
	},
	{
		...destinationBase,
		id: DESTINATION_ID.platform,
		name: "#platform-alerts",
		type: "discord",
		summary: "Discord webhook · acme/#platform-alerts",
		channelLabel: "#platform-alerts",
	},
	{
		...destinationBase,
		id: DESTINATION_ID.email,
		name: "platform-oncall",
		type: "email",
		summary: "platform-oncall@acme.dev",
	},
	{
		...destinationBase,
		id: DESTINATION_ID.legacy,
		name: "Legacy ops webhook",
		type: "webhook",
		summary: "POST https://ops-legacy.acme.internal/alert",
		enabled: false,
		disabledAt: "2026-12-14T09:00:00.000Z",
		disabledReason: "HTTP 410 Gone on 12 consecutive attempts",
	},
])

/** A fixture destination by its name; a name the fixture lacks is a mistake in the test. */
export const smartAlertsDestination = (name: string): AlertDestinationDocument =>
	Option.getOrThrowWith(
		Arr.findFirst(SMART_ALERTS_DESTINATIONS, (destination) => destination.name === name),
		() => new Error(`No fixture destination named ${name}`),
	)

const idsOf = (names: ReadonlyArray<string>) => Arr.map(names, (name) => smartAlertsDestination(name).id)

/** The stored settings with these destinations, by name, in each list. */
export const smartAlertsSettings = (
	pages: ReadonlyArray<string> = [],
	warnings: ReadonlyArray<string> = [],
): V2SmartAlertsSettings => ({
	object: "smart_alerts_settings",
	page_destination_ids: idsOf(pages),
	warning_destination_ids: idsOf(warnings),
	updated_at: pages.length === 0 && warnings.length === 0 ? null : isoTimestamp(minutesAgo(180)),
})

/** Nothing chosen: Smart Alerts only records. */
export const SMART_ALERTS_NO_SETTINGS: V2SmartAlertsSettings = smartAlertsSettings()

/** Pages to PagerDuty and a channel; warnings to a channel and a webhook that is disabled. */
export const SMART_ALERTS_SETTINGS: V2SmartAlertsSettings = smartAlertsSettings(
	["PagerDuty Platform on-call", "#incidents"],
	["#platform-alerts", "Legacy ops webhook"],
)

/** The form's lists with these destinations, by name. */
export const smartAlertsDraft = (
	pages: ReadonlyArray<string>,
	warnings: ReadonlyArray<string>,
): SettingsDraft => ({ pages: idsOf(pages), warnings: idsOf(warnings) })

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
