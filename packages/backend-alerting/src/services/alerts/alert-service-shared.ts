import {
	evaluateAlertObservation,
	interleaveAlertRulesByTenant,
	maxSeverity,
	nearestSeverity,
} from "@maple/alerting-core"
import { warehouseDateTime64 } from "@maple/query-engine"
import {
	AlertComparator as AlertComparatorSchema,
	type AlertDestinationDecryptionError,
	AlertDestinationDocument,
	type AlertDestinationId,
	type AlertDestinationStoredConfigInvalidError,
	AlertEscalationRunId,
	AlertEventType as AlertEventTypeSchema,
	type AlertEventType as AlertEventTypeValue,
	AlertFlowRunId,
	type AlertGroupBy,
	AlertIncidentDocument,
	AlertIncidentEventId,
	AlertIncidentHoldReason,
	type AlertIncidentId,
	type AlertIncidentLabels,
	AlertIncidentStatus,
	AlertRuleDocument,
	AlertRuleId,
	AlertSeverity as AlertSeveritySchema,
	type AlertSeverity,
	AlertSignalType as AlertSignalTypeSchema,
	type AlertSilenceId,
	type AlertValidationError,
	OrgId,
	UNGROUPED_GROUP_KEY,
	UserId,
} from "@maple/domain/http"
import type { AlertIncidentRow, AlertRuleStateRow } from "@maple/db/tables"
import {
	Number as Num,
	Array as Arr,
	Cause,
	Chunk,
	Effect,
	HashMap,
	HashSet,
	Option,
	type Ref,
	Schema,
} from "effect"
import type { AlertChecksRow } from "@maple/domain/tinybird"
import type { GroupedAlertObservation } from "@maple/query-engine/runtime"
import { summarizeCause } from "@maple/backend-platform/describe-cause"
import type { AlertNotificationPayload } from "@maple/backend-notifications/AlertNotificationPayload"
import type { ResolvedAfterHold } from "@maple/backend-notifications/push/MobilePushService"
import { UPTIME_CERTIFICATE_GROUP_KEY } from "@maple/backend-alerting/uptime/UptimeAlertSource"
import { sloRuleThresholds } from "@maple/backend-alerting/slos/slo-alert-rule"
import { SLO_BUDGET_GROUP_KEY } from "@maple/domain/slo"
import type { RoutingFlow } from "./alert-flow-routing"
import { formatComparator } from "@maple/backend-notifications/alert-formatting"
import {
	isGroupedPlan,
	tracksAbsentGroups,
	makeAlertValidationError as makeValidationError,
	type NormalizedRule,
} from "./AlertRuleModel"
import { ruleAtSeverity } from "./alert-thresholds"
import type { AnomalyAlertObservation } from "./anomaly/AnomalyAlertSource"
import {
	StoredDeliveryPayloadSchema,
	type StoredDeliveryPayload,
} from "@maple/backend-notifications/delivery/stored-payload"
import type { LivenessReason } from "./telemetry-liveness"

export const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))

/**
 * An anomaly rule's evaluation also carries the anomaly it observed, for linking and display; an
 * uptime rule's certificate group carries the label it is shown under.
 */
export type EvaluatedRule = import("@maple/alerting-core").AlertEvaluation & {
	readonly anomaly?: AnomalyAlertObservation
	readonly groupLabel?: string
	/** Why it resolved when no check said so; notifications show it for every signal. */
	readonly resolutionNote?: string
	/**
	 * What each severity of this check was judged against, when that is not the rule's stored
	 * tier: an SLO's firing tier has its own factor, and its budget group breaches at the whole budget.
	 */
	readonly tierThresholds?: Partial<Record<AlertSeverity, number>>
}

/** A flap that opened without a page told nobody, so its resolve tells nobody either. */
export const toldNobody = (
	incident: Pick<AlertIncidentRow, "lastDeliveredEventType" | "lastNotifiedAt">,
): boolean => incident.lastDeliveredEventType == null && incident.lastNotifiedAt != null

/** A check that says the group is well: nothing breaching, and nothing held either. */
const isCleanHealthy = (evaluation: EvaluatedRule): boolean =>
	evaluation.status === "healthy" && Arr.every(evaluation.levels, (level) => level.status === "clear")

/**
 * A check that ends the quiet after a resolve by hand: the group is well, or there is nothing left
 * to measure (a rule that counts errors reads no data once they stop).
 */
