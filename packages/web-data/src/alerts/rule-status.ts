import { ALERT_MAX_EVALUATION_INTERVAL_MINUTES, alertRuleIntervalMinutes } from "@maple/query-client/datetime"
import type { AlertDeliveryEventDocument, AlertIncidentDocument, AlertRuleDocument } from "@maple/domain/http"
import type { AlertRuleStateRow } from "../collections/alerts"
import { countLabel } from "@maple/ui/lib/format"
import { Number as Num, DateTime, Array as Arr, Option } from "effect"

/**
 * Derived health of an alert rule, in display-priority order:
 * disabled → firing → error → stale → few-samples → no-data → healthy.
 */
export type RuleStatus = "disabled" | "firing" | "error" | "stale" | "few-samples" | "no-data" | "healthy"

export interface RuleAttention {
	/** Enabled but routed nowhere — it can fire but nobody gets told. */
	readonly noDestinations: boolean
	/** The most recent delivery attempt for this rule failed. */
	readonly recentDeliveryFailure: boolean
	/** The scheduler slowed the rule down after its query kept hitting its time limit. */
	readonly slowedDown: boolean
}

/**
 * The newest delivery (of a newest-first list) that says whether pages arrive. A skipped page
 * does; a skipped reminder or all-clear does not, since a destination can take pages without them.
 */
export const latestDelivery = (
	events: ReadonlyArray<AlertDeliveryEventDocument>,
): AlertDeliveryEventDocument | null =>
	Option.getOrNull(
		Option.orElse(
			Arr.findFirst(events, (event) => event.status !== "skipped" || event.eventType === "trigger"),
			() => Arr.head(events),
		),
	)

export interface DerivedRuleStatus {
	readonly status: RuleStatus
	readonly attention: RuleAttention
	/** Why the status is what it is — one short human sentence. */
	readonly reason: string | null
}

/**
 * A rule counts as stale after 3 of its check intervals, and never before 3x the
 * 5-minute `last_evaluated_at` heartbeat. Not scaled by `windowMinutes`: that hid
 * scheduler outages for up to 3x the window (72h on a daily rule).
 * Shared with the diagnosis panel so both surfaces agree on "stale".
 */
export const staleThresholdMs = (
	rule: Pick<AlertRuleDocument, "windowMinutes" | "evaluationIntervalMinutes" | "slowedIntervalMinutes">,
): number =>
	Num.multiply(
		Num.multiply(
			3,
			Num.ReducerMax.combine(ALERT_MAX_EVALUATION_INTERVAL_MINUTES, alertRuleIntervalMinutes(rule)),
		),
		60_000,
	)

const lastEvaluatedMs = (
	rule: AlertRuleDocument,
	states: ReadonlyArray<AlertRuleStateRow>,
): number | null => {
	let latest: number | null =
		rule.lastEvaluatedAt != null
			? (Option.getOrUndefined(DateTime.make(rule.lastEvaluatedAt))?.epochMilliseconds ?? Number.NaN)
			: null
	for (const state of states) {
		if (state.last_evaluated_at == null) continue
		const t =
			Option.getOrUndefined(DateTime.make(state.last_evaluated_at))?.epochMilliseconds ?? Number.NaN
		if (!Number.isFinite(t)) continue
		if (latest == null || t > latest) latest = t
	}
	return latest
}

/** The state row worth displaying: breached > error > skipped > healthy, latest first. */
export function worstState(states: ReadonlyArray<AlertRuleStateRow>): AlertRuleStateRow | null {
	const rank = (state: AlertRuleStateRow): number => {
		if (state.last_status === "breached") return 3
		if (state.last_error != null) return 2
		if (state.last_status === "skipped") return 1
		return 0
	}
	let best: AlertRuleStateRow | null = null
	for (const state of states) {
		if (best == null) {
			best = state
			continue
		}
		const cmp = Num.subtract(rank(state), rank(best))
		if (cmp > 0) best = state
		else if (cmp === 0) {
			const a =
				state.last_evaluated_at != null
					? (Option.getOrUndefined(DateTime.make(state.last_evaluated_at))?.epochMilliseconds ??
						Number.NaN)
					: 0
			const b =
				best.last_evaluated_at != null
					? (Option.getOrUndefined(DateTime.make(best.last_evaluated_at))?.epochMilliseconds ??
						Number.NaN)
					: 0
			if (a > b) best = state
		}
	}
	return best
}

