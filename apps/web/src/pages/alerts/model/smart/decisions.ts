import type { V2SmartAlertsShadow, V2SmartAlertsShadowDecision } from "@maple/domain/http/v2"
import type { SmartAlertsShadowDecisionKind } from "@maple/domain/smart-alerts-shadow"
import { Array as Arr, Number as Num, String as Str } from "effect"

// What each Smart Alerts shadow decision and status is called, and how its badge is toned.

/** The decision kinds in the order the filter lists them: what would have reached someone first. */
export const DECISION_KINDS: ReadonlyArray<SmartAlertsShadowDecisionKind> = [
	"page",
	"update",
	"warn",
	"held",
	"database_review",
	"recurrence_review",
	"diagnostic",
]

export const DECISION_LABEL = {
	page: "Would page",
	update: "Would update",
	warn: "Would warn",
	held: "Held",
	database_review: "Database review",
	recurrence_review: "Recurrence review",
	diagnostic: "Diagnostic",
} as const satisfies Record<SmartAlertsShadowDecisionKind, string>

/** One line per kind, for the badge's tooltip. */
export const DECISION_MEANING = {
	page: "Would have paged for the service",
	update: "Would have posted an update on an open page",
	warn: "Would have sent a low-urgency warning",
	held: "A candidate was held back and nothing would have been sent",
	database_review: "A database signal flagged for review, with no notification",
	recurrence_review: "A recurring pattern flagged for review, with no notification",
	diagnostic: "An internal event, such as a calibration cutoff being set",
} as const satisfies Record<SmartAlertsShadowDecisionKind, string>

/** A page is the strongest tone, a warning the warning tone, the rest neutral. */
export const DECISION_BADGE = {
	page: "crit",
	update: "muted",
	warn: "warn",
	held: "muted",
	database_review: "muted",
	recurrence_review: "muted",
	diagnostic: "muted",
} as const satisfies Record<SmartAlertsShadowDecisionKind, "crit" | "warn" | "muted">

type Status = V2SmartAlertsShadow["status"]

export const STATUS_LABEL = {
	waiting: "Waiting for first report",
	warming_up: "Warming up",
	scoring: "Scoring",
	stalled: "Stalled",
} as const satisfies Record<Status, string>

/** `done` is the blue soft badge: `ok` and `info` both draw green, which would read as Scoring. */
export const STATUS_BADGE = {
	waiting: "muted",
	warming_up: "done",
	scoring: "ok",
	stalled: "warn",
} as const satisfies Record<Status, "ok" | "done" | "warn" | "muted">

/** Every stored decision, whatever its kind. */
export const totalDecisions = (counts: V2SmartAlertsShadow["decision_counts"]): number =>
	Arr.reduce(DECISION_KINDS, 0, (sum, kind) => Num.sum(sum, counts[kind]))

/** A decision's identity, as storage keys it: a row read twice across pages is listed once. */
export const decisionKey = (decision: V2SmartAlertsShadowDecision): string =>
	Arr.join([decision.minute, decision.decision, decision.service_name, decision.reason], "\u0000")

/** The rows of every page read so far, in order, each once. */
export const uniqueDecisions = (
	rows: ReadonlyArray<V2SmartAlertsShadowDecision>,
): ReadonlyArray<V2SmartAlertsShadowDecision> => {
	const seen = new Set<string>()
	return Arr.filter(rows, (row) => {
		const key = decisionKey(row)
		const isFirst = !seen.has(key)
		seen.add(key)
		return isFirst
	})
}

/**
 * The worker's reason as text. It sends short codes (`scope_cooldown`, `severe_errors, http_5xx`),
 * so underscores read as spaces and the first letter is capitalised.
 */
export const reasonText = (reason: string): string => Str.capitalize(Str.replaceAll("_", " ")(reason))