export const endsQuiet = (evaluation: EvaluatedRule): boolean =>
	isCleanHealthy(evaluation) || (evaluation.status === "skipped" && evaluation.skipReason === "no_data")

/** A check that read data for its group, whatever it made of it: not one derived from an empty window. */
export const readsData = (evaluation: EvaluatedRule): boolean =>
	!evaluation.derivedFromNoData && evaluation.skipReason !== "no_data"

/**
 * The longest a resolve by hand keeps its group quiet. A group that never reads well again (it
 * left the rule's results, its check keeps failing) would otherwise be muted for good.
 */
export const QUIET_AFTER_RESOLVE_CEILING_MS = Num.multiply(Num.multiply(24, 60), 60_000)

/** The service and environment an anomaly is about; null when it names neither. */
export const anomalyIncidentLabels = (anomaly: AnomalyAlertObservation): AlertIncidentLabels | null => {
	const labels: AlertIncidentLabels = {
		...(anomaly.serviceName === "" ? undefined : { service: anomaly.serviceName }),
		...(anomaly.deploymentEnv === "" ? undefined : { environment: anomaly.deploymentEnv }),
	}
	return labels.service === undefined && labels.environment === undefined ? null : labels
}

/** An open incident's labels: this tick's anomaly when it names one, else what the incident stored. */
export const incidentLabels = (
	evaluation: EvaluatedRule,
	incident: { readonly labelsJson: AlertIncidentLabels | null },
): AlertIncidentLabels | null =>
	(evaluation.anomaly === undefined ? null : anomalyIncidentLabels(evaluation.anomaly)) ??
	incident.labelsJson

/**
 * A tick's claim on a rule expired and another tick re-claimed it before this
 * one finished writing. The rule's remaining writes and notifications belong to
 * the new claimant, so this tick stops processing the rule.
 */
export class AlertRuleClaimLostError extends Schema.TaggedError<AlertRuleClaimLostError>()(
	"@maple/alerts/AlertRuleClaimLostError",
	{
		message: Schema.String,
		ruleId: AlertRuleId,
		claimedAt: Schema.Number,
		currentClaimAt: Schema.NullOr(Schema.Number),
	},
) {}

/**
 * The claim a tick holds on a rule: its `alert_rule_claims.last_scheduled_at`,
 * plus the `alert_rules.updated_at` of the config the tick is evaluating.
 */
export interface RuleClaim {
	readonly ruleId: AlertRuleId
	readonly claimedAt: number
	readonly ruleUpdatedAt: number
}

/** One delivery row an incident event will queue, built before the write that queues it. */
export interface PreparedIncidentDelivery {
	readonly orgId: OrgId
	readonly incidentId: AlertIncidentId
	readonly ruleId: AlertRuleId
	readonly destinationId: AlertDestinationId
	readonly eventType: AlertEventTypeValue
	readonly payload: Record<string, unknown>
	readonly scheduledAt: number
	/** Set when a silence holds this delivery back: it is written `silenced` and never sent. */
	readonly silenceId: AlertSilenceId | null
	/** An alert flow node's id: two nodes telling one destination in the same tick keep both rows. */
	readonly keySuffix?: string
}

/**
 * One rule's state rows that need no other write this tick, keyed by group,
 * and the check rows reporting them, held back until those rows commit.
 */
export interface RuleStateBuffer {
	readonly rows: HashMap.HashMap<string, AlertRuleStateRow>
	readonly checks: Chunk.Chunk<AlertChecksRow>
}
export type RuleStateWrites = Ref.Ref<RuleStateBuffer>

export const emptyRuleStateBuffer: RuleStateBuffer = { rows: HashMap.empty(), checks: Chunk.empty() }

export type AlertDestinationStorageError =
	| AlertDestinationDecryptionError
	| AlertDestinationStoredConfigInvalidError

export const decodeUserIdOption = Schema.decodeUnknownOption(UserId)

/** What the liveness gate decided for an incident whose breach stopped appearing. */
export type LivenessGateDecision =
	| {
			readonly kind: "resolve"
			/** Overrides the caller's resolve reason when the incident was held first. */
			readonly reason: string | null
			readonly heldForMs: number
	  }
	| {
			readonly kind: "hold"
			readonly reason: Exclude<LivenessReason, "ok" | "no_baseline">
			readonly heldSinceMs: number
			readonly ceilingMs: number | null
	  }

