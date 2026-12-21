import type { V2SmartAlertsShadow, V2SmartAlertsShadowDecision } from "@maple/domain/http/v2"
import type { SmartAlertsShadowDecisionKind } from "@maple/domain/smart-alerts-shadow"
import { countLabel, formatDuration, formatNumber, formatPercent } from "@maple/ui/lib/format"
import { Array as Arr, Number as Num, String as Str } from "effect"

// What each Smart Alerts decision and status is called, and how its badge is toned.

/** The decision kinds in the order the filter lists them: what reaches someone first. */
export const DECISION_KINDS: ReadonlyArray<SmartAlertsShadowDecisionKind> = [
	"page",
	"update",
	"warn",
	"held",
	"database_review",
	"recurrence_review",
	"diagnostic",
]

/** A kind as the filter names it, whether or not its decisions were sent. */
export const DECISION_KIND_LABEL = {
	page: "Critical",
	update: "Updates",
	warn: "Warnings",
	held: "Held",
	database_review: "Database review",
	recurrence_review: "Recurrence review",
	diagnostic: "Diagnostic",
} as const satisfies Record<SmartAlertsShadowDecisionKind, string>

/** The API calls a critical alert a `page`. Show the same severity as the incident it opens. */
export const alertCountSummary = (counts: V2SmartAlertsShadow["decision_counts"]): string =>
	`${formatNumber(counts.page)} critical · ${countLabel(counts.warn, "warning")}`

/** One line per kind, under the filter that lists it. */
export const DECISION_KIND_MEANING = {
	page: "A critical alert for the service. Maple sends it to the destinations set under Critical",
	update: "An update on an open critical incident. It goes to the same destinations as the critical alert",
	warn: "A low-urgency warning. It goes to the Warnings destinations, when any are set",
	held: "A candidate that was held back, with no notification",
	database_review: "A database signal flagged for review, with no notification",
	recurrence_review: "A recurring pattern flagged for review, with no notification",
	diagnostic: "An internal event, such as a calibration cutoff being set",
} as const satisfies Record<SmartAlertsShadowDecisionKind, string>

type Words = Readonly<{ label: string; meaning: string }>

/** A critical alert, update or warning that reached a destination. */
const SENT = {
	page: { label: "Critical · sent", meaning: "Sent a critical alert for the service" },
	update: { label: "Updated", meaning: "Posted an update on an open critical incident" },
	warn: { label: "Warned", meaning: "Sent a low-urgency warning" },
} as const

/** The same decisions without a notification. */
const UNSENT = {
	page: { label: "Critical · unsent", meaning: "Recorded a critical alert without sending a notification" },
	update: { label: "Would update", meaning: "Would have posted an update on an open critical incident" },
	warn: { label: "Would warn", meaning: "Would have sent a low-urgency warning" },
} as const satisfies Record<keyof typeof SENT, Words>

const isNotifying = (kind: SmartAlertsShadowDecisionKind): kind is keyof typeof SENT => kind in SENT

type Sendable = Pick<V2SmartAlertsShadowDecision, "decision" | "notified_at">

const wordsOf = ({ decision, notified_at }: Sendable): Words =>
	isNotifying(decision)
		? (notified_at === null ? UNSENT : SENT)[decision]
		: { label: DECISION_KIND_LABEL[decision], meaning: DECISION_KIND_MEANING[decision] }

/** A row's badge distinguishes sent notifications from recorded decisions. */
export const decisionLabel = (decision: Sendable): string => wordsOf(decision).label

/** The badge's tooltip, in the same tense as its label. */
export const decisionMeaning = (decision: Sendable): string => wordsOf(decision).meaning

/** A critical alert is the strongest tone, a warning the warning tone, the rest neutral. */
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

/**
 * The rows of every page read so far, in order, each once. A later read of a row replaces an
 * earlier one that was not sent yet, so a decision sent between two reads shows as sent.
 */
export const uniqueDecisions = (
	rows: ReadonlyArray<V2SmartAlertsShadowDecision>,
): ReadonlyArray<V2SmartAlertsShadowDecision> => {
	const byKey = new Map<string, V2SmartAlertsShadowDecision>()
	Arr.forEach(rows, (row) => {
		const key = decisionKey(row)
		const first = byKey.get(key)
		if (first === undefined || (first.notified_at === null && row.notified_at !== null))
			byKey.set(key, row)
	})
	return Arr.fromIterable(byKey.values())
}

/**
 * The worker's reason as text. It sends short codes (`scope_cooldown`, `severe_errors, http_5xx`),
 * so underscores read as spaces and the first letter is capitalised.
 */
export const reasonText = (reason: string): string => Str.capitalize(Str.replaceAll("_", " ")(reason))

/** Keep the policy reason visible even when the candidate was held. */
export const evidenceText = (e: NonNullable<V2SmartAlertsShadowDecision["evidence"]>): string => {
	const format = (value: number) => {
		switch (e.unit) {
			case "ms":
				return formatDuration(value)
			case "ratio":
				return formatPercent(value)
			case "per_minute":
				return `${formatNumber(value)}/min`
			case "count":
				return formatNumber(value)
		}
	}
	return Arr.join(
		Arr.filter(
			[
				`${Str.capitalize(e.metric)} ${format(e.value)}`,
				e.baseline === undefined ? "" : `baseline ${format(e.baseline)}`,
				e.target ?? "",
				e.window_minutes === undefined ? "" : `${e.window_minutes}m`,
				e.sample_count === undefined
					? ""
					: `${formatNumber(e.sample_count)} ${e.sample_count === 1 ? "sample" : "samples"}`,
			],
			Str.isNonEmpty,
		),
		" · ",
	)
}