/** A destination or an escalation chain on any tier routes the rule. */
export const isRuleRouted = (rule: AlertRuleDocument): boolean =>
	rule.destinationIds.length > 0 ||
	Arr.some(
		rule.thresholds,
		(tier) => tier.destinationIds.length > 0 || (tier.escalationChainId ?? null) !== null,
	)

/**
 * A skipped state that saw data, just less than the rule's minimum. The state row keeps no skip
 * reason, but a no-data window counts zero samples and a below-minimum one counts at least one.
 */
export const isBelowMinSamples = (
	rule: Pick<AlertRuleDocument, "minimumSampleCount">,
	state: Pick<AlertRuleStateRow, "last_status" | "last_sample_count">,
): boolean =>
	state.last_status === "skipped" &&
	state.last_sample_count !== null &&
	state.last_sample_count > 0 &&
	state.last_sample_count < rule.minimumSampleCount

/**
 * Derive the display status for a rule from everything the client knows about
 * it: the rule document, its live-synced per-group states (may be empty on
 * non-Electric builds — the derivation then degrades to the rule doc fields),
 * its open incidents, and its recent delivery events (pre-filtered to this
 * rule, newest first — the org-wide listDeliveryEvents order).
 */
export function deriveRuleStatus(input: {
	rule: AlertRuleDocument
	states: ReadonlyArray<AlertRuleStateRow>
	openIncidents: ReadonlyArray<AlertIncidentDocument>
	deliveryEvents: ReadonlyArray<AlertDeliveryEventDocument>
	now: number
	/** A live alert flow routes the rule: the flow decides who hears, so no destinations is fine. */
	isFlowRouted?: boolean
}): DerivedRuleStatus {
	const { rule, states, openIncidents, deliveryEvents, now } = input

	const attention: RuleAttention = {
		// A destination or an escalation chain on any tier routes the rule.
		noDestinations: rule.enabled && input.isFlowRouted !== true && !isRuleRouted(rule),
		recentDeliveryFailure: latestDelivery(deliveryEvents)?.status === "failed",
		slowedDown: rule.enabled && rule.slowedIntervalMinutes !== null,
	}

	if (!rule.enabled) {
		return { status: "disabled", attention, reason: "Rule is disabled" }
	}

	if (openIncidents.length > 0) {
		return {
			status: "firing",
			attention,
			reason: countLabel(openIncidents.length, "open incident"),
		}
	}

	const errorMessage = Option.match(
		Arr.findFirst(states, (s) => s.last_error != null),
		{
			onNone: () => rule.lastEvaluationError,
			onSome: (state) => state.last_error ?? rule.lastEvaluationError,
		},
	)
	if (errorMessage != null) {
		return { status: "error", attention, reason: errorMessage }
	}

	// A rule a live alert flow routes opens no incident of its own: its open episodes are what fire.
	const breaching = Arr.filter(states, (s) => s.signal_since != null).length
	if (input.isFlowRouted === true && breaching > 0) {
		return {
			status: "firing",
			attention,
			reason: `${countLabel(breaching, "group")} breaching, handled by an alert flow`,
		}
	}

	const evaluatedAt = lastEvaluatedMs(rule, states)
	if (evaluatedAt == null || Num.subtract(now, evaluatedAt) > staleThresholdMs(rule)) {
		return {
			status: "stale",
			attention,
			reason: evaluatedAt == null ? "Never checked" : "Not checked recently",
		}
	}

	// Skipped only when we have state rows and ALL of them last skipped:
	// a single skipped group among healthy ones is normal for grouped rules.
	if (states.length > 0 && Arr.every(states, (s) => s.last_status === "skipped")) {
		const fewSamples = Arr.filter(states, (s) => isBelowMinSamples(rule, s)).length
		if (fewSamples === states.length)
			return {
				status: "few-samples",
				attention,
				reason: `Every recent check had under ${rule.minimumSampleCount} samples`,
			}
		return {
			status: "no-data",
			attention,
			reason:
				fewSamples === 0
					? "All recent checks were skipped (no data)"
					: `All recent checks were skipped: ${countLabel(fewSamples, "group")} under ${rule.minimumSampleCount} samples, the rest with no data`,
		}
	}

	return { status: "healthy", attention, reason: null }
}

/** Whether the derived status (or an attention flag) needs the user's eyes. */
export function needsAttention(derived: DerivedRuleStatus): boolean {
	return (
		derived.status === "error" ||
		derived.status === "stale" ||
		derived.status === "few-samples" ||
		derived.status === "no-data" ||
		derived.attention.noDestinations ||
		derived.attention.recentDeliveryFailure ||
		derived.attention.slowedDown
	)
}