export const decodeAlertRuleIdSync = Schema.decodeUnknownSync(AlertRuleDocument.fields.id)
export const decodeAlertIncidentIdSync = Schema.decodeUnknownSync(AlertIncidentDocument.fields.id)
export const decodeAlertIncidentEventIdSync = Schema.decodeUnknownSync(AlertIncidentEventId)
export const decodeAlertEscalationRunIdSync = Schema.decodeUnknownSync(AlertEscalationRunId)
export const decodeAlertFlowRunIdSync = Schema.decodeUnknownSync(AlertFlowRunId)

/** An incident that leaves `open` stops being acknowledged; its history stays in `alert_incident_events`. */
export const clearedAcknowledgement = {
	acknowledgedAt: null,
	acknowledgedByUserId: null,
	acknowledgedByName: null,
	acknowledgedVia: null,
} as const

export const decodeIsoDateTimeStringSync = Schema.decodeUnknownSync(AlertDestinationDocument.fields.createdAt)
export const decodeAlertSeveritySync = Schema.decodeUnknownSync(AlertSeveritySchema)
export const decodeAlertSignalTypeSync = Schema.decodeUnknownSync(AlertSignalTypeSchema)
export const decodeAlertComparatorSync = Schema.decodeUnknownSync(AlertComparatorSchema)
export const decodeAlertIncidentStatusSync = Schema.decodeUnknownSync(AlertIncidentStatus)
const decodeAlertIncidentHoldReasonSync = Schema.decodeUnknownSync(AlertIncidentHoldReason)
export const decodeAlertEventTypeSync = Schema.decodeUnknownSync(AlertEventTypeSchema)
export const decodeOrgIdSync = Schema.decodeUnknownSync(OrgId)

const decodeAlertSeverityOption = Schema.decodeUnknownOption(AlertSeveritySchema)

/** The hold a resolve is ending, or null when the incident was never held. */
export const afterHold = (
	incident: Pick<AlertIncidentRow, "holdReason">,
	heldForMs: number,
): ResolvedAfterHold | null =>
	incident.holdReason === null
		? null
		: { reason: decodeAlertIncidentHoldReasonSync(incident.holdReason), heldForMs }

/**
 * The tier fields a delivery dispatches with. The rule's tiers come from the
 * queued event when it carries them, so the key an event pages under cannot
 * change between queueing and a retry; older payloads fall back to the rule as
 * it is now. The peak is the higher of the event's and the incident's, so an
 * alert opened later still closes.
 */
export const dispatchTierFields = (
	queuedSeverities: ReadonlyArray<string> | undefined,
	queuedPeak: string | null,
	incidentPeak: string | null,
	currentRule: Option.Option<{ readonly thresholds: ReadonlyArray<{ readonly severity: AlertSeverity }> }>,
) => {
	const ruleSeverities =
		queuedSeverities === undefined
			? Option.map(currentRule, (condition) => Arr.map(condition.thresholds, (tier) => tier.severity))
			: Option.some(
					Arr.flatMap(queuedSeverities, (severity) =>
						Option.toArray(decodeAlertSeverityOption(severity)),
					),
				)
	const peak = maxSeverity(
		Option.getOrNull(decodeAlertSeverityOption(queuedPeak)),
		Option.getOrNull(decodeAlertSeverityOption(incidentPeak)),
	)
	return {
		...Option.match(ruleSeverities, {
			onNone: () => undefined,
			onSome: (value) => ({ ruleSeverities: value }),
		}),
		...(peak === null ? undefined : { incidentPeakSeverity: peak }),
	}
}

/** The rule as an incident's resolve sees it: its tier (or the one the rule kept), up to its peak. */
export const ruleForResolve = (
	rule: NormalizedRule,
	incident: Pick<AlertIncidentRow, "severity" | "peakSeverity">,
) =>
	ruleAtSeverity(
		rule,
		nearestSeverity(
			decodeAlertSeveritySync(incident.severity),
			Arr.map(rule.thresholds, (tier) => tier.severity),
		),
		incident.peakSeverity === null ? null : decodeAlertSeveritySync(incident.peakSeverity),
	)

export const describeHold = (reason: Exclude<LivenessReason, "ok" | "no_baseline">): string => {
	switch (reason) {
		case "volume_collapsed":
			return "reduced"
		case "no_data":
			return "absent"
		case "sampling_changed":
			return "resampled"
		case "probe_failed":
			return "unverifiable"
	}
}

export const isServiceGroupBy = (groupBy: AlertGroupBy | null): boolean =>
	groupBy != null && groupBy.length === 1 && groupBy[0] === "service.name"

export const resolveServiceLinkName = (
	rule: Pick<NormalizedRule, "serviceNames" | "groupBy">,
	groupKey: string | null,
): string | null => {
	if (rule.serviceNames.length === 1) return rule.serviceNames[0] ?? null
	if (groupKey != null && groupKey !== UNGROUPED_GROUP_KEY && isServiceGroupBy(rule.groupBy)) {
		return groupKey
	}
	return null
}

/** Builds the dashboard link a notification carries from the rule's own fields. */
export const makeNotificationLinkUrl =
	(composeLinkUrl: AlertNotificationPayload["composeLinkUrl"]) =>
	(
		rule: Pick<NormalizedRule, "serviceNames" | "groupBy">,
		groupKey: string | null,
		incidentId: string | null,
	) =>
		composeLinkUrl(resolveServiceLinkName(rule, groupKey), incidentId)

/** Preserve each org's oldest-first order while preventing one org from monopolizing a tick. */
export const interleaveAlertRulesByOrg = <T extends { readonly orgId: string }>(
	rows: ReadonlyArray<T>,
): ReadonlyArray<T> => interleaveAlertRulesByTenant(rows, (row) => row.orgId)

// Logs and drops a typed failure or a defect, so one rule, chunk or delivery
// cannot end the tick. Interruption still propagates.
export const isolate =
	(message: string, annotations: Record<string, unknown>) =>
	<A, E, R>(self: Effect.Effect<A, E, R>): Effect.Effect<void, never, R> => {
		const log = (cause: Cause.Cause<unknown>) =>
			Effect.logError(message).pipe(
				Effect.annotateLogs({ ...annotations, cause: summarizeCause(cause) }),
			)
		return self.pipe(
			Effect.asVoid,
			Effect.catch((error) => log(Cause.fail(error))),
			Effect.catchDefect((defect) => log(Cause.die(defect))),
		)
	}

export const toIngestDateTime64 = warehouseDateTime64

export type StoredDeliveryPayloadType = StoredDeliveryPayload

export const parseDeliveryPayload = (
	value: unknown,
): Effect.Effect<StoredDeliveryPayloadType, AlertValidationError> =>
	Schema.decodeUnknownEffect(StoredDeliveryPayloadSchema)(value).pipe(
		Effect.mapError((cause) => makeValidationError("Stored delivery payload is invalid", [], cause)),
	)

/** How often an open certificate warning re-notifies: once a day. */
const STANDING_WARNING_RENOTIFY_MINUTES = Num.multiply(24, 60)

/** A certificate to renew or a spent error budget stays open for days: one reminder a day. */
export const isStandingWarning = (rule: Pick<NormalizedRule, "signalType">, groupKey: string): boolean =>
	(rule.signalType === "uptime" && groupKey === UPTIME_CERTIFICATE_GROUP_KEY) ||
	(rule.signalType === "slo_burn_rate" && groupKey === SLO_BUDGET_GROUP_KEY)

/** Whether an SLO rule's stored thresholds or window differ from what its target gives. */
export const sloRuleIsStale = (
	rule: Pick<NormalizedRule, "thresholds" | "windowMinutes">,
	targetPercent: number,
): boolean => {
	const expected = sloRuleThresholds(targetPercent)
	return (
		rule.windowMinutes !== expected.windowMinutes ||
		Arr.some(
			rule.thresholds,
			(tier) => Math.abs(Num.subtract(tier.value, expected.valueOf(tier.severity))) > 1e-9,
		)
	)
}

export const reminderMinutesFor = (
	rule: Pick<NormalizedRule, "signalType" | "renotifyIntervalMinutes">,
	groupKey: string,
): number =>
	isStandingWarning(rule, groupKey) ? STANDING_WARNING_RENOTIFY_MINUTES : rule.renotifyIntervalMinutes

/**
 * How recent an earlier incident's notification must be for a reopen to be a flap. A spent budget
 * is reminded once a day, but a budget that came back and is spent again within that day is news:
 * the last thing anyone read was that it was back.
 */
export const flapWindowMinutesFor = (
	rule: Pick<NormalizedRule, "signalType" | "renotifyIntervalMinutes">,
	groupKey: string,
): number =>
	rule.signalType === "slo_burn_rate" && groupKey === SLO_BUDGET_GROUP_KEY
		? rule.renotifyIntervalMinutes
		: reminderMinutesFor(rule, groupKey)

/** `rule` with the given severities' thresholds replaced; the rule itself when there are none. */
export const withTierThresholds = (
	rule: NormalizedRule,
	tierThresholds: Partial<Record<AlertSeverity, number>> | undefined,
): NormalizedRule =>
	tierThresholds === undefined
		? rule
		: {
				...rule,
				threshold: tierThresholds[rule.severity] ?? rule.threshold,
				thresholds: Arr.map(rule.thresholds, (tier) => ({
					...tier,
					value: tierThresholds[tier.severity] ?? tier.value,
				})),
			}

/** What an empty result observes: the engine's no-data fallback. */
export const EMPTY_OBSERVATION = { value: null, sampleCount: 0, hasData: false } as const

export const applyEvaluationLogic = (
	rule: NormalizedRule,
	obs: Pick<GroupedAlertObservation, "value" | "sampleCount" | "hasData">,
	reasonOverride?: string,
): EvaluatedRule =>
	evaluateAlertObservation(
		{
			comparator: rule.comparator,
			threshold: rule.threshold,
			thresholdUpper: rule.thresholdUpper,
			tiers: rule.thresholds,
			minimumSampleCount: rule.minimumSampleCount,
			noDataBehavior: rule.compiledPlan.noDataBehavior,
		},
		obs,
		reasonOverride ??
			`${rule.signalType} ${formatComparator(rule.comparator, rule.threshold, rule.thresholdUpper)}`,
	)

export const makeSyntheticResolveEvaluation = (
	normalized: NormalizedRule,
	reason: string,
): EvaluatedRule => ({
	status: "healthy",
	value: null,
	sampleCount: 0,
	threshold: normalized.threshold,
	thresholdUpper: normalized.thresholdUpper,
	comparator: normalized.comparator,
	levels: Arr.map(normalized.thresholds, (tier) => ({
		severity: tier.severity,
		status: "clear",
	})),
	reason,
	// This "healthy" is fabricated for config-driven resolves (rule changed,
	// group vanished), not derived from an empty query window. Callers that
	// resolve on absence gate themselves — see resolveOrphanedGroupIncidents.
	derivedFromNoData: false,
})

export const computeStaleGroupKeys = (
	oldRule: NormalizedRule,
	newRule: NormalizedRule,
): HashSet.HashSet<string> => {
	const removedServices = HashSet.difference(
		HashSet.fromIterable(oldRule.serviceNames),
		HashSet.fromIterable(newRule.serviceNames),
	)
	const newlyExcluded = HashSet.difference(
		HashSet.fromIterable(newRule.excludeServiceNames),
		HashSet.fromIterable(oldRule.excludeServiceNames),
	)
	return HashSet.union(removedServices, newlyExcluded)
}

const groupByEqual = (a: ReadonlyArray<string> | null, b: ReadonlyArray<string> | null): boolean => {
	if (a == null || b == null) return a == null && b == null
	if (a.length !== b.length) return false
	for (let i = 0; i < a.length; i = Num.increment(i)) {
		if (a[i] !== b[i]) return false
	}
	return true
}

/**
 * The user-facing grouping keys a rule evaluates by — rule-level groupBy,
 * or the builder draft's groupBy for builder_query rules (which always
 * persist rule-level groupBy as null). Compared at key level because
 * different attribute keys (attr.http.route vs attr.http.method) compile
 * to the same spec token ("attribute").
 */
const effectiveGroupByKeys = (rule: NormalizedRule): ReadonlyArray<string> | null => {
	if (rule.groupBy != null && rule.groupBy.length > 0) return rule.groupBy
	const draft = rule.queryBuilderDraft
	if (
		rule.signalType === "builder_query" &&
		draft?.addOns?.groupBy === true &&
		draft.groupBy != null &&
		draft.groupBy.length > 0
	) {
		return draft.groupBy
	}
	return null
}

const encodePlanQuery = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))

/** A plan's query as its groups see it: the bucket width follows the window and moves no group. */
const groupingQueryKey = (query: NormalizedRule["compiledPlan"]["query"]): string =>
	encodePlanQuery({ ...query, bucketSeconds: 0 })

export const ruleStructureChanged = (oldRule: NormalizedRule, newRule: NormalizedRule): boolean => {
	if (!groupByEqual(effectiveGroupByKeys(oldRule), effectiveGroupByKeys(newRule))) return true
	if (oldRule.signalType !== newRule.signalType) return true
	// An incident opened on an empty window cannot resolve once empty windows are skipped again.
	if (oldRule.compiledPlan.noDataBehavior !== newRule.compiledPlan.noDataBehavior) return true
	// A rule that expects its groups to keep reporting remembers them by key, and another
	// query (a filter, an environment, a metric) answers with other groups.
	if (
		tracksAbsentGroups(newRule.compiledPlan) &&
		groupingQueryKey(oldRule.compiledPlan.query) !== groupingQueryKey(newRule.compiledPlan.query)
	) {
		return true
	}
	// An anomaly rule keys its groups by anomaly whatever its service scope.
	const mode = (r: NormalizedRule) =>
		r.signalType === "anomaly"
			? "anomaly"
			: isGroupedPlan(r.compiledPlan)
				? "grouped"
				: r.serviceNames.length > 1
					? "multi"
					: "single"
	return mode(oldRule) !== mode(newRule)
}

/** An edit after which the rule forgets its groups and incidents: switched off, or judged another way. */
export const ruleStartsFresh = (oldRule: NormalizedRule, newRule: NormalizedRule): boolean =>
	(oldRule.enabled && !newRule.enabled) || ruleStructureChanged(oldRule, newRule)

// Unchanged-state ticks skip the alert_rule_states upsert so the Electric
// shape stays quiet; lastEvaluatedAt is refreshed at most this often. Under
// 5 minutes, so claim jitter cannot skip a refresh on a 5-minute rule.
export const STATE_HEARTBEAT_MS = Num.multiply(4.5, 60_000)

/**
 * The two per-rule reads the scheduler used to issue inside its loop,
 * fetched once for the whole tick.
 *
 * Between them these were ~13k queries/hour in production — one
 * `alert_rule_states` select and one `alert_incidents` select per rule per
 * group per minute, each paying a full dial under `DatabasePgLive`.
 *
 * Hoisting them is not a staleness trade, because of how the writes are
 * scoped. Every key here is `(orgId, ruleId, groupKey)`, `processEvaluation`
 * runs at most once per key per tick, and its writes only ever touch its own
 * key: the state upsert targets that key's primary key, and both incident
 * updates target `openIncident.id` — the incident belonging to that same
 * key. So no group can read a value another group has invalidated.
 *
 * `openIncidentsForRule` is the exception and is documented at its use site
 * in `resolveOrphanedGroupIncidents`.
 */
export interface TickPrefetch {
	readonly stateFor: (orgId: OrgId, ruleId: AlertRuleId, groupKey: string) => AlertRuleStateRow | null
	readonly openIncidentFor: (orgId: OrgId, ruleId: AlertRuleId, groupKey: string) => AlertIncidentRow | null
	readonly openIncidentsForRule: (orgId: OrgId, ruleId: AlertRuleId) => ReadonlyArray<AlertIncidentRow>
	/** The group keys the rule had state rows for when the tick began. */
	readonly stateKeysForRule: (orgId: OrgId, ruleId: AlertRuleId) => ReadonlyArray<string>
	/** The incidents someone resolved by hand in this group that it has not been well since. */
	readonly quietFor: (
		orgId: OrgId,
		ruleId: AlertRuleId,
		groupKey: string,
	) => ReadonlyArray<AlertIncidentRow["id"]>
	/** Enabled alert flows that read the rule: its breaches start their runs instead of incidents. */
	readonly flowsFor: (orgId: OrgId, ruleId: AlertRuleId) => ReadonlyArray<RoutingFlow>
	/**
	 * Every group of the rule that is quiet after a resolve by hand, with those incidents.
	 * `readNoData` is set when the incident's last check was an empty window.
	 */
	readonly quietGroupsForRule: (
		orgId: OrgId,
		ruleId: AlertRuleId,
	) => ReadonlyArray<{
		readonly id: AlertIncidentRow["id"]
		readonly groupKey: string
		readonly readNoData: boolean
	}>
}
