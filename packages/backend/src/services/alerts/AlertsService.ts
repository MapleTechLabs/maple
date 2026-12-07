import type { AlertFlowId, EscalationChainId, StatusPageComponentId, StatusPageId } from "@maple/primitives"
import {
	closeSignalEpisode,
	closeSignalEpisodes,
	openSignalEpisode,
	routingFlowsByRule,
	selectRoutingFlows,
	setSignalSeverity,
	virtualSignalIncident,
	type RoutingFlow,
	type SignalEpisode,
} from "./alert-flow-routing"
import { IncidentResolvedDeferred } from "./alert-flow-workflow"
import { completeFlowDeferred, WorkflowActivityCommitter } from "./pg-workflow-engine"
import { OrgProductService } from "@maple/backend/services/org/OrgProductService"
import {
	alertDeliveryRetryDelayMs,
	canRetryAlertDelivery,
	evaluateAlertObservation,
	highestBreachedLevel,
	interleaveAlertRulesByTenant,
	makeAlertDeliveryKey,
	maxSeverity,
	nearestSeverity,
	planAlertLifecycle,
	type AlertLifecycleInput,
} from "@maple/alerting-core"
import {
	alertIntervalsFitting,
	alertQueryLimits,
	alertRuleIntervalMinutes,
	nextSlowerAlertInterval,
	ENGINE_UNGROUPED_GROUP_KEY,
	formatWarehouseDateTime,
	isAlertRuleDue,
	snapAlertWindowEndMs,
	warehouseDateTime64,
	parseWarehouseDateTime,
} from "@maple/query-engine"
import { CompiledAlertQueryPlan } from "@maple/domain/query-engine"
import {
	AlertComparator as AlertComparatorSchema,
	type AlertEvaluationErrorKind,
	AlertDeliveryError,
	type AlertDeliveryFailure,
	AlertDestinationDecryptionError,
	AlertDestinationDocument,
	AlertDestinationStoredConfigInvalidError,
	AlertEvaluationResult,
	AlertEventType as AlertEventTypeSchema,
	AlertForbiddenError,
	AlertIncidentDocument,
	AlertIncidentEventId,
	AlertEscalationRunId,
	AlertFlowRunId,
	AlertIncidentHoldReason,
	AlertIncidentNotFoundError,
	AlertIncidentResolvedError,
	AlertIncidentStatus,
	type AlertDestinationNotFoundError,
	type AlertRuleDestinationNotFoundError,
	type AlertRuleNotFoundError,
	type AlertRuleStoredConfigInvalidError,
	AlertPersistenceError,
	AlertRuleDocument,
	AlertRulePreviewFiringSpan,
	AlertRulePreviewPoint,
	AlertRulePreviewResponse,
	AlertRulePreviewSeries,
	AlertQueryTiming,
	type AlertRulePreviewRequest,
	AlertSeverity as AlertSeveritySchema,
	type AlertSeverity,
	AlertSignalType as AlertSignalTypeSchema,
	AlertValidationError,
	type AlertEventType as AlertEventTypeValue,
	type AlertRuleUpsertRequest,
	type AlertGroupBy,
	UNGROUPED_GROUP_KEY,
	alertSilenceGroupBy,
	type AlertIncidentLabels,
	OrgId,
	AlertRuleId,
	type AlertDestinationId,
	type AlertIncidentId,
	type AlertSilenceId,
	type WarehouseQueryPathError,
	QueryEngineTimeoutError,
	type QueryEngineValidationError,
	WarehouseUpstreamError,
	UserId,
	isManagedSignalType,
} from "@maple/domain/http"
import * as PG from "@maple-dev/effect-orm/postgres"
import * as Orm from "@maple-dev/effect-orm/database"
import {
	AlertDeliveryEvents,
	AlertFlowRuns,
	AlertFlowRunSteps,
	type AlertDeliveryEventRow,
	AlertDestinations,
	type AlertDestinationRow,
	AlertIncidentEvents,
	AlertIncidents,
	AlertMemberNotifications,
	type AlertIncidentRow,
	AlertRuleClaims,
	AlertRules,
	AlertRuleStates,
	type AlertRuleStateRow,
} from "@maple/db/tables"
import type { MapleDb, MapleDbError } from "@maple/db/client"
import {
	DateTime,
	Array as Arr,
	Cause,
	Chunk,
	Duration,
	Cache,
	Effect,
	Exit,
	Fiber,
	HashMap,
	HashSet,
	Layer,
	Match,
	Metric,
	MutableHashMap,
	Option,
	Order,
	Predicate,
	Random,
	Record,
	Result,
	Redacted,
	Ref,
	Schema,
	Stream,
	Context,
	String as Str,
	Struct,
} from "effect"
import { HttpClient } from "effect/http"
import * as AlertingMetrics from "@maple/backend/observability/AlertingMetrics"
import { escalateAlertIssue, upsertAlertIssue } from "@maple/backend/services/errors/issue-hub"
import { msToSqlTimestamp } from "@maple/backend/platform/time"
import {
	maybeEnqueueTriage,
	type MaybeEnqueueTriageInput,
} from "@maple/backend/services/errors/ai-triage-enqueue"
import { forkRequestScoped } from "@maple/backend/platform/fork-request-scoped"
import {
	holdCeilingMs,
	type LivenessReason,
	type LivenessVerdict,
	probeLiveness,
} from "@maple/backend/services/alerts/telemetry-liveness"
import { simulateFiringSpans } from "./alert-firing-spans"
import {
	evaluationErrorKind,
	evaluationErrorMessage,
	hasUpstreamStatus,
	isQueryEngineTimeout,
	isQueryLimitFailure,
	isWarehouseQuotaExceeded,
	SLOWDOWN_AFTER_LIMIT_FAILURES,
} from "./alert-evaluation-errors"
import { InvestigationStarter } from "@maple/backend/services/errors/InvestigationStarter"
import { Database } from "@maple/backend/platform/DatabaseLive"
import * as Policy from "@maple/domain/policy"
import { formatComparator, signalCarriesDetail } from "./alert-formatting"
import {
	escalationChainFor,
	escalationChainTierFor,
	ruleAtSeverity,
	tierRoutedUpTo,
	type EscalationChainTier,
} from "./alert-thresholds"
import {
	applyEscalationPlan,
	continuesPass,
	enabledDestinationIds,
	loadStepRecipients,
	stepDestinationIds,
	withoutDepartedMembers,
	type EscalationApplyOutcome,
	type EscalationWorkRow,
	type MemberRecipient,
	alignDueEscalationStep,
	endEscalationRunsAbove,
	loadEscalationChain,
	planEscalationWork,
	refreshEscalationRunPayload,
	selectEscalationWork,
	startEscalationRun,
} from "./alert-escalation-runs"
import {
	acknowledgeDeliveryEventRow,
	lateResolveDeliveryEventRow,
	queuedDeliveryEventRow,
	SKIPPED_POST_PREFIX,
} from "./alert-delivery-rows"
import { relinkedToAlertsList } from "./delivery/deleted-rule-resolve"
import { manualResolveNote } from "./delivery/resolution-notes"
import type { AlertIncidentActor } from "./AlertIncidentAckService"
import { rowToIncidentDocument } from "./AlertReadModelsService"
import { buildChatDigestBlocks, CHAT_DIGEST_THRESHOLD, type ChatDigestItem } from "./delivery/chat-digest"
import { makeIncidentPushBudget, type IncidentPushBudget } from "./alert-push-budget"
import { EmailService } from "@maple/backend/platform/EmailService"
import { Env } from "@maple/backend/platform/Env"
import { OrgClickHouseSettingsService } from "@maple/backend/services/org/OrgClickHouseSettingsService"
import { OrgMembersService } from "@maple/backend/services/org/OrgMembersService"
import { ChatConnectorRegistry } from "@maple/backend/services/integrations/chat-outbound"
import { makeDbExecute } from "@maple/backend/platform/db-execute"
import { makePersistenceError } from "./alert-persistence"
import { QueryEngineService } from "@maple/backend/services/warehouse/QueryEngineService"
import { withAlertEvaluationScope, type GroupedAlertObservation } from "@maple/query-engine/runtime"
import { WarehouseQueryService } from "@maple/backend/services/warehouse/WarehouseQueryService"
import { chartImageUrl, chartWindow, loadChartSeries } from "./alert-chart-series"
import { ALERTING_SYSTEM_USER_ID, systemTenant } from "@maple/backend/services/auth/system-tenant"
import type { AlertChecksRow } from "@maple/domain/tinybird"
import { ChatAlertPoster } from "./ChatAlertPoster"
import { LinearIssueTracker } from "./LinearIssueTracker"

import { MobilePushService, type ResolvedAfterHold } from "@maple/backend/services/push/MobilePushService"
import { AlertRuntime } from "./AlertRuntime"
import { firstMatchingSilence, selectActiveSilences, type MatchedSilence } from "./alert-silence-store"
import {
	alertDestinationKeyringFromEnv,
	isAlertDeliveryFailure,
	makeAlertDestinationDelivery,
} from "./AlertDestinationDelivery"
import { AlertReadModelsService } from "./AlertReadModelsService"
import { makeAlertRulePersistence } from "./AlertRulesService"
import {
	UPTIME_CERTIFICATE_GROUP_KEY,
	UptimeAlertSource,
} from "@maple/backend/services/uptime/UptimeAlertSource"
import { SloAlertSource } from "@maple/backend/services/slos/SloAlertSource"
import { AuditTrailService } from "@maple/backend/services/audit-trail/AuditTrailService"
import { auditCountReason } from "@maple/backend/services/audit-trail/audit-detection-rule"
import { CostBudgetSource } from "@maple/backend/services/cost/CostBudgetSource"
import { costBudgetPeriodWindow } from "@maple/domain/cost-budget"
import { closeLastPeriod, evaluateCostBudget } from "@maple/backend/services/cost/cost-budget-rule"
import { AnomalyAlertSource, type AnomalyAlertObservation } from "./anomaly/AnomalyAlertSource"
import {
	SLO_BUDGET_GROUP_LABEL,
	evaluateSloBudget,
	evaluateSloBurn,
	sloBurnTierThresholds,
	sloRuleThresholds,
} from "@maple/backend/services/slos/slo-alert-rule"
import { SLO_BUDGET_GROUP_KEY, SLO_LIVENESS_WINDOW_MINUTES } from "@maple/domain/slo"
import {
	openForAlertIncident,
	type FlowComponentOutcome,
	openForFlowComponent,
	resolveForAlertIncident,
} from "@maple/backend/services/status-pages/auto-incidents"
import {
	decodeStoredAlertRuleMetadata,
	storedRuleCondition,
	isGroupedPlan,
	toStorageGroupKey,
	makeAlertValidationError as makeValidationError,
	perServiceRules,
	planEvaluateSource,
	alertSchedulerLaneOf,
	type AlertSchedulerLane,
	selectStoredAlertRules,
	type NormalizedRule,
	type StoredAlertRuleRow,
	managedRuleMessage,
} from "./AlertRuleModel"
import { mapSignalUnit, resolveSignalDisplay } from "./alert-signal-display"
import { StoredDeliveryPayloadSchema, type StoredDeliveryPayload } from "./delivery/stored-payload"
import { incidentAcknowledgedBy } from "./delivery/transports/chat"
import type { WithinLease } from "./delivery/Transport"
import { summarizeCause } from "@maple/backend/platform/describe-cause"
import { AlertMemberNotifier } from "./AlertMemberNotifier"

const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))

export { AlertRuntime, type AlertRuntimeApi } from "./AlertRuntime"
export type { AlertSchedulerLane } from "./AlertRuleModel"

/**
 * An anomaly rule's evaluation also carries the anomaly it observed, for linking and display; an
 * uptime rule's certificate group carries the label it is shown under.
 */
type EvaluatedRule = import("@maple/alerting-core").AlertEvaluation & {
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
const toldNobody = (incident: Pick<AlertIncidentRow, "lastDeliveredEventType" | "lastNotifiedAt">): boolean =>
	incident.lastDeliveredEventType == null && incident.lastNotifiedAt != null

/** A check that says the group is well: nothing breaching, and nothing held either. */
const isCleanHealthy = (evaluation: EvaluatedRule): boolean =>
	evaluation.status === "healthy" && Arr.every(evaluation.levels, (level) => level.status === "clear")

/**
 * A check that ends the quiet after a resolve by hand: the group is well, or there is nothing left
 * to measure (a rule that counts errors reads no data once they stop).
 */
const endsQuiet = (evaluation: EvaluatedRule): boolean =>
	isCleanHealthy(evaluation) || (evaluation.status === "skipped" && evaluation.skipReason === "no_data")

/**
 * The longest a resolve by hand keeps its group quiet. A group that never reads well again (it
 * left the rule's results, its check keeps failing) would otherwise be muted for good.
 */
export const QUIET_AFTER_RESOLVE_CEILING_MS = 24 * 60 * 60_000

/** The service and environment an anomaly is about; null when it names neither. */
const anomalyIncidentLabels = (anomaly: AnomalyAlertObservation): AlertIncidentLabels | null => {
	const labels: AlertIncidentLabels = {
		...(anomaly.serviceName === "" ? undefined : { service: anomaly.serviceName }),
		...(anomaly.deploymentEnv === "" ? undefined : { environment: anomaly.deploymentEnv }),
	}
	return labels.service === undefined && labels.environment === undefined ? null : labels
}

/** An open incident's labels: this tick's anomaly when it names one, else what the incident stored. */
const incidentLabels = (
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
class AlertRuleClaimLostError extends Schema.TaggedError<AlertRuleClaimLostError>()(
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
interface RuleClaim {
	readonly ruleId: AlertRuleId
	readonly claimedAt: number
	readonly ruleUpdatedAt: number
}

/** One delivery row an incident event will queue, built before the write that queues it. */
interface PreparedIncidentDelivery {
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
interface RuleStateBuffer {
	readonly rows: HashMap.HashMap<string, AlertRuleStateRow>
	readonly checks: Chunk.Chunk<AlertChecksRow>
}
type RuleStateWrites = Ref.Ref<RuleStateBuffer>

const emptyRuleStateBuffer: RuleStateBuffer = { rows: HashMap.empty(), checks: Chunk.empty() }

const FenceResultRow = Schema.Struct({ fenced: Schema.Number })

type AlertDestinationStorageError = AlertDestinationDecryptionError | AlertDestinationStoredConfigInvalidError

const STALE_PAGE_MESSAGE = "Not sent: the incident resolved before this page went out"
const STALE_STEP_RESOLVED_MESSAGE = "Not sent: the incident resolved before this escalation step went out"
const STALE_STEP_ACKNOWLEDGED_MESSAGE =
	"Not sent: the incident was acknowledged before this escalation step went out"

/** Who can still be paged in an org, and who is told when a chain reaches nobody. */
interface MemberDirectory {
	readonly memberIds: ReadonlySet<string>
	readonly adminIds: ReadonlyArray<UserId>
}

const decodeUserIdOption = Schema.decodeUnknownOption(UserId)

interface DeliveryAttemptFailure {
	readonly message: string
	readonly kind: string
	readonly retryable: boolean
}

/** What the liveness gate decided for an incident whose breach stopped appearing. */
type LivenessGateDecision =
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

/** The hold a resolve is ending, or null when the incident was never held. */
const afterHold = (
	incident: Pick<AlertIncidentRow, "holdReason">,
	heldForMs: number,
): ResolvedAfterHold | null =>
	incident.holdReason === null
		? null
		: { reason: decodeAlertIncidentHoldReasonSync(incident.holdReason), heldForMs }

const decodeAlertSeverityOption = Schema.decodeUnknownOption(AlertSeveritySchema)

/**
 * The tier fields a delivery dispatches with. The rule's tiers come from the
 * queued event when it carries them, so the key an event pages under cannot
 * change between queueing and a retry; older payloads fall back to the rule as
 * it is now. The peak is the higher of the event's and the incident's, so an
 * alert opened later still closes.
 */
const dispatchTierFields = (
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
const ruleForResolve = (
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

const describeHold = (reason: Exclude<LivenessReason, "ok" | "no_baseline">): string => {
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
/**
 * Consecutive *terminal* delivery failures after which a destination is
 * auto-disabled.
 *
 * A `retry: "never"` failure is already not retried within its own delivery —
 * but that only bounds one incident. Nothing used to bound the destination, so
 * a webhook whose provider answers 400 forever kept being handed every new
 * incident, failing, and losing the alert silently. Three in a row is enough to
 * separate "this one payload was refused" from "this destination is dead".
 */
const DESTINATION_DISABLE_AFTER_FAILURES = 3
/** Bound on the stored `disabled_reason`; it is a provider sentence, not a log. */
const DISABLED_REASON_MAX_LENGTH = 500
const ALERT_TEST_DELIVERY_CONCURRENCY = 5
// A Worker invocation has six outbound slots. The delivery drain runs beside these POSTs
// with three and Postgres needs one, so a stalled insert never makes a page wait for a slot.
const ALERT_CHECK_INGEST_CONCURRENCY = 2
// A healthy alert_checks POST is under a second; a stalled one is dropped, never retried,
// because a write the warehouse already accepted would be counted twice.
const ALERT_CHECK_INGEST_TIMEOUT = Duration.seconds(5)
// Caps the whole ingest so a warehouse-wide stall across many orgs still ends the tick early.
const ALERT_CHECK_INGEST_BUDGET = Duration.seconds(15)

/** A warehouse outage (5xx or unreachable), not a fault of the rule being evaluated. */
const warehouseOutageOf = (error: unknown): Option.Option<WarehouseUpstreamError> =>
	Schema.is(WarehouseUpstreamError)(error) &&
	(error.upstreamStatus === undefined || error.upstreamStatus >= 500)
		? Option.some(error)
		: Option.none()

// Storm fuse: cap issue-hub upserts per scheduler tick so a pathological
// group-by rule opening hundreds of incidents can't stall the per-minute tick.
const ISSUE_UPSERTS_PER_TICK = 50
// Investigation starts in flight at once after the rule loop. Each is a model call
// plus an agent start (1-3 s); 50 at 8 wide take about 10 s instead of 60.
const TRIAGE_START_CONCURRENCY = 8
// The same fuse for phones lives in `alert-push-budget.ts`, which bounds both
// the tick's total sends and any one rule's share of them. Deliberately not
// solved by forking the sends instead: on Workers a fiber that outlives the
// invocation is simply cancelled, which would trade a slow notification for a
// silently dropped one.
/**
 * Checks read for the Lock Screen sparkline. Rules evaluate about once a
 * minute, so this is the last ~half hour — enough to show the climb that opened
 * the incident, before the server downsamples it to twelve points.
 */
const LIVE_ACTIVITY_CHECK_HISTORY = 30
const DELIVERY_LEASE_TTL_MS = 30_000
/** How long before its claim ends a worker stops sending: clock skew between workers, and the abort. */
const DELIVERY_LEASE_STOP_MARGIN_MS = 5_000

const decodeAlertRuleIdSync = Schema.decodeUnknownSync(AlertRuleDocument.fields.id)
const decodeAlertIncidentIdSync = Schema.decodeUnknownSync(AlertIncidentDocument.fields.id)
const decodeAlertIncidentEventIdSync = Schema.decodeUnknownSync(AlertIncidentEventId)
const decodeAlertEscalationRunIdSync = Schema.decodeUnknownSync(AlertEscalationRunId)
const decodeAlertFlowRunIdSync = Schema.decodeUnknownSync(AlertFlowRunId)

/** An incident that leaves `open` stops being acknowledged; its history stays in `alert_incident_events`. */
const clearedAcknowledgement = {
	acknowledgedAt: null,
	acknowledgedByUserId: null,
	acknowledgedByName: null,
	acknowledgedVia: null,
} as const
const decodeIsoDateTimeStringSync = Schema.decodeUnknownSync(AlertDestinationDocument.fields.createdAt)
const decodeAlertSeveritySync = Schema.decodeUnknownSync(AlertSeveritySchema)
const decodeAlertSignalTypeSync = Schema.decodeUnknownSync(AlertSignalTypeSchema)
const decodeAlertComparatorSync = Schema.decodeUnknownSync(AlertComparatorSchema)
const decodeAlertIncidentStatusSync = Schema.decodeUnknownSync(AlertIncidentStatus)
const decodeAlertIncidentHoldReasonSync = Schema.decodeUnknownSync(AlertIncidentHoldReason)
const decodeAlertEventTypeSync = Schema.decodeUnknownSync(AlertEventTypeSchema)

const decodeOrgIdSync = Schema.decodeUnknownSync(OrgId)

const isServiceGroupBy = (groupBy: AlertGroupBy | null): boolean =>
	groupBy != null && groupBy.length === 1 && groupBy[0] === "service.name"

const resolveServiceLinkName = (
	rule: Pick<NormalizedRule, "serviceNames" | "groupBy">,
	groupKey: string | null,
): string | null => {
	if (rule.serviceNames.length === 1) return rule.serviceNames[0] ?? null
	if (groupKey != null && groupKey !== UNGROUPED_GROUP_KEY && isServiceGroupBy(rule.groupBy)) {
		return groupKey
	}
	return null
}
/**
 * Cap on how many evaluation windows a rule preview replays.
 *
 * One bucket is one evaluation window, so the cap is what decides whether the
 * preview covers the range the user picked. At 200 it did not: the create
 * form's default (5-minute window, last 24h) needs 288 and the 1-minute window
 * needs 1440, so the common case silently charted only the newest slice of a
 * full-width axis. 1500 covers every window/range pair the pickers can produce
 * up to 24h, plus the coarser windows over 7d and 30d, and still bounds the
 * response for the pathological combinations (1-minute windows over 30 days),
 * which clamp and say so via `truncatedToStart`.
 */
const MAX_PREVIEW_BUCKETS = 1500

/** Preserve each org's oldest-first order while preventing one org from monopolizing a tick. */
export const interleaveAlertRulesByOrg = <T extends { readonly orgId: string }>(
	rows: ReadonlyArray<T>,
): ReadonlyArray<T> => interleaveAlertRulesByTenant(rows, (row) => row.orgId)

// Least recently claimed first (never claimed sorts first), so the rules a tick
// deferred lead the next one instead of staying in the tail. The sort is stable.
const orderAlertRulesByLastClaim = <T extends { readonly id: string }>(
	rows: ReadonlyArray<T>,
	lastClaimedAt: ReadonlyMap<string, number>,
): ReadonlyArray<T> =>
	Arr.sort(
		rows,
		Order.mapInput(Order.Number, (row: T) => lastClaimedAt.get(row.id) ?? 0),
	)

// Deliveries claimed per batch. The drain takes batches until the queue is
// empty or DELIVERY_DRAIN_BUDGET_MS has passed; the rest wait for the next tick.
const DELIVERY_DRAIN_LIMIT = 50
const DELIVERY_DRAIN_BUDGET_MS = 20_000
// Destinations drained at once. Small: each in-flight delivery holds one of the
// invocation's outbound connections, which the Postgres pool also draws on.
const DELIVERY_DESTINATION_CONCURRENCY = 3

// Logs and drops a typed failure or a defect, so one rule, chunk or delivery
// cannot end the tick. Interruption still propagates.
const isolate =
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

const toIngestDateTime64 = warehouseDateTime64

type StoredDeliveryPayloadType = StoredDeliveryPayload

const parseDeliveryPayload = (
	value: unknown,
): Effect.Effect<StoredDeliveryPayloadType, AlertValidationError> =>
	Schema.decodeUnknownEffect(StoredDeliveryPayloadSchema)(value).pipe(
		Effect.mapError((cause) => makeValidationError("Stored delivery payload is invalid", [], cause)),
	)

/** The alert operations that span rules, destinations and evaluation; the rest live on the narrow services. */
export interface AlertFlowActInput {
	readonly orgId: OrgId
	readonly flowId: AlertFlowId
	readonly flowName: string
	readonly runId: AlertFlowRunId
	/** The node acting: each node acts at most once per run, however often its tick is retried. */
	readonly nodeId: string
	/** The runner's claim on the run: the act commits only while it still holds it. */
	readonly attempt: number
	readonly triggerRuleId: AlertRuleId
	readonly groupKey: string
	readonly severity: AlertSeverity
	readonly value: number | null
	/** One line for the notification: the diagnosis headline, or what the flow saw. */
	readonly detail: string | null
	readonly nowMs: number
}

export type AlertFlowAction =
	| { readonly kind: "notify"; readonly destinationIds: ReadonlyArray<AlertDestinationId> }
	| { readonly kind: "page"; readonly chainId: EscalationChainId }
	| {
			readonly kind: "status_page"
			readonly pageId: StatusPageId
			readonly componentId: StatusPageComponentId
			readonly status: "degraded" | "down"
	  }

export interface AlertsServiceApi {
	readonly updateRule: (
		orgId: OrgId,
		userId: UserId,
		permissions: Policy.Grants,
		ruleId: AlertRuleDocument["id"],
		request: AlertRuleUpsertRequest,
	) => Effect.Effect<
		AlertRuleDocument,
		| AlertForbiddenError
		| AlertValidationError
		| AlertPersistenceError
		| AlertRuleNotFoundError
		| AlertRuleDestinationNotFoundError
		| AlertRuleStoredConfigInvalidError
	>
	readonly testRule: (
		orgId: OrgId,
		userId: UserId,
		permissions: Policy.Grants,
		request: AlertRuleUpsertRequest,
		sendNotification?: boolean,
	) => Effect.Effect<
		AlertEvaluationResult,
		| AlertForbiddenError
		| AlertValidationError
		| AlertPersistenceError
		| AlertRuleDestinationNotFoundError
		| AlertDeliveryFailure
		| AlertDestinationStorageError
		| QueryEngineValidationError
		| QueryEngineTimeoutError
		| WarehouseQueryPathError
	>
	/**
	 * `permissions` gate raw-SQL previews only: preview itself needs just `alerts:read`,
	 * but replaying a raw_query rule executes user-authored ClickHouse, which takes
	 * `alerts:manage` and `query:sql` as `createRule`/`testRule` do.
	 */
	readonly previewRule: (
		orgId: OrgId,
		permissions: Policy.Grants,
		request: AlertRulePreviewRequest,
	) => Effect.Effect<
		AlertRulePreviewResponse,
		| AlertValidationError
		| AlertForbiddenError
		| QueryEngineValidationError
		| QueryEngineTimeoutError
		| WarehouseQueryPathError
	>
	/**
	 * Resolves an open incident by hand: the all-clear goes to everyone it notified, and its rule
	 * and group open nothing until one clean healthy check.
	 */
	readonly resolveIncident: (
		orgId: OrgId,
		incidentId: AlertIncidentId,
		actor: AlertIncidentActor,
	) => Effect.Effect<
		AlertIncidentDocument,
		AlertIncidentNotFoundError | AlertIncidentResolvedError | AlertPersistenceError
	>
	/**
	 * An alert flow's action: opens the run's incident if it has none (one per run), then queues
	 * the notification or starts the chain. Idempotent per run, so a retried tick acts once.
	 */
	readonly flowAct: (
		input: AlertFlowActInput,
		action: AlertFlowAction,
	) => Effect.Effect<
		/** `queued` counts deliveries, chains and status page writes; on a retry, a notify's first count, else null. */
		{
			readonly incidentId: AlertIncidentId
			readonly queued: number | null
			/** A status_page node's outcome; null for other actions. */
			readonly statusPage: FlowComponentOutcome | null
		},
		AlertPersistenceError
	>
	/** Resolves a flow's incident and its status page incidents; already resolved is fine. */
	readonly flowResolve: (
		orgId: OrgId,
		incidentId: AlertIncidentId,
		note: string,
	) => Effect.Effect<void, AlertPersistenceError>
	/** Resolves any open incident belonging to `runId` (looked up by `flowRunId`, never orphaned). */
	readonly flowResolveRun: (
		orgId: OrgId,
		runId: AlertFlowRunId,
		note: string,
	) => Effect.Effect<void, AlertPersistenceError>
	/** Whether a silence covers the rule's group now: a flow gate's `silence` condition. */
	readonly flowSilenced: (
		orgId: OrgId,
		ruleId: AlertRuleId,
		groupKey: string,
		atMs: number,
	) => Effect.Effect<{ readonly silenced: boolean; readonly maintenance: boolean }, AlertPersistenceError>
	readonly runSchedulerTick: (lane?: AlertSchedulerLane) => Effect.Effect<
		{
			readonly evaluatedCount: number
			readonly processedCount: number
			readonly evaluationFailureCount: number
			readonly warehouseUnavailableSkipCount: number
			readonly deferredCount: number
			readonly deliveryFailureCount: number
			readonly alertChecksDroppedCount: number
		},
		| AlertPersistenceError
		| AlertDeliveryFailure
		| AlertValidationError
		| AlertRuleNotFoundError
		| AlertDestinationNotFoundError
		| AlertRuleStoredConfigInvalidError
		// Note: warehouse tagged errors flow up from evaluateRule but are caught
		// inside the per-rule Effect.catch in the scheduler tick, so the tick
		// itself never surfaces them.
	>
}

/** How often an open certificate warning re-notifies: once a day. */
const STANDING_WARNING_RENOTIFY_MINUTES = 24 * 60

/** A certificate to renew or a spent error budget stays open for days: one reminder a day. */
const isStandingWarning = (rule: Pick<NormalizedRule, "signalType">, groupKey: string): boolean =>
	(rule.signalType === "uptime" && groupKey === UPTIME_CERTIFICATE_GROUP_KEY) ||
	(rule.signalType === "slo_burn_rate" && groupKey === SLO_BUDGET_GROUP_KEY)

/** Whether an SLO rule's stored thresholds or window differ from what its target gives. */
const sloRuleIsStale = (
	rule: Pick<NormalizedRule, "thresholds" | "windowMinutes">,
	targetPercent: number,
): boolean => {
	const expected = sloRuleThresholds(targetPercent)
	return (
		rule.windowMinutes !== expected.windowMinutes ||
		Arr.some(rule.thresholds, (tier) => Math.abs(tier.value - expected.valueOf(tier.severity)) > 1e-9)
	)
}

const reminderMinutesFor = (
	rule: Pick<NormalizedRule, "signalType" | "renotifyIntervalMinutes">,
	groupKey: string,
): number =>
	isStandingWarning(rule, groupKey) ? STANDING_WARNING_RENOTIFY_MINUTES : rule.renotifyIntervalMinutes

/**
 * How recent an earlier incident's notification must be for a reopen to be a flap. A spent budget
 * is reminded once a day, but a budget that came back and is spent again within that day is news:
 * the last thing anyone read was that it was back.
 */
const flapWindowMinutesFor = (
	rule: Pick<NormalizedRule, "signalType" | "renotifyIntervalMinutes">,
	groupKey: string,
): number =>
	rule.signalType === "slo_burn_rate" && groupKey === SLO_BUDGET_GROUP_KEY
		? rule.renotifyIntervalMinutes
		: reminderMinutesFor(rule, groupKey)

/** `rule` with the given severities' thresholds replaced; the rule itself when there are none. */
const withTierThresholds = (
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

/** Longest an uptime incident's status-page write may delay the alert tick. */
const STATUS_PAGE_SYNC_TIMEOUT = "3 seconds"

export class AlertsService extends Context.Service<AlertsService, AlertsServiceApi>()(
	"@maple/backend/services/AlertsService",
	{
		make: Effect.gen(function* () {
			const database = yield* Database
			const env = yield* Env
			const readModels = yield* AlertReadModelsService
			const queryEngine = yield* QueryEngineService
			const warehouse = yield* WarehouseQueryService
			const runtime = yield* AlertRuntime
			const uptimeAlerts = yield* UptimeAlertSource
			const sloAlerts = yield* SloAlertSource
			const auditTrail = yield* AuditTrailService
			const costBudgets = yield* CostBudgetSource
			const anomalyAlerts = yield* AnomalyAlertSource
			const httpClient = yield* HttpClient.HttpClient
			const email = yield* EmailService
			const orgChSettings = yield* OrgClickHouseSettingsService
			const chatAlertPoster = yield* ChatAlertPoster
			const memberNotifier = yield* AlertMemberNotifier
			const orgMembers = yield* OrgMembersService
			const chatConnectors = yield* ChatConnectorRegistry
			// Connectors a page can reach a person through; the rest are not paged at all.
			const directMessageConnectors = new Set(
				Arr.flatMap(chatConnectors, (connector) =>
					connector.outbound.directMessages === true ? [connector.id] : [],
				),
			)
			const mobilePush = yield* MobilePushService
			const keyring = yield* alertDestinationKeyringFromEnv(env)
			const destinationDelivery = makeAlertDestinationDelivery({
				keyring,
				appBaseUrl: env.MAPLE_APP_BASE_URL,
				runtime,
				httpClient,
				email,
				postChatAlert: chatAlertPoster.post,
				linear: yield* LinearIssueTracker,
				orgProduct: yield* OrgProductService,
			})
			const {
				hydrateDestination,
				composeLinkUrl,
				dispatchDelivery,
				buildPayload,
				sendImmediateNotification,
			} = destinationDelivery
			// Starts the investigation for issues created from freshly opened incidents.
			const starter = yield* InvestigationStarter
			const now = runtime.now
			const makeUuid = () => runtime.makeUuid()
			const workerId = makeUuid()
			const rulePersistence = makeAlertRulePersistence({ database, runtime })
			const {
				normalizeRule,
				normalizeRuleRow,
				requireRulePermissions,
				requireDestinationIds,
				requireRuleRow,
				upsertRuleRow,
			} = rulePersistence

			const dbExecute = makeDbExecute(database, "AlertsService", makePersistenceError)

			// Status pages showing an uptime rule's monitor follow its incidents. Runs after the
			// alert write commits, bounded so a slow page write cannot hold the notification behind
			// it; a failure or timeout is logged (the repair sweep catches up) and never blocks alerting.
			const syncStatusPages = <E>(
				signalType: string | null,
				context: { readonly orgId: OrgId; readonly alertIncidentId: string },
				write: (db: MapleDb) => Effect.Effect<unknown, E>,
			) =>
				signalType !== "uptime"
					? Effect.void
					: database
							.execute((db) => db.transaction(write(db)))
							.pipe(
								Effect.timeout(STATUS_PAGE_SYNC_TIMEOUT),
								Effect.asVoid,
								// A defect too: a status page sync must never abort the alert tick.
								Effect.catchCause((cause) =>
									Cause.hasInterruptsOnly(cause)
										? Effect.interrupt
										: Effect.logWarning("Status page auto incident sync failed").pipe(
												Effect.annotateLogs({
													orgId: context.orgId,
													"maple.alert.incident_id": context.alertIncidentId,
													"error.message": summarizeCause(cause),
												}),
											),
								),
							)

			/**
			 * Run `write` only while `claim` still owns the rule. The claim row is
			 * locked FOR UPDATE and re-read in the same transaction as the write, so a
			 * later tick's re-claim (an upsert on that row) waits for this commit, and
			 * a write after a re-claim rolls back with `AlertRuleClaimLostError`.
			 * Keep `write` short: it holds the claim row lock. `null` writes unfenced,
			 * for callers that hold no claim.
			 */
			const writeUnderClaim = <A, E, R>(
				claim: RuleClaim | null,
				write: (db: MapleDb) => Effect.Effect<A, E, R>,
			) =>
				dbExecute((db) =>
					claim === null
						? write(db)
						: db.transaction(
								Effect.gen(function* () {
									const current = yield* db.run(
										PG.from(AlertRuleClaims)
											.select("lastScheduledAt")
											.where(($) => [$.ruleId.eq(claim.ruleId)])
											.forUpdate(),
									)
									const currentClaimAt = current[0]?.lastScheduledAt ?? null
									if (currentClaimAt !== claim.claimedAt) {
										return yield* new AlertRuleClaimLostError({
											message: "Alert rule was re-claimed by a later scheduler tick",
											ruleId: claim.ruleId,
											claimedAt: claim.claimedAt,
											currentClaimAt,
										})
									}
									// The claim alone does not cover an edit: a tick holding a
									// snapshot from before it can claim the rule afresh. Locked so
									// an edit waits for this write rather than slipping past it.
									const rule = yield* db.run(
										PG.from(AlertRules)
											.select("updatedAt")
											.where(($) => [$.id.eq(claim.ruleId)])
											.forUpdate(),
									)
									if (rule[0]?.updatedAt !== claim.ruleUpdatedAt) {
										return yield* new AlertRuleClaimLostError({
											message: "Alert rule was edited after this tick loaded it",
											ruleId: claim.ruleId,
											claimedAt: claim.claimedAt,
											currentClaimAt,
										})
									}
									return yield* write(db)
								}),
							),
				)

			/**
			 * `writeUnderClaim` for the state upsert, in one statement instead of five round
			 * trips. FOR SHARE on the claim, then the rule (the edit path's lock order), makes
			 * a re-claim or an edit wait for this write, and a write after one finds no fence
			 * row and changes nothing. Non-finite `lastValue`s travel as null in the JSON.
			 */
			const upsertStatesUnderClaim = Effect.fnUntraced(function* (
				claim: RuleClaim,
				rows: ReadonlyArray<AlertRuleStateRow>,
			) {
				const payload = yield* encodeJson(
					Arr.map(rows, (row) => ({
						org_id: row.orgId,
						rule_id: row.ruleId,
						group_key: row.groupKey,
						consecutive_breaches: row.consecutiveBreaches,
						consecutive_healthy: row.consecutiveHealthy,
						history_json: row.historyJson,
						last_status: row.lastStatus,
						last_value: row.lastValue,
						last_sample_count: row.lastSampleCount,
						last_evaluated_at:
							row.lastEvaluatedAt === null ? null : msToSqlTimestamp(row.lastEvaluatedAt),
						last_error: row.lastError,
						last_error_kind: row.lastErrorKind,
						updated_at: msToSqlTimestamp(row.updatedAt),
					})),
				).pipe(Effect.mapError(makePersistenceError))
				const result = yield* dbExecute((db) =>
					db.query(
						Orm.sql`
						with claim as (
							select 1 from alert_rule_claims
							where rule_id = ${claim.ruleId}
								and last_scheduled_at = ${msToSqlTimestamp(claim.claimedAt)}::timestamptz
							for share
						), rule as (
							select 1 from alert_rules
							where id = ${claim.ruleId}
								and updated_at = ${msToSqlTimestamp(claim.ruleUpdatedAt)}::timestamptz
								and exists (select 1 from claim)
							for share
						), written as (
							insert into alert_rule_states (
								org_id, rule_id, group_key, consecutive_breaches, consecutive_healthy, history_json,
								last_status, last_value, last_sample_count, last_evaluated_at, last_error,
								last_error_kind, updated_at
							)
							select
								r.org_id, r.rule_id, r.group_key, r.consecutive_breaches, r.consecutive_healthy,
								nullif(r.history_json, 'null'::jsonb), r.last_status, r.last_value,
								r.last_sample_count, r.last_evaluated_at, r.last_error, r.last_error_kind, r.updated_at
							from jsonb_to_recordset(${payload}::jsonb) as r(
								org_id text, rule_id text, group_key text, consecutive_breaches int4,
								consecutive_healthy int4, history_json jsonb, last_status text, last_value float8,
								last_sample_count int4, last_evaluated_at timestamptz, last_error text,
								last_error_kind text, updated_at timestamptz
							)
							where exists (select 1 from rule)
							on conflict (org_id, rule_id, group_key) do update set
								consecutive_breaches = excluded.consecutive_breaches,
								consecutive_healthy = excluded.consecutive_healthy,
								history_json = excluded.history_json,
								last_status = excluded.last_status,
								last_value = excluded.last_value,
								last_sample_count = excluded.last_sample_count,
								last_evaluated_at = excluded.last_evaluated_at,
								last_error = excluded.last_error,
								last_error_kind = excluded.last_error_kind,
								updated_at = excluded.updated_at
							returning 1
						)
						select (select count(*) from rule)::int as fenced`,
						FenceResultRow,
					),
				)
				if ((result[0]?.fenced ?? 0) > 0) return
				// Lost. Only this path pays the read that says to whom.
				const current = yield* dbExecute((db) =>
					db.run(
						PG.from(AlertRuleClaims)
							.select("lastScheduledAt")
							.where(($) => [$.ruleId.eq(claim.ruleId)]),
					),
				)
				const currentClaimAt = current[0]?.lastScheduledAt ?? null
				return yield* new AlertRuleClaimLostError({
					message:
						currentClaimAt === claim.claimedAt
							? "Alert rule was edited after this tick loaded it"
							: "Alert rule was re-claimed by a later scheduler tick",
					ruleId: claim.ruleId,
					claimedAt: claim.claimedAt,
					currentClaimAt,
				})
			})

			/**
			 * Write a rule's buffered state rows in one claim-fenced statement.
			 * Per-group transactions ran back to back and took ~950 ms each at peak,
			 * so a 30-group rule kept the tick open ~30 s past its deadline.
			 */
			const flushRuleStates = Effect.fn("AlertsService.flushRuleStates")(function* (
				claim: RuleClaim,
				writes: RuleStateWrites,
				pendingChecks: Ref.Ref<Chunk.Chunk<AlertChecksRow>>,
			) {
				const buffer = yield* Ref.getAndSet(writes, emptyRuleStateBuffer)
				const rows = Arr.fromIterable(HashMap.values(buffer.rows))
				yield* Effect.annotateCurrentSpan("maple.alerting.state_rows", rows.length)
				if (Arr.isReadonlyArrayEmpty(rows)) return
				yield* upsertStatesUnderClaim(claim, rows).pipe(
					// One write now carries every deferred group, so a transient failure
					// would drop the whole rule's progress. The upsert is idempotent and
					// re-fenced, so retry once; a lost claim or an edit stays final.
					Effect.retry({
						times: 1,
						while: (error) => !Schema.is(AlertRuleClaimLostError)(error),
					}),
				)
				// Only now do the checks count: a failed flush must not report
				// evaluations whose state never reached Postgres.
				yield* Ref.update(pendingChecks, Chunk.appendAll(buffer.checks))
			})

			// Flushes after the groups even when one fails, so a later group's error
			// cannot discard the evaluations that already completed.
			const withRuleStateFlush =
				(
					claim: RuleClaim,
					writes: RuleStateWrites,
					pendingChecks: Ref.Ref<Chunk.Chunk<AlertChecksRow>>,
				) =>
				<A, E, R>(groups: Effect.Effect<A, E, R>) =>
					Effect.gen(function* () {
						const exit = yield* Effect.exit(groups)
						const flush = flushRuleStates(claim, writes, pendingChecks)
						yield* Exit.isSuccess(exit)
							? flush
							: flush.pipe(
									Effect.ignore({
										log: "Warn",
										message: "Failed to flush alert rule states after a failed group",
									}),
								)
						return yield* exit
					})

			/**
			 * Services a rule's telemetry-liveness probe should cover. An empty list
			 * means the rule is org-wide, and the probe falls back to the org pulse.
			 */
			const livenessServicesFor = (rule: NormalizedRule): ReadonlyArray<string> =>
				rule.serviceNames.length > 0
					? rule.serviceNames
					: rule.serviceName != null
						? [rule.serviceName]
						: []

			/**
			 * Would resolving this incident be believing an absence rather than an
			 * observation? Compares the window that looks recovered against the
			 * equivalent window before the incident opened.
			 */
			/**
			 * The services an incident's silence has to be checked against. A rule
			 * grouped by service names the service in the group key, so a quiet
			 * group is probed on its own rather than against the rule's whole scope
			 * — otherwise one loud sibling service would satisfy the probe for a
			 * group that went dark.
			 */
			const livenessServicesForIncident = (
				rule: NormalizedRule,
				groupKey: string | null,
			): ReadonlyArray<string> =>
				groupKey != null &&
				groupKey !== UNGROUPED_GROUP_KEY &&
				// Service-grouped rules and multi-service rules both key incidents by
				// service name; in either case the quiet service is probed alone, so
				// a loud sibling cannot vouch for it.
				(isServiceGroupBy(rule.groupBy) || rule.serviceNames.includes(groupKey))
					? [groupKey]
					: livenessServicesFor(rule)

			// An SLO rule's window is its longest burn window (a day): a service that died two hours ago
			// still looks alive over it. What went quiet is its short windows, so those are probed.
			const livenessWindowMinutes = (rule: NormalizedRule): number =>
				rule.signalType === "slo_burn_rate" ? SLO_LIVENESS_WINDOW_MINUTES : rule.windowMinutes

			const telemetryStillFlowing = Effect.fn("AlertsService.telemetryStillFlowing")(function* (
				orgId: OrgId,
				normalized: NormalizedRule,
				incidentOpenedAtMs: number,
				timestamp: number,
				serviceNames: ReadonlyArray<string> = livenessServicesFor(normalized),
			) {
				yield* Effect.annotateCurrentSpan("orgId", orgId)
				const windowMs = Math.max(livenessWindowMinutes(normalized), 1) * 60_000
				const dayMs = 24 * 60 * 60_000
				return yield* probeLiveness({
					warehouse,
					tenant: systemTenant(orgId, ALERTING_SYSTEM_USER_ID),
					serviceNames,
					environments: normalized.environments,
					windowStartMs: timestamp - windowMs,
					windowEndMs: timestamp,
					baselineStartMs: incidentOpenedAtMs - windowMs,
					baselineEndMs: incidentOpenedAtMs,
					// Yesterday, same clock time: the traffic this hour normally has.
					// The onset window above is only the fallback for a service that
					// did not exist a day ago.
					priorDayBaselineStartMs: timestamp - dayMs - windowMs,
					priorDayBaselineEndMs: timestamp - dayMs,
				})
			})

			/**
			 * The one decision both resolve paths make when a breach stops showing
			 * up: believe the absence and resolve, or hold the incident open because
			 * the telemetry it needs may have stopped too.
			 *
			 * A hold is a sub-state of `open` (`holdReason` + `heldSince` on the
			 * row), bounded by `holdCeilingMs` per reason: past the ceiling the
			 * absence is believed anyway, with a resolve reason that says so. The
			 * clock starts at the first held tick and survives reason changes, so a
			 * probe flipping between `volume_collapsed` and `no_data` cannot reset it.
			 *
			 * Never decides on a stale hold: an incident that re-breached since it
			 * was last held arrives here with the hold already cleared by the
			 * breach path, so `heldSince` always dates the current quiet spell.
			 */
			const decideLivenessGate = (
				incident: Pick<AlertIncidentRow, "holdReason" | "heldSince">,
				liveness: LivenessVerdict,
				windowMinutes: number,
				timestamp: number,
			): LivenessGateDecision => {
				if (liveness.dataFlowing) {
					return {
						kind: "resolve",
						reason:
							incident.holdReason === null
								? null
								: "Auto-resolved: telemetry resumed and the breach did not",
						heldForMs: incident.heldSince === null ? 0 : timestamp - incident.heldSince,
					}
				}
				const reason = liveness.reason
				if (reason === "ok" || reason === "no_baseline") {
					// `dataFlowing` false only pairs with a hold reason; the exhaustive
					// switch in `holdCeilingMs` keeps the type honest here.
					return { kind: "resolve", reason: null, heldForMs: 0 }
				}
				const heldSinceMs = incident.heldSince === null ? timestamp : incident.heldSince
				const ceiling = holdCeilingMs(reason, windowMinutes)
				if (ceiling !== null && timestamp - heldSinceMs >= ceiling) {
					return {
						kind: "resolve",
						reason: `Auto-resolved: no breach observed for ${Math.round(
							(timestamp - heldSinceMs) / 60_000,
						)} minutes while telemetry was ${describeHold(reason)}`,
						heldForMs: timestamp - heldSinceMs,
					}
				}
				return { kind: "hold", reason, heldSinceMs, ceilingMs: ceiling }
			}

			/**
			 * A routed group's episode with no data this tick: the same liveness gate as an incident,
			 * with no hold clock (an episode has none), so it ends once its telemetry is seen flowing
			 * and stays open for as long as that telemetry is gone too.
			 */
			const signalEpisodeQuietEnded = Effect.fn("AlertsService.signalEpisodeQuietEnded")(function* (
				orgId: OrgId,
				normalized: NormalizedRule,
				groupKey: string,
				signalSince: number,
				timestamp: number,
			) {
				const liveness = yield* telemetryStillFlowing(
					orgId,
					normalized,
					signalSince,
					timestamp,
					livenessServicesForIncident(normalized, groupKey),
				)
				const gate = decideLivenessGate(
					{ holdReason: null, heldSince: null },
					liveness,
					livenessWindowMinutes(normalized),
					timestamp,
				)
				yield* Effect.annotateCurrentSpan("maple.alert_flow.quiet_episode", gate.kind)
				return gate.kind === "resolve"
			})

			/**
			 * Persist a hold on an open incident. Idempotent: an incident already held
			 * for the same reason writes nothing, so a long hold stays quiet on the
			 * Electric shape; a reason change updates the reason but keeps the clock.
			 */
			const recordHold = Effect.fn("AlertsService.recordHold")(function* (
				incident: AlertIncidentRow,
				decision: Extract<LivenessGateDecision, { kind: "hold" }>,
				liveness: LivenessVerdict,
				timestamp: number,
				claim: RuleClaim | null,
			) {
				yield* Effect.annotateCurrentSpan({
					"maple.alert.incident_id": incident.id,
					"maple.alert.hold_reason": decision.reason,
				})
				if (incident.holdReason === null) {
					yield* Effect.logInfo(
						"Incident held: breach absent but telemetry not provably flowing",
					).pipe(
						Effect.annotateLogs({
							orgId: incident.orgId,
							ruleId: incident.ruleId,
							incidentId: incident.id,
							groupKey: incident.groupKey,
							holdReason: decision.reason,
							holdCeilingMinutes:
								decision.ceilingMs === null ? null : decision.ceilingMs / 60_000,
							observedCount: liveness.observedCount,
							baselineCount: liveness.baselineCount,
						}),
					)
					yield* Metric.update(AlertingMetrics.incidentsHeldTotal, 1)
				}
				if (incident.holdReason === decision.reason) return
				yield* writeUnderClaim(claim, (db) =>
					db.run(
						PG.update(AlertIncidents)
							.set({
								holdReason: decision.reason,
								heldSince: incident.heldSince ?? decision.heldSinceMs,
								updatedAt: timestamp,
							})
							.where(($) => [$.id.eq(incident.id), $.status.eq("open")]),
					),
				)
			})

			/**
			 * Evaluate the alert rule and return one outcome per group.
			 *
			 * This is the single boundary between the query engine's group-key
			 * vocabulary and storage's. The engine emits a generic `"all"` for an
			 * ungrouped result; every returned `groupKey` here is already in storage
			 * vocabulary — `UNGROUPED_GROUP_KEY` for an ungrouped plan, a real group
			 * name otherwise — so no caller re-derives it. For grouped rules every
			 * distinct value (or composite value, when multiple dimensions are
			 * picked) becomes its own entry, processed and dedup'd independently
			 * downstream.
			 */
			const evaluateRule = Effect.fn("AlertsService.evaluateRule")(function* (
				orgId: OrgId,
				rule: NormalizedRule,
				windowEndMs?: number,
			): Effect.fn.Return<
				ReadonlyArray<{ evaluation: EvaluatedRule; groupKey: string }>,
				| AlertValidationError
				| AlertPersistenceError
				| QueryEngineValidationError
				| QueryEngineTimeoutError
				| WarehouseQueryPathError
			> {
				yield* Effect.annotateCurrentSpan({ orgId, "maple.alert.rule_id": rule.id })
				// An uptime rule observes its monitor, never the warehouse: 1 while down, 0 otherwise,
				// and its certificate as a group of its own (0.5 inside the expiry window). A probe with
				// no recent check has no data, so it skips and shows as a blind spot instead of reading
				// healthy. A monitor that is gone observes nothing.
				if (rule.signalType === "uptime") {
					const observedAt = yield* now
					const observations = yield* uptimeAlerts
						.observe(orgId, rule.id, observedAt)
						.pipe(Effect.mapError(makePersistenceError))
					return Arr.map(observations, (observed) => {
						const reason = observed.detail ?? "The check is passing"
						const evaluation = applyEvaluationLogic(
							rule,
							observed.stale
								? EMPTY_OBSERVATION
								: { value: observed.value, sampleCount: 1, hasData: true },
							reason,
						)
						return {
							evaluation: {
								...(observed.stale ? { ...evaluation, reason } : evaluation),
								...(observed.groupLabel === undefined
									? undefined
									: { groupLabel: observed.groupLabel }),
							},
							groupKey: observed.groupKey,
						}
					})
				}
				// An anomaly rule observes the detector's open incidents: one group per anomaly
				// incident, valued by severity (0 once it ended), never the warehouse.
				if (rule.signalType === "anomaly") {
					const observations = yield* anomalyAlerts.observe(orgId, rule.id)
					// A healthy heartbeat on the rule's ungrouped key, so an idle rule still records that it
					// ran. Value 0 sits below every tier (1 and 2), so it can never open an incident.
					const heartbeat = {
						evaluation: applyEvaluationLogic(
							rule,
							{ value: 0, sampleCount: 1, hasData: true },
							"No open anomaly",
						),
						groupKey: UNGROUPED_GROUP_KEY,
					}
					return Arr.append(
						Arr.map(observations, (observed) => ({
							evaluation: {
								...applyEvaluationLogic(
									rule,
									{ value: observed.value, sampleCount: 1, hasData: true },
									observed.detail,
								),
								anomaly: observed,
							},
							groupKey: observed.groupKey,
						})),
						heartbeat,
					)
				}
				// Snapped, not raw `now`: excludes the still-filling current minute and
				// lets rules over the same signal share bucket reads within a tick. See
				// `snapAlertWindowEndMs`. A scheduler tick passes its own.
				const endMs =
					windowEndMs === undefined
						? yield* now.pipe(Effect.map(snapAlertWindowEndMs))
						: windowEndMs
				// An SLO's rule judges each tier on its own pair of burn windows. An SLO that is
				// gone observes nothing.
				if (rule.signalType === "slo_burn_rate") {
					const observation = yield* sloAlerts
						.observe(orgId, rule.id, endMs)
						.pipe(
							Effect.catchTag("@maple/http/errors/SloPersistenceError", (error) =>
								Effect.fail(makePersistenceError(error)),
							),
						)
					// A rule saved before the tiers changed still stores the old factors, which incidents show.
					if (Option.isSome(observation) && sloRuleIsStale(rule, observation.value.targetPercent)) {
						yield* sloAlerts.resyncRule(orgId, rule.id, observation.value.targetPercent).pipe(
							isolate("An SLO rule's stored thresholds could not be resynced", {
								ruleId: rule.id,
							}),
						)
					}
					return Option.match(observation, {
						onNone: () => [],
						// Its burn, and its budget as a group of its own: a spent budget outlasts any burn.
						onSome: (
							observed,
						): ReadonlyArray<{ evaluation: EvaluatedRule; groupKey: string }> => [
							{
								evaluation: {
									...evaluateSloBurn(observed),
									tierThresholds: sloBurnTierThresholds(observed),
								},
								groupKey: UNGROUPED_GROUP_KEY,
							},
							{
								evaluation: {
									...evaluateSloBudget(observed),
									groupLabel: SLO_BUDGET_GROUP_LABEL,
									// The budget group observes the share of the budget used: all of it is the line.
									tierThresholds: { warning: 1, critical: 1 },
								},
								groupKey: SLO_BUDGET_GROUP_KEY,
							},
						],
					})
				}
				// A cost budget measures its period to date, each tier on spend so far or on the
				// forecast. No cost yet reads as zero spent: healthy, not missing data.
				if (rule.signalType === "cost_budget") {
					const budget = rule.costBudget
					if (budget === null) return []
					const [standing] = yield* costBudgets
						.progress(systemTenant(orgId, ALERTING_SYSTEM_USER_ID), [budget], endMs)
						.pipe(
							Effect.catchTag("@maple/http/errors/CloudCostPersistenceError", (error) =>
								Effect.fail(makePersistenceError(error)),
							),
						)
					return standing === undefined
						? []
						: [
								{
									evaluation: evaluateCostBudget(budget, rule.thresholds, standing[1]),
									groupKey: UNGROUPED_GROUP_KEY,
								},
							]
				}
				const startMs = endMs - rule.windowMinutes * 60_000
				// An audit detection counts the events that arrived in its window. The count is a
				// fact even at zero, so an empty window reads healthy and not as missing data.
				if (rule.signalType === "audit") {
					// Not before the detection's floor: a new one, or one that now counts more than it
					// did, must not fire on what was already there.
					const count = yield* auditTrail
						.count(orgId, rule.auditFilters, {
							startMs: Math.max(startMs, rule.auditCountFrom ?? 0),
							endMs,
						})
						.pipe(Effect.mapError(makePersistenceError))
					return [
						{
							evaluation: applyEvaluationLogic(
								rule,
								{ value: count, sampleCount: count, hasData: true },
								auditCountReason(count, rule.windowMinutes),
							),
							groupKey: UNGROUPED_GROUP_KEY,
						},
					]
				}
				const plan = rule.compiledPlan
				const source = yield* planEvaluateSource(plan, rule)
				const observations: ReadonlyArray<GroupedAlertObservation> = yield* queryEngine.evaluate(
					systemTenant(orgId, ALERTING_SYSTEM_USER_ID),
					{
						startTime: formatWarehouseDateTime(startMs),
						endTime: formatWarehouseDateTime(endMs),
						source,
						reducer: plan.reducer,
						sampleCountStrategy: plan.sampleCountStrategy,
					},
				)

				return Arr.map(observations, (obs) => ({
					evaluation: applyEvaluationLogic(rule, obs),
					groupKey: toStorageGroupKey(plan, obs.groupKey),
				}))
			})

			/** What an empty result observes: the engine's no-data fallback. */
			const EMPTY_OBSERVATION = { value: null, sampleCount: 0, hasData: false } as const

			const applyEvaluationLogic = (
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

			const buildDeliveryKey = (
				incidentId: string,
				destinationId: string,
				eventType: AlertEventTypeValue,
				scheduledAt: number,
			) => makeAlertDeliveryKey(incidentId, destinationId, eventType, scheduledAt)

			const insertDeliveryEventRecord = (
				orm: MapleDb,
				orgId: OrgId,
				incidentId: AlertIncidentId | null,
				ruleId: AlertRuleId,
				destinationId: AlertDestinationId,
				eventType: AlertEventTypeValue,
				payload: Record<string, unknown>,
				scheduledAt: number,
				deliveryKey: string,
				attemptNumber: number,
				silenceId: AlertSilenceId | null = null,
			) =>
				orm.run(
					PG.insertInto(AlertDeliveryEvents)
						.values(
							queuedDeliveryEventRow({
								id: makeUuid(),
								orgId,
								incidentId,
								ruleId,
								destinationId,
								eventType,
								payload,
								scheduledAt,
								deliveryKey,
								attemptNumber,
								status: silenceId === null ? "queued" : "silenced",
								silenceId,
							}),
						)
						.onConflictDoNothing(),
				)

			const resolveNotificationLinkUrl = (
				rule: Pick<NormalizedRule, "serviceNames" | "groupBy">,
				groupKey: string | null,
				incidentId: string | null,
			) => composeLinkUrl(resolveServiceLinkName(rule, groupKey), incidentId)

			const toDeliveryAttemptFailure = (
				error:
					| AlertValidationError
					| AlertDeliveryFailure
					| AlertPersistenceError
					| AlertDestinationStorageError
					| AlertRuleStoredConfigInvalidError,
			): DeliveryAttemptFailure => ({
				message: error.message,
				kind: error.error.code,
				// Credentials Maple cannot read are usually a deploy or key rotation in flight, so they
				// take the bounded retries rather than dropping the page on its first attempt.
				retryable:
					error.error.retryable ||
					error._tag === "@maple/http/errors/AlertDestinationDecryptionError" ||
					error._tag === "@maple/http/errors/AlertDestinationStoredConfigInvalidError",
			})

			/**
			 * The phone push for an incident event. Per person, not per rule, so it
			 * runs regardless of destinations. Best-effort by contract: it never
			 * fails the tick.
			 */
			const pushIncidentNotification = Effect.fn("AlertsService.pushIncidentNotification")(function* (
				orgId: OrgId,
				rule: NormalizedRule,
				incident: AlertIncidentRow,
				evaluation: EvaluatedRule,
				eventType: AlertEventTypeValue,
				scheduledAt: number,
				// Null on the ad-hoc paths (a rule edit resolving its own
				// incidents): those are one user action, not a storm.
				pushBudget: IncidentPushBudget | null,
				// Set on a resolve that ends a hold: the phone copy says the
				// breach stopped while telemetry was reduced, not "back to X".
				resolvedAfterHold: ResolvedAfterHold | null,
			) {
				// An anomaly tier with no destination and no escalation chain shows in the app only, so it
				// never buzzes a phone. Every push path (trigger, escalate, reminder, resolve, owed page) comes through here.
				const incidentSeverity = decodeAlertSeveritySync(incident.severity)
				if (rule.signalType === "anomaly" && !tierRoutedUpTo(rule.thresholds, incidentSeverity)) {
					return
				}
				const linkUrl = resolveNotificationLinkUrl(rule, incident.groupKey, incident.id)
				const pushAllowed =
					pushBudget === null ||
					(yield* pushBudget.claim({
						orgId,
						ruleId: rule.id,
						ruleName: rule.name,
						severity: rule.severity,
						// A digest can cover several incidents of the rule, so it links the rule's page, not one incident.
						linkUrl: resolveNotificationLinkUrl(rule, incident.groupKey, null),
						kind: eventType === "resolve" ? "resolve" : "firing",
					}))
				if (pushAllowed) {
					yield* mobilePush
						.notifyIncident({
							orgId,
							eventType,
							incidentId: incident.id,
							ruleId: rule.id,
							ruleName: rule.name,
							severity: rule.severity,
							signalType: rule.signalType,
							signalDisplay: resolveSignalDisplay({
								signalType: rule.signalType,
								queryBuilderDraft: rule.queryBuilderDraft,
								rawQueryReducer: rule.rawQueryReducer,
							}),
							comparator: rule.comparator,
							threshold: rule.threshold,
							thresholdUpper: rule.thresholdUpper,
							value: evaluation.value,
							detail: signalCarriesDetail(rule.signalType) ? evaluation.reason : null,
							groupKey: incident.groupKey,
							groupLabel:
								incident.groupLabel ??
								evaluation.anomaly?.groupLabel ??
								evaluation.groupLabel ??
								null,
							serviceNames: rule.serviceNames,
							windowMinutes: rule.windowMinutes,
							dedupeKey: incident.dedupeKey,
							// Always, not just on resolve: how long an incident has been
							// open is what the renotify escalation ladder is a function
							// of, and it is the subtitle of every repeat banner.
							openForMs: Math.max(0, scheduledAt - incident.firstTriggeredAt),
							// Read from the incident BEFORE the tick advanced
							// `lastNotifiedAt` — this is the previous notification, which
							// is the other end of the interval the ladder measures.
							previousNotifiedOpenForMs:
								incident.lastNotifiedAt === null
									? null
									: Math.max(0, incident.lastNotifiedAt - incident.firstTriggeredAt),
							resolvedAfterHold,
							resolutionNote: evaluation.resolutionNote ?? null,
							linkUrl,
							// Unevaluated: the Lock Screen sparkline is the only
							// consumer, so this warehouse read happens for a critical
							// incident on a phone that can show one, and nowhere else.
							recentValues: readModels
								.listRuleChecks(orgId, rule.id, {
									...(incident.groupKey === null
										? undefined
										: { groupKey: incident.groupKey }),
									limit: LIVE_ACTIVITY_CHECK_HISTORY,
								})
								.pipe(
									Effect.map((page) =>
										Arr.flatMap(page.checks, (check) =>
											check.observedValue === null ? [] : [check.observedValue],
										),
									),
									// A missing chart is a smaller loss than a missing
									// notification: never let this fail the push.
									Effect.orElseSucceed(() => [] as ReadonlyArray<number>),
								),
						})
						.pipe(
							Effect.timeout("20 seconds"),
							Effect.catchCause((cause) =>
								Cause.hasInterruptsOnly(cause) ? Effect.interrupt : Effect.void,
							),
						)
				} else {
					yield* Effect.logInfo(
						"Mobile push: over this rule's per-tick share, folding the incident into the digest",
					).pipe(Effect.annotateLogs({ orgId, ruleId: rule.id, incidentId: incident.id }))
				}
			})

			/**
			 * The delivery rows an incident event queues, one per enabled destination.
			 * Does the slow reads (destinations, chart series) so the write that
			 * queues them can stay short; `insertIncidentDeliveries` writes them.
			 */
			/**
			 * An incident event's delivery rows and the payload they carry. `withPayload` builds the
			 * payload even for a rule with no destinations, for an escalation chain to resend.
			 */
			const prepareIncidentNotification = Effect.fn("AlertsService.prepareIncidentNotification")(
				function* (
					orgId: OrgId,
					rule: NormalizedRule,
					incident: AlertIncidentRow,
					evaluation: EvaluatedRule,
					eventType: AlertEventTypeValue,
					scheduledAt: number,
					silenceId: AlertSilenceId | null,
					withPayload: boolean,
				) {
					// A resolve also reaches every destination this incident already
					// notified, so a rule edit that drops one cannot orphan its alert.
					const priorDeliveries =
						eventType === "resolve"
							? yield* dbExecute((db) =>
									db.run(
										PG.from(AlertDeliveryEvents)
											.select("destinationId", "status", "eventType")
											.where(($) => [$.orgId.eq(orgId), $.incidentId.eq(incident.id)]),
									),
								)
							: []
					const destinationIds = Arr.dedupe([
						...rule.destinationIds,
						...Arr.map(priorDeliveries, (row) => row.destinationId),
					])
					if (destinationIds.length === 0 && !withPayload) return { deliveries: [], payload: null }
					// Under a silence, a resolve still reaches whoever was paged, or is still being paged
					// (a queued or retrying trigger), before it began.
					const pagedDestinationIds = new Set(
						Arr.map(
							Arr.filter(
								priorDeliveries,
								(row) => row.status !== "silenced" && row.eventType !== "resolve",
							),
							(row) => row.destinationId,
						),
					)
					const silenceFor = (destinationId: AlertDestinationId): AlertSilenceId | null =>
						silenceId !== null && !pagedDestinationIds.has(destinationId) ? silenceId : null
					const anySent = Arr.some(
						destinationIds,
						(destinationId) => silenceFor(destinationId) === null,
					)

					const rows =
						destinationIds.length === 0
							? []
							: yield* dbExecute((db) =>
									db.run(
										PG.from(AlertDestinations)
											.select("id", "enabled")
											.where(($) => [$.orgId.eq(orgId), $.id.in_(...destinationIds)]),
									),
								)

					const destinations = new Map(Arr.map(rows, (row) => [row.id, row]))

					// Once per notification, not once per destination: N destinations
					// on one rule must not mean N reads of the same series. Never
					// fails — `loadChartSeries` answers `null` for every problem it
					// can have, so a slow or broken warehouse costs the sparkline and
					// nothing else.
					const window = chartWindow({
						incidentStartedAtMs: incident.firstTriggeredAt,
						nowMs: scheduledAt,
						windowMinutes: rule.windowMinutes,
					})
					// An uptime or anomaly rule's series is a severity step that says less than its detail, so it gets no
					// chart. Nor does a notification nobody is sent, unless a chain resends its payload later.
					const series =
						rule.signalType === "uptime" ||
						rule.signalType === "anomaly" ||
						// A standing warning's chart would draw another group's series against its threshold.
						isStandingWarning(rule, incident.groupKey ?? UNGROUPED_GROUP_KEY) ||
						(!anySent && !withPayload)
							? null
							: yield* loadChartSeries(
									warehouse,
									systemTenant(orgId, ALERTING_SYSTEM_USER_ID),
									{
										orgId,
										ruleId: rule.id,
										groupKey: incident.groupKey,
										comparator: rule.comparator,
										threshold: rule.threshold,
										...window,
									},
								)

					// The image URL rides with the series it describes: both pin the
					// same window, so a retry an hour later renders the same picture
					// this notification was written about.
					const display = resolveSignalDisplay(rule)
					const displayGroup = incident.groupKey === "__total__" ? null : incident.groupKey
					const chartUrl =
						series === null
							? null
							: chartImageUrl({
									appBaseUrl: env.MAPLE_APP_BASE_URL,
									hmacKey: Option.match(env.MAPLE_SHARE_TOKEN_HMAC_KEY, {
										onNone: () => null,
										onSome: (key) => Redacted.value(key),
									}),
									orgId,
									ruleId: rule.id,
									groupKey: incident.groupKey,
									...window,
									title: displayGroup
										? `${display.label} · ${displayGroup}`
										: display.label,
									unit: mapSignalUnit(display.unit),
									threshold: series.threshold,
									breachSide: series.breachSide,
								})

					const payload = yield* buildPayload(
						{
							eventType,
							incidentId: incident.id,
							incidentStatus: decodeAlertIncidentStatusSync(incident.status),
							dedupeKey: incident.dedupeKey,
							ruleId: rule.id,
							ruleName: rule.name,
							groupKey: incident.groupKey,
							groupLabel:
								incident.groupLabel ??
								evaluation.anomaly?.groupLabel ??
								evaluation.groupLabel ??
								null,
							signalType: rule.signalType,
							severity: rule.severity,
							// Snapshotted with the event: a retry or a late delivery
							// must page the key this event was raised under.
							ruleSeverities: Arr.map(rule.thresholds, (tier) => tier.severity),
							...(incident.peakSeverity === null
								? undefined
								: { incidentPeakSeverity: decodeAlertSeveritySync(incident.peakSeverity) }),
							comparator: rule.comparator,
							threshold: rule.threshold,
							thresholdUpper: rule.thresholdUpper,
							windowMinutes: rule.windowMinutes,
							value: evaluation.value,
							sampleCount: evaluation.sampleCount,
							// The evaluator puts the check's error in the reason of an uptime rule.
							detail:
								evaluation.resolutionNote ??
								(signalCarriesDetail(rule.signalType) ? evaluation.reason : null),
							sparkline: series?.sparkline ?? null,
							chartUrl,
							template: rule.notificationTemplate,
							linkUrl: resolveNotificationLinkUrl(rule, incident.groupKey, incident.id),
							sentAtMs: scheduledAt,
						},
						orgId,
					).pipe(Effect.mapError((error) => makeValidationError(error.message, [], error)))

					const deliveries = Arr.flatMap(
						destinationIds,
						(destinationId): ReadonlyArray<PreparedIncidentDelivery> => {
							const destination = destinations.get(destinationId)
							if (!destination || !destination.enabled) return []
							return [
								{
									orgId,
									incidentId: incident.id,
									ruleId: rule.id,
									destinationId,
									eventType,
									payload,
									scheduledAt,
									silenceId: silenceFor(destinationId),
								},
							]
						},
					)
					return { deliveries, payload }
				},
			)

			const prepareIncidentDeliveries = (
				orgId: OrgId,
				rule: NormalizedRule,
				incident: AlertIncidentRow,
				evaluation: EvaluatedRule,
				eventType: AlertEventTypeValue,
				scheduledAt: number,
				silenceId: AlertSilenceId | null,
			) =>
				prepareIncidentNotification(
					orgId,
					rule,
					incident,
					evaluation,
					eventType,
					scheduledAt,
					silenceId,
					false,
				).pipe(Effect.map((notification) => notification.deliveries))

			/**
			 * `tier`'s chain for an incident at `severity`, with the trigger payload its steps resend. The
			 * run is labelled with the tier that names the chain, which a de-escalation stops by.
			 * Null when there is no chain or it is gone. Read before the claim write.
			 */
			const prepareEscalationStart = Effect.fn("AlertsService.prepareEscalationStart")(function* (
				tier: EscalationChainTier | null,
				orgId: OrgId,
				rule: NormalizedRule,
				severity: AlertSeverity,
				incident: AlertIncidentRow,
				evaluation: EvaluatedRule,
				scheduledAt: number,
				prepared: {
					readonly deliveries: ReadonlyArray<PreparedIncidentDelivery>
					readonly payload: Record<string, unknown> | null
				} | null,
			) {
				if (tier === null) return null
				const chain = yield* dbExecute((db) => loadEscalationChain(db, orgId, tier.chainId))
				if (chain === null) return null
				const payload =
					prepared?.payload ??
					(yield* prepareIncidentNotification(
						orgId,
						ruleAtSeverity(rule, severity),
						incident,
						evaluation,
						"trigger",
						scheduledAt,
						null,
						true,
					)).payload
				if (payload === null) return null
				yield* Effect.annotateCurrentSpan({ "maple.escalation.chain_id": chain.id })
				return { chain, payload, severity: tier.severity }
			})

			/** The silence in force over this rule's group at `atMs`, if any. */
			const findActiveSilence = Effect.fn("AlertsService.findActiveSilence")(function* (
				orgId: OrgId,
				rule: NormalizedRule,
				groupKey: string | null,
				labels: AlertIncidentLabels | null,
				atMs: number,
			) {
				const rows = yield* dbExecute((db) => selectActiveSilences(db, orgId, atMs))
				const match = firstMatchingSilence(rows, {
					ruleId: rule.id,
					tags: rule.tags,
					serviceNames: rule.serviceNames,
					environments: rule.environments,
					groupBy: alertSilenceGroupBy(rule),
					groupKey,
					labels,
				})
				yield* Effect.annotateCurrentSpan({
					"maple.alert.rule_id": rule.id,
					"maple.alert_silence.active_count": rows.length,
					...(match === null ? undefined : { "maple.alert_silence.id": match.id }),
				})
				return match
			})

			const insertIncidentDeliveries = (
				db: MapleDb,
				deliveries: ReadonlyArray<PreparedIncidentDelivery>,
			) =>
				Effect.forEach(
					deliveries,
					(delivery) =>
						insertDeliveryEventRecord(
							db,
							delivery.orgId,
							delivery.incidentId,
							delivery.ruleId,
							delivery.destinationId,
							delivery.eventType,
							delivery.payload,
							delivery.scheduledAt,
							delivery.keySuffix === undefined
								? buildDeliveryKey(
										delivery.incidentId,
										delivery.destinationId,
										delivery.eventType,
										delivery.scheduledAt,
									)
								: `${buildDeliveryKey(
										delivery.incidentId,
										delivery.destinationId,
										delivery.eventType,
										delivery.scheduledAt,
									)}:${delivery.keySuffix}`,
							1,
							delivery.silenceId,
						),
					{ discard: true },
				)

			/** Queue an incident event's deliveries, then push it to phones. */
			const queueIncidentNotifications = Effect.fn("AlertsService.queueIncidentNotifications")(
				function* (
					orgId: OrgId,
					rule: NormalizedRule,
					incident: AlertIncidentRow,
					evaluation: EvaluatedRule,
					eventType: AlertEventTypeValue,
					scheduledAt: number,
					pushBudget: IncidentPushBudget | null,
					// The silence in force, looked up by the caller before it moved the incident. The
					// caller records it on the incident; this only writes the held-back rows.
					silence: MatchedSilence | null,
					resolvedAfterHold: ResolvedAfterHold | null = null,
					/** Rows already prepared for this event, so its chart is not read twice. */
					prepared?: ReadonlyArray<PreparedIncidentDelivery>,
					/** Only these destinations: the all-clear of an incident that paged just some. */
					onlyTo?: ReadonlySet<AlertDestinationId>,
				) {
					// A resolve of an incident whose page a silence still owes tells nobody new.
					const silenceId =
						silence?.id ??
						(eventType === "resolve" && incident.silencedAt !== null ? incident.silenceId : null)
					const preparedRows =
						prepared ??
						(yield* prepareIncidentDeliveries(
							orgId,
							rule,
							incident,
							evaluation,
							eventType,
							scheduledAt,
							silenceId,
						))
					const deliveries =
						onlyTo === undefined
							? preparedRows
							: Arr.filter(preparedRows, (delivery) => onlyTo.has(delivery.destinationId))
					if (deliveries.length > 0)
						yield* dbExecute((db) => insertIncidentDeliveries(db, deliveries))
					if (silenceId !== null) {
						// The phone hears the all-clear of a page it already got. Only an incident that
						// opened under a silence (its owed mark set when it opened) never pushed one.
						const isPushHeld =
							eventType !== "resolve" ||
							(incident.silencedAt !== null &&
								incident.silencedAt === incident.firstTriggeredAt)
						if (isPushHeld || Arr.some(deliveries, (delivery) => delivery.silenceId !== null)) {
							yield* Metric.update(AlertingMetrics.notificationsSilencedTotal, 1)
							yield* Effect.logInfo("Alert notification held back by a silence").pipe(
								Effect.annotateLogs({
									ruleId: rule.id,
									incidentId: incident.id,
									silenceId,
									eventType,
								}),
							)
						}
						if (isPushHeld) return
					}
					yield* pushIncidentNotification(
						orgId,
						rule,
						incident,
						evaluation,
						eventType,
						scheduledAt,
						pushBudget,
						resolvedAfterHold,
					)
				},
			)

			// Exponential backoff up to 15 min, plus 0–999 ms jitter sourced from
			// Effect's `Random` service so tests can fix the seed deterministically.
			const computeRetryDelayMs = Effect.fn("AlertsService.computeRetryDelayMs")(function* (
				attemptNumber: number,
			) {
				const jitter = yield* Random.nextIntBetween(0, 1_000)
				return alertDeliveryRetryDelayMs(attemptNumber, jitter)
			})

			const updateRule = Effect.fn("AlertsService.updateRule")(function* (
				orgId: OrgId,
				userId: UserId,
				permissions: Policy.Grants,
				ruleId: AlertRuleDocument["id"],
				request: AlertRuleUpsertRequest,
			) {
				yield* Effect.annotateCurrentSpan({
					orgId,
					"tenant.userId": userId,
					"maple.alert.rule_id": ruleId,
				})
				yield* requireRulePermissions(permissions, request.signalType)
				const oldRow = yield* requireRuleRow(orgId, ruleId)
				if (isManagedSignalType(oldRow.signalType)) {
					return yield* makeValidationError(managedRuleMessage(oldRow.signalType))
				}
				const oldNormalized = yield* normalizeRuleRow(oldRow)
				const newNormalized = yield* normalizeRule(orgId, request)
				const result = yield* upsertRuleRow(orgId, userId, ruleId, request)

				const startsFresh =
					(oldNormalized.enabled && !newNormalized.enabled) ||
					ruleStructureChanged(oldNormalized, newNormalized)
				if (startsFresh) {
					// Switched off, or the evaluation mode changed: resolve all and let the scheduler
					// re-evaluate fresh, which also ends a quiet a resolve by hand left behind.
					yield* resolveStaleIncidents(orgId, ruleId, newNormalized, {
						resolveAll: true,
					})
					yield* dbExecute((db) =>
						db.run(
							PG.update(AlertIncidents)
								.set({ quietSince: null })
								.where(($) => [
									$.orgId.eq(orgId),
									$.ruleId.eq(ruleId),
									$.quietSince.isNotNull(),
								]),
						),
					)
				} else {
					const staleGroupKeys = computeStaleGroupKeys(oldNormalized, newNormalized)
					if (HashSet.size(staleGroupKeys) > 0) {
						yield* resolveStaleIncidents(orgId, ruleId, newNormalized, {
							staleGroupKeys,
						})
					}
				}

				return result
			})

			const testRule = Effect.fn("AlertsService.testRule")(function* (
				orgId: OrgId,
				userId: UserId,
				permissions: Policy.Grants,
				request: AlertRuleUpsertRequest,
				sendNotification = false,
			) {
				yield* Effect.annotateCurrentSpan({ orgId, "tenant.userId": userId })
				yield* requireRulePermissions(permissions, request.signalType)
				const normalized = yield* normalizeRule(orgId, request)
				yield* requireDestinationIds(orgId, normalized.destinationIds)

				let evaluation: EvaluatedRule
				// An unsaved anomaly rule has no anomalies assigned yet, so it reads every open one in
				// its scope; the most severe is the result, and none in scope is healthy, not no-data.
				if (normalized.signalType === "anomaly") {
					const observations = yield* anomalyAlerts.observeScope(orgId, normalized)
					const worst = Arr.head(
						Arr.sort(
							observations,
							Order.flip(
								Order.mapInput(
									Order.Number,
									(observed: AnomalyAlertObservation) => observed.value,
								),
							),
						),
					)
					evaluation = applyEvaluationLogic(
						normalized,
						{
							value: Option.match(worst, { onNone: () => 0, onSome: (o) => o.value }),
							sampleCount: 1,
							hasData: true,
						},
						Option.match(worst, {
							onNone: () => "No open anomaly in this rule's scope",
							onSome: (o) => o.detail,
						}),
					)
				} else if (normalized.serviceNames.length > 1) {
					const serviceRules = yield* perServiceRules(normalized)
					const results = yield* Effect.forEach(
						serviceRules,
						({ rule }) =>
							Effect.gen(function* () {
								const observations = yield* evaluateRule(orgId, rule)
								return (
									observations[0]?.evaluation ??
									applyEvaluationLogic(rule, EMPTY_OBSERVATION)
								)
							}),
						{ concurrency: 5 },
					)
					evaluation =
						Option.getOrUndefined(Arr.findFirst(results, (r) => r.status === "breached")) ??
						results[0] ??
						applyEvaluationLogic(normalized, EMPTY_OBSERVATION)
				} else {
					// Uniform grouped/ungrouped path — mirrors runSchedulerTick: the
					// compiled plan decides groupedness, and a breaching group (if any)
					// wins so the test reflects what the scheduler would fire on.
					const allResults = yield* evaluateRule(orgId, normalized)
					const excludeSet = HashSet.fromIterable(normalized.excludeServiceNames)
					const results = isGroupedPlan(normalized.compiledPlan)
						? Arr.filter(allResults, (r) => !HashSet.has(excludeSet, r.groupKey))
						: allResults
					const breached = Option.getOrUndefined(
						Arr.findFirst(results, (r) => r.evaluation.status === "breached"),
					)
					evaluation =
						breached?.evaluation ??
						results[0]?.evaluation ??
						applyEvaluationLogic(normalized, EMPTY_OBSERVATION)
				}

				if (sendNotification) {
					const rows = yield* dbExecute((db) =>
						db.run(
							PG.from(AlertDestinations)
								.select()
								.where(($) => [$.orgId.eq(orgId), $.id.in_(...normalized.destinationIds)]),
						),
					)
					const byId = new Map(Arr.map(rows, (row) => [row.id, row]))
					const enabledDestinations = Arr.filter(
						Arr.map(normalized.destinationIds, (id) => ({ id, row: byId.get(id) })),
						(d): d is { id: AlertDestinationId; row: AlertDestinationRow } =>
							d.row != null && d.row.enabled,
					)

					const sentAtMs = yield* now
					yield* Effect.forEach(
						enabledDestinations,
						({ id: destinationId, row: destination }) =>
							sendImmediateNotification(destination, {
								deliveryKey: `${orgId}:${destinationId}:rule-test`,
								ruleId: decodeAlertRuleIdSync(makeUuid()),
								ruleName: normalized.name,
								groupKey: null,
								signalType: normalized.signalType,
								signalDisplay: resolveSignalDisplay(normalized),
								severity: normalized.severity,
								comparator: normalized.comparator,
								threshold: normalized.threshold,
								thresholdUpper: normalized.thresholdUpper,
								windowMinutes: normalized.windowMinutes,
								eventType: "test",
								incidentId: null,
								incidentStatus: "resolved",
								dedupeKey: `${orgId}:${destinationId}:rule-test`,
								value: evaluation.value,
								sampleCount: evaluation.sampleCount,
								template: normalized.notificationTemplate,
								linkUrl: resolveNotificationLinkUrl(normalized, null, null),
								sentAtMs,
							}),
						{ concurrency: ALERT_TEST_DELIVERY_CONCURRENCY },
					)
				}

				return new AlertEvaluationResult(evaluation)
			})

			/**
			 * Times one check of a raw SQL rule on the latest window under the top interval's
			 * limit, so the editor can say which intervals the query fits. Evaluation is not
			 * cached, so the time is the query's own. Null when it fails for another reason:
			 * the preview's series query reports that.
			 */
			// Previews of raw SQL run under the longest interval's limit: they read many windows at
			// once, and say whether one check fits the rule's own limit through `queryTiming`.
			const PREVIEW_RAW_INTERVAL_MINUTES = 60

			const probeQueryTiming = Effect.fn("AlertsService.probeQueryTiming")(function* (
				orgId: OrgId,
				rule: NormalizedRule,
			) {
				const probeLimitMs = alertQueryLimits(PREVIEW_RAW_INTERVAL_MINUTES).timeSeconds * 1000
				const probeNow = yield* now
				const endMs = snapAlertWindowEndMs(probeNow)
				const source = yield* planEvaluateSource(rule.compiledPlan, {
					windowMinutes: rule.windowMinutes,
					evaluationIntervalMinutes: PREVIEW_RAW_INTERVAL_MINUTES,
				})
				const startedAt = yield* now
				const exit = yield* Effect.exit(
					queryEngine.evaluate(systemTenant(orgId, ALERTING_SYSTEM_USER_ID), {
						startTime: formatWarehouseDateTime(endMs - rule.windowMinutes * 60_000),
						endTime: formatWarehouseDateTime(endMs),
						source,
						reducer: rule.compiledPlan.reducer,
						sampleCountStrategy: rule.compiledPlan.sampleCountStrategy,
					}),
				)
				const elapsedMs = (yield* now) - startedAt
				const failure = Exit.isFailure(exit)
					? Option.match(Cause.findErrorOption(exit.cause), {
							onNone: () => "other" as const,
							// The engine's own 30s ceiling is a query that did not finish either.
							onSome: (error) =>
								isQueryEngineTimeout(error)
									? ("query_too_slow" as const)
									: evaluationErrorKind(error),
						})
					: null
				if (failure !== null && failure !== "query_too_slow" && failure !== "query_too_much_memory") {
					yield* Effect.logWarning("Alert preview query timing failed").pipe(
						Effect.annotateLogs({ orgId, ruleId: rule.id, errorKind: failure }),
					)
					return undefined
				}
				const intervalMinutes = alertRuleIntervalMinutes(rule)
				yield* Effect.annotateCurrentSpan({
					"maple.alert.query_timing.elapsed_ms": elapsedMs,
					"maple.alert.query_timing.failure": failure ?? "none",
				})
				return new AlertQueryTiming({
					elapsedMs: failure === null ? elapsedMs : null,
					failure,
					probeLimitMs,
					intervalMinutes,
					limitMs: alertQueryLimits(intervalMinutes).timeSeconds * 1000,
					// Within the window, since validation refuses a longer interval.
					fitsIntervalMinutes:
						failure === null
							? Arr.filter(
									alertIntervalsFitting(elapsedMs),
									(minutes) => minutes <= rule.windowMinutes,
								)
							: [],
				})
			})

			/**
			 * Evaluator-faithful preview of a rule over a time range. Runs the exact
			 * compiled plan the scheduler runs, at the evaluator's tumbling
			 * `windowMinutes` buckets, and simulates the consecutive-breach state
			 * machine to report when the rule would have fired. One bucket == one
			 * evaluation window, so what this returns is what the tracking chart
			 * shows once the rule is live.
			 *
			 * Fidelity caveat: the live scheduler slides its window every check
			 * (`alertRuleIntervalMinutes`) while the preview uses tumbling
			 * windows, so `wouldFire` spans are approximate between bucket boundaries.
			 */
			const previewRule = Effect.fn("AlertsService.previewRule")(function* (
				orgId: OrgId,
				permissions: Policy.Grants,
				request: AlertRulePreviewRequest,
			): Effect.fn.Return<
				AlertRulePreviewResponse,
				| AlertValidationError
				| AlertForbiddenError
				| QueryEngineValidationError
				| QueryEngineTimeoutError
				| WarehouseQueryPathError
			> {
				yield* Effect.annotateCurrentSpan("orgId", orgId)
				// The series are telemetry, whatever else the caller may do with alerts.
				yield* Policy.check(
					permissions,
					"telemetry:read",
					(denial) => new AlertForbiddenError({ message: denial.message }),
				)
				const normalized = yield* normalizeRule(orgId, request.rule, {
					forPreview: true,
				})
				if (normalized.signalType === "anomaly") {
					return yield* makeValidationError("Anomaly rules have no query to preview")
				}
				const plan = normalized.compiledPlan

				// A raw-SQL preview runs the author's ClickHouse once, as Explore does, so it takes
				// `query:sql`. Only saving the rule (which runs it every check) needs `alerts:manage`.
				if (plan.kind === "raw_sql") {
					yield* Policy.check(
						permissions,
						"query:sql",
						(denial) => new AlertForbiddenError({ message: denial.message }),
					)
				}
				// Alongside the series query, which spans many windows and so says nothing about one check.
				const queryTiming = yield* Effect.forkChild(
					plan.kind === "raw_sql" ? probeQueryTiming(orgId, normalized) : Effect.undefined,
				)

				const windowMs = normalized.windowMinutes * 60_000
				const requestedStartMs = parseWarehouseDateTime(request.startTime)
				const requestedEndMs = parseWarehouseDateTime(request.endTime)
				if (
					!Number.isFinite(requestedStartMs) ||
					!Number.isFinite(requestedEndMs) ||
					requestedEndMs <= requestedStartMs
				) {
					return yield* makeValidationError("Invalid preview time range")
				}

				// Tumbling windows aligned to the epoch — the same alignment the CH
				// timeseries bucketing (toStartOfInterval) uses, so the preview grid
				// lines up with the rows evaluateSeries returns.
				const endMs = Math.floor(requestedEndMs / windowMs) * windowMs
				const alignedStartMs = Math.floor(requestedStartMs / windowMs) * windowMs
				const maxBuckets = MAX_PREVIEW_BUCKETS
				const minStartMs = endMs - maxBuckets * windowMs
				const startMs = Math.max(alignedStartMs, minStartMs)
				if (endMs - startMs < windowMs) {
					return yield* makeValidationError(
						"Preview range must span at least one evaluation window",
					)
				}
				const truncatedToStart =
					alignedStartMs < minStartMs
						? decodeIsoDateTimeStringSync(DateTime.formatIso(DateTime.makeUnsafe(startMs)))
						: null

				const bucketStarts: number[] = []
				for (let t = startMs; t + windowMs <= endMs; t += windowMs) {
					bucketStarts.push(t)
				}

				// The trailing in-progress window [endMs, requestedEndMs) — evaluated as a
				// provisional bucket keyed at endMs so the chart reaches "now" instead of
				// dropping up to a full window of the freshest data. Its rows land in the
				// epoch-aligned bucket starting at endMs, so the series query just extends.
				const hasPartialBucket = requestedEndMs - endMs >= 60_000
				const queryEndMs = hasPartialBucket ? requestedEndMs : endMs
				const pointBuckets = hasPartialBucket ? Arr.append(bucketStarts, endMs) : bucketStarts

				yield* Effect.annotateCurrentSpan({
					orgId,
					"maple.alert.plan_kind": plan.kind,
					"maple.alert.window_minutes": normalized.windowMinutes,
					"maple.alert.preview.buckets": pointBuckets.length,
					"maple.alert.preview.has_partial_bucket": hasPartialBucket,
				})

				// Raw per-(group, bucket) observations; buckets missing here are
				// no-data windows and get filled from the grid below.
				interface PreviewObs {
					readonly value: number | null
					readonly sampleCount: number
					readonly hasData: boolean
				}
				const obsByGroup = new Map<string, Map<number, PreviewObs>>()
				const record = (groupKey: string, bucketMs: number, obs: PreviewObs) => {
					let buckets = obsByGroup.get(groupKey)
					if (!buckets) {
						buckets = new Map()
						obsByGroup.set(groupKey, buckets)
					}
					buckets.set(bucketMs, obs)
				}

				if (normalized.serviceNames.length > 1) {
					// Mirror the scheduler's multi-service mode: independent per-service
					// plans, groupKey = service name.
					const serviceRules = yield* perServiceRules(normalized)
					yield* Effect.forEach(
						serviceRules,
						({ groupKey, rule }) =>
							Effect.gen(function* () {
								const observations = yield* queryEngine.evaluateSeries(
									systemTenant(orgId, ALERTING_SYSTEM_USER_ID),
									{
										startTime: formatWarehouseDateTime(startMs),
										endTime: formatWarehouseDateTime(queryEndMs),
										source: yield* planEvaluateSource(rule.compiledPlan, rule),
										reducer: rule.compiledPlan.reducer,
										sampleCountStrategy: rule.compiledPlan.sampleCountStrategy,
									},
								)
								for (const obs of observations) {
									record(groupKey, parseWarehouseDateTime(obs.bucket), {
										value: obs.value,
										sampleCount: obs.sampleCount,
										hasData: obs.sampleCount > 0,
									})
								}
							}),
						{ concurrency: 5 },
					)
				} else {
					const source = yield* planEvaluateSource(
						plan,
						plan.kind === "raw_sql"
							? { ...normalized, evaluationIntervalMinutes: PREVIEW_RAW_INTERVAL_MINUTES }
							: normalized,
					)
					const charted = yield* queryEngine
						.evaluateSeries(systemTenant(orgId, ALERTING_SYSTEM_USER_ID), {
							startTime: formatWarehouseDateTime(startMs),
							endTime: formatWarehouseDateTime(queryEndMs),
							source,
							reducer: plan.reducer,
							sampleCountStrategy: plan.sampleCountStrategy,
						})
						.pipe(
							// A query without a time bucket answers once for the whole range, so it has no
							// per-window series to chart; the scheduler still evaluates it per window.
							Effect.map((observations) => ({
								observations,
								failure: Arr.some(observations, (obs) => obs.untimed === true)
									? ("not_time_grouped" as const)
									: null,
							})),
							// A raw query too heavy to chart the whole range still gets its one-check timing back.
							Effect.catchIf(
								(error) =>
									plan.kind === "raw_sql" &&
									isQueryLimitFailure(evaluationErrorKind(error)),
								(error) =>
									Effect.succeed({
										observations: [],
										failure:
											evaluationErrorKind(error) === "query_too_much_memory"
												? ("query_too_much_memory" as const)
												: ("query_too_slow" as const),
									}),
							),
						)
					if (charted.failure !== null) {
						const timing = yield* Fiber.join(queryTiming)
						return new AlertRulePreviewResponse({
							bucketSeconds: windowMs / 1000,
							windowMinutes: normalized.windowMinutes,
							threshold: normalized.threshold,
							thresholdUpper: normalized.thresholdUpper,
							thresholds: normalized.thresholds,
							comparator: normalized.comparator,
							truncatedToStart,
							series: [],
							wouldFire: [],
							seriesFailure: charted.failure,
							...(timing === undefined ? undefined : { queryTiming: timing }),
						})
					}
					const observations = charted.observations
					const excludeSet = HashSet.fromIterable(normalized.excludeServiceNames)
					// Preview must key its series exactly as the scheduler stores them,
					// or the preview chart and the tracking chart disagree on the
					// ungrouped series' name.
					for (const obs of observations) {
						if (HashSet.has(excludeSet, obs.groupKey)) continue
						record(toStorageGroupKey(plan, obs.groupKey), parseWarehouseDateTime(obs.bucket), {
							value: obs.value,
							sampleCount: obs.sampleCount,
							hasData: obs.sampleCount > 0,
						})
					}
				}

				// The scheduler observes *something* every tick: an empty result becomes one
				// no-data observation (per service in multi-service mode), keyed as storage
				// keys it. Chart that series too, or a query matching nothing previews as nothing.
				if (normalized.serviceNames.length > 1) {
					for (const serviceName of normalized.serviceNames) {
						if (!obsByGroup.has(serviceName)) obsByGroup.set(serviceName, new Map())
					}
				} else if (obsByGroup.size === 0) {
					obsByGroup.set(toStorageGroupKey(plan, ENGINE_UNGROUPED_GROUP_KEY), new Map())
				}

				const NO_DATA: PreviewObs = {
					value: null,
					sampleCount: 0,
					hasData: false,
				}
				const iso = (ms: number) => decodeIsoDateTimeStringSync(new Date(ms).toISOString())

				// The scheduler never evaluates a group that is missing from a tick; with
				// alert-on-no-data it breaches only when the whole result is empty, under the
				// engine's ungrouped key. Model both so per-group gaps do not read as breaches.
				const groupedAlert = isGroupedPlan(plan) && plan.noDataBehavior === "alert"
				const skipGapsRule: NormalizedRule = {
					...normalized,
					compiledPlan: new CompiledAlertQueryPlan({ ...plan, noDataBehavior: "skip" }),
				}
				const emptyKey = toStorageGroupKey(plan, ENGINE_UNGROUPED_GROUP_KEY)
				if (groupedAlert && !obsByGroup.has(emptyKey)) {
					const emptyTicks = Arr.filter(
						pointBuckets,
						(bucketMs) =>
							!Arr.some(
								[...obsByGroup.values()],
								(buckets) => buckets.get(bucketMs)?.hasData === true,
							),
					)
					if (emptyTicks.length > 0) obsByGroup.set(emptyKey, new Map())
				}

				const perGroup = yield* Effect.forEach(obsByGroup, ([groupKey, buckets]) =>
					Effect.gen(function* () {
						const isEmptyResultSeries =
							groupedAlert && groupKey === emptyKey && buckets.size === 0
						const tickHasData = (bucketMs: number) =>
							Arr.some(
								[...obsByGroup.values()],
								(other) => other.get(bucketMs)?.hasData === true,
							)
						// Every window in the grid, judged by the same `applyEvaluationLogic`
						// the scheduler runs per tick — no-data windows included, filled from
						// `NO_DATA` so a gap is an evaluated skip rather than a missing point.
						const evaluations = Arr.map(pointBuckets, (bucketMs) => {
							const obs = buckets.get(bucketMs) ?? NO_DATA
							const evaluation: EvaluatedRule = isEmptyResultSeries
								? tickHasData(bucketMs)
									? // Groups reported this tick: the empty-result incident resolves.
										{
											...Struct.omit(applyEvaluationLogic(skipGapsRule, NO_DATA), [
												"skipReason",
											]),
											status: "healthy",
										}
									: applyEvaluationLogic(normalized, NO_DATA)
								: groupedAlert && !buckets.has(bucketMs)
									? applyEvaluationLogic(skipGapsRule, NO_DATA)
									: applyEvaluationLogic(normalized, obs)
							return {
								bucketMs,
								evaluation,
								sampleCount: obs.sampleCount,
								provisional: hasPartialBucket && bucketMs === endMs,
							}
						})

						const groupSeries = new AlertRulePreviewSeries({
							groupKey,
							points: Arr.map(
								evaluations,
								({ bucketMs, evaluation, sampleCount, provisional }) => {
									const level = highestBreachedLevel(evaluation.levels)
									return new AlertRulePreviewPoint({
										bucket: iso(bucketMs),
										value: evaluation.value,
										sampleCount,
										status: evaluation.status,
										...(level === null ? undefined : { level }),
										...(evaluation.skipReason === undefined
											? undefined
											: { skipReason: evaluation.skipReason }),
										...(provisional ? { provisional } : undefined),
									})
								},
							),
						})

						// The would-fire shading is the scheduler's own state machine replayed
						// over the series — not a second implementation of it.
						const spans = yield* simulateFiringSpans(evaluations, normalized, windowMs)
						return {
							series: groupSeries,
							wouldFire: Arr.map(
								spans,
								(span) =>
									new AlertRulePreviewFiringSpan({
										groupKey,
										start: iso(span.startMs),
										end: iso(span.endMs),
										severity: span.severity,
									}),
							),
						}
					}),
				)
				const series = Arr.map(perGroup, (group) => group.series)
				const wouldFire = Arr.flatMap(perGroup, (group) => group.wouldFire)

				yield* Effect.annotateCurrentSpan({
					"result.seriesCount": series.length,
					"result.wouldFireCount": wouldFire.length,
				})

				const timing = yield* Fiber.join(queryTiming)
				return new AlertRulePreviewResponse({
					bucketSeconds: windowMs / 1000,
					windowMinutes: normalized.windowMinutes,
					threshold: normalized.threshold,
					thresholdUpper: normalized.thresholdUpper,
					thresholds: normalized.thresholds,
					comparator: normalized.comparator,
					truncatedToStart,
					series,
					wouldFire,
					...(timing === undefined ? undefined : { queryTiming: timing }),
				})
			})

			const claimableDeliveryWhere = (
				$: PG.ColumnAccessor<typeof AlertDeliveryEvents.columns>,
				currentTime: number,
			) =>
				PG.or(
					PG.and($.status.eq("queued"), $.scheduledAt.lte(currentTime)),
					PG.and(
						$.status.eq("processing"),
						$.claimExpiresAt.isNotNull(),
						$.claimExpiresAt.lte(currentTime),
					),
				)

			const claimDeliveryEvent = (deliveryEventId: AlertDeliveryEventRow["id"], currentTime: number) =>
				dbExecute((db) =>
					db.run(
						PG.update(AlertDeliveryEvents)
							.set({
								status: "processing",
								claimedAt: currentTime,
								claimExpiresAt: currentTime + DELIVERY_LEASE_TTL_MS,
								claimedBy: workerId,
								updatedAt: currentTime,
							})
							.where(($) => [$.id.eq(deliveryEventId), claimableDeliveryWhere($, currentTime)])
							.returning("id"),
					),
				)

			const finalizeClaimedDelivery = (
				deliveryEventId: AlertDeliveryEventRow["id"],
				currentTime: number,
				fields: Partial<AlertDeliveryEventRow> & {
					readonly status: "success" | "failed"
				},
			) =>
				dbExecute((db) =>
					db.run(
						PG.update(AlertDeliveryEvents)
							.set({
								...fields,
								claimedAt: null,
								claimExpiresAt: null,
								claimedBy: null,
								updatedAt: currentTime,
							})
							.where(($) => [
								$.id.eq(deliveryEventId),
								$.status.eq("processing"),
								$.claimedBy.eq(workerId),
							])
							.returning("id"),
					),
				).pipe(
					// False when the lease expired and another worker reclaimed the row: its
					// outcome is the one on record, so the caller must not retry or stamp anything.
					Effect.map((rows) => rows.length > 0),
					Effect.tap((held) =>
						held ? Effect.void : Effect.annotateCurrentSpan("maple.delivery.claim_lost", true),
					),
				)

			// The send has landed, so a failed write must never become a failed attempt: its retry
			// would send it again. A blip is retried; past that the row is left to its lease.
			const recordLandedDelivery = (
				row: AlertDeliveryEventRow,
				claimTime: number,
				fields: Omit<Partial<AlertDeliveryEventRow>, "status">,
			) =>
				finalizeClaimedDelivery(row.id, claimTime, { ...fields, status: "success" }).pipe(
					Effect.retry({ times: 2 }),
					Effect.catch((error) =>
						Effect.logError("A delivered notification could not be recorded as sent").pipe(
							Effect.annotateLogs({ deliveryKey: row.deliveryKey, error: error.message }),
							Effect.as(false),
						),
					),
				)

			// Where a page is out, or on its way: each needs the all-clear whatever the incident's stamp
			// says, since the stamp is written only after the page lands. Only those: an incident that
			// told nobody else must not tell the rule's other destinations it recovered.
			const pagedDestinationsQuery = (orgId: OrgId, incidentId: AlertIncidentRow["id"]) =>
				PG.from(AlertDeliveryEvents)
					.select("destinationId")
					.where(($) => [
						$.orgId.eq(orgId),
						$.incidentId.eq(incidentId),
						$.eventType.in_("trigger", "renotify"),
						$.status.in_("processing", "success"),
					])
			const toDestinationSet = (rows: ReadonlyArray<{ readonly destinationId: AlertDestinationId }>) =>
				new Set(Arr.map(rows, (row) => row.destinationId))
			const incidentPagedDestinations = (orgId: OrgId, incidentId: AlertIncidentRow["id"]) =>
				dbExecute((db) => db.run(pagedDestinationsQuery(orgId, incidentId))).pipe(
					Effect.map(toDestinationSet),
				)

			// Held while a claimed delivery is being worked: a slow provider (email goes to each member
			// in turn) must not outlast the lease and let another worker send it again.
			const keepDeliveryLease = (
				deliveryEventId: AlertDeliveryEventRow["id"],
				leaseUntil: Ref.Ref<number>,
			) =>
				Effect.gen(function* () {
					const renewedAt = yield* now
					const rows = yield* dbExecute((db) =>
						db.run(
							PG.update(AlertDeliveryEvents)
								.set({ claimExpiresAt: renewedAt + DELIVERY_LEASE_TTL_MS })
								.where(($) => [
									$.id.eq(deliveryEventId),
									$.status.eq("processing"),
									$.claimedBy.eq(workerId),
								])
								.returning("id"),
						),
					)
					if (rows.length > 0) yield* Ref.set(leaseUntil, renewedAt + DELIVERY_LEASE_TTL_MS)
					return rows.length > 0
				}).pipe(
					// A failed renewal is tried again; only a lost or finished claim ends the loop.
					// It does not extend `leaseUntil`, so `withinDeliveryLease` stops the send in time.
					Effect.orElseSucceed(() => true),
					Effect.delay(Duration.millis(DELIVERY_LEASE_TTL_MS / 3)),
					Effect.repeat({ while: (held) => held }),
				)

			// A send step runs only while this worker's last confirmed lease has more than the margin
			// left, and is interrupted when it no longer has: from the lease's end another worker can
			// claim the row and send it too. A stopped step is a retryable failure, so it is retried.
			const withinDeliveryLease =
				(leaseUntil: Ref.Ref<number>): WithinLease =>
				(effect) => {
					const remaining = Effect.map(
						Effect.all([Ref.get(leaseUntil), now]),
						([until, time]) => until - DELIVERY_LEASE_STOP_MARGIN_MS - time,
					)
					const leaseLost = new AlertDeliveryError({
						message: "Stopped before the send: this worker could not renew its delivery claim",
					})
					const lapsed = remaining.pipe(
						Effect.flatMap((left) =>
							left <= 0
								? Effect.succeed(true)
								: Effect.as(Effect.sleep(Duration.millis(left)), false),
						),
						Effect.repeat({ while: (done) => !done }),
						Effect.andThen(Effect.fail(leaseLost)),
					)
					return Effect.flatMap(remaining, (left) =>
						left <= 0 ? Effect.fail(leaseLost) : Effect.raceFirst(effect, lapsed),
					)
				}

			/**
			 * A page that reached the pager after someone acknowledged the incident (its first attempts
			 * failed). An acknowledge sent before it landed did not cover it, so one is queued now.
			 */
			const acknowledgeLatePage = Effect.fn("AlertsService.acknowledgeLatePage")(function* (
				row: AlertDeliveryEventRow,
				nowMs: number,
			) {
				const incidentId = row.incidentId
				if (incidentId === null) return
				const queued = yield* dbExecute((db) =>
					db.transaction(
						Effect.gen(function* () {
							const acknowledged = yield* db.run(
								PG.from(AlertIncidents)
									.select()
									.where(($) => [
										$.orgId.eq(row.orgId),
										$.id.eq(incidentId),
										$.status.eq("open"),
										$.acknowledgedAt.isNotNull(),
									])
									.limit(1),
							)
							const incident = Arr.head(acknowledged)
							if (Option.isNone(incident)) return false
							yield* db.run(
								PG.insertInto(AlertDeliveryEvents)
									.values(
										acknowledgeDeliveryEventRow(
											incident.value,
											row.destinationId,
											nowMs,
											makeUuid(),
										),
									)
									.onConflictDoNothing(),
							)
							return true
						}),
					),
				)
				yield* Effect.annotateCurrentSpan("maple.alert.pagerduty_late_ack_queued", queued)
			})

			/**
			 * Records a delivered notification on its incident. Deliveries finish out of order, so an
			 * earlier claim never moves `lastNotifiedAt` back or overwrites a later event type; the
			 * first delivery still records one, which is what marks the incident as having told someone.
			 */
			const recordIncidentDelivery = (row: AlertDeliveryEventRow, claimTime: number) => {
				const incidentId = row.incidentId
				if (incidentId === null || row.eventType === "acknowledge") return Effect.void
				const columns = AlertIncidents.columns
				return dbExecute((db) =>
					db.run(
						PG.update(AlertIncidents)
							.set(($) => ({
								lastDeliveredEventType: PG.caseWhen(
									[
										[
											PG.or(
												$.lastDeliveredEventType.isNull(),
												$.lastNotifiedAt.isNull(),
												$.lastNotifiedAt.lte(claimTime),
											),
											PG.typedValue(columns.lastDeliveredEventType, row.eventType),
										],
									],
									$.lastDeliveredEventType,
								),
								lastNotifiedAt: PG.greatest(
									$.lastNotifiedAt,
									PG.typedValue(columns.lastNotifiedAt, claimTime),
								),
								updatedAt: claimTime,
							}))
							.where(($) => [$.orgId.eq(row.orgId), $.id.eq(incidentId)]),
					),
				).pipe(Effect.asVoid)
			}

			/**
			 * A page that landed after its incident resolved (it passed the stale check, then the resolve
			 * won the race). The all-clear, if any, did not cover it, so one is queued for its destination
			 * unless a resolve sent or claimed after the page landed, or still waiting, already will.
			 */
			const resolveLatePage = Effect.fn("AlertsService.resolveLatePage")(function* (
				row: AlertDeliveryEventRow,
				landedAt: number,
			) {
				const incidentId = row.incidentId
				if (incidentId === null || (row.eventType !== "trigger" && row.eventType !== "renotify"))
					return
				const page = yield* parseDeliveryPayload(row.payloadJson)
				const queued = yield* dbExecute((db) =>
					db.transaction(
						Effect.gen(function* () {
							// Locked so two workers landing pages on one incident queue one all-clear.
							const resolved = yield* db.run(
								PG.from(AlertIncidents)
									.select()
									.where(($) => [
										$.orgId.eq(row.orgId),
										$.id.eq(incidentId),
										$.status.neq("open"),
									])
									.forUpdate(),
							)
							const incident = Arr.head(resolved)
							if (Option.isNone(incident)) return false
							const covering = yield* db.run(
								PG.from(AlertDeliveryEvents)
									.select("id")
									.where(($) => [
										$.orgId.eq(row.orgId),
										$.incidentId.eq(incidentId),
										$.destinationId.eq(row.destinationId),
										$.eventType.eq("resolve"),
										PG.or(
											$.status.eq("queued"),
											PG.and($.status.eq("processing"), $.claimedAt.gte(landedAt)),
											PG.and($.status.eq("success"), $.attemptedAt.gte(landedAt)),
										),
									])
									.limit(1),
							)
							if (covering.length > 0) return false
							const nowMs = yield* now
							const payload = yield* buildLateResolvePayload(incident.value, page, nowMs)
							yield* db.run(
								PG.insertInto(AlertDeliveryEvents)
									.values(
										lateResolveDeliveryEventRow(
											incident.value,
											row.destinationId,
											payload,
											nowMs,
											makeUuid(),
										),
									)
									.onConflictDoNothing(),
							)
							return true
						}),
					),
				)
				yield* Effect.annotateCurrentSpan("maple.alert.late_page_resolve_queued", queued)
			})

			/** The canonical resolve payload for `incident`, with the rule fields its page was sent with. */
			const buildLateResolvePayload = (
				incident: AlertIncidentRow,
				page: StoredDeliveryPayloadType,
				nowMs: number,
			) =>
				buildPayload(
					{
						eventType: "resolve",
						incidentId: decodeAlertIncidentIdSync(incident.id),
						incidentStatus: decodeAlertIncidentStatusSync(incident.status),
						dedupeKey: incident.dedupeKey,
						ruleId: decodeAlertRuleIdSync(incident.ruleId),
						ruleName: incident.ruleName,
						groupKey: incident.groupKey,
						groupLabel: incident.groupLabel ?? page.rule?.groupLabel ?? null,
						signalType: decodeAlertSignalTypeSync(incident.signalType),
						severity: decodeAlertSeveritySync(incident.severity),
						...dispatchTierFields(
							page.rule?.severities,
							page.peakSeverity ?? null,
							incident.peakSeverity,
							Option.none(),
						),
						comparator: decodeAlertComparatorSync(incident.comparator),
						threshold: incident.threshold,
						thresholdUpper: incident.thresholdUpper,
						windowMinutes: page.rule?.windowMinutes ?? 5,
						value: incident.lastObservedValue,
						sampleCount: incident.lastSampleCount,
						template: page.template ?? null,
						linkUrl: page.linkUrl ?? composeLinkUrl(null, incident.id),
						sentAtMs: nowMs,
					},
					incident.orgId,
				)

			/**
			 * Paging providers key an alert by rule and group, not by incident. A resolve must not go out
			 * while a newer open incident has paged that destination under the same key: it would close
			 * the newer page. That incident's own resolve closes it later.
			 */
			const resolveClosesNewerPage = Effect.fn("AlertsService.resolveClosesNewerPage")(function* (
				row: AlertDeliveryEventRow,
				incident: AlertIncidentRow,
			) {
				const newer = yield* dbExecute((db) =>
					db.run(
						PG.from(AlertIncidents)
							.select("id")
							.where(($) => [
								$.orgId.eq(row.orgId),
								$.dedupeKey.eq(incident.dedupeKey),
								$.status.eq("open"),
								$.id.neq(incident.id),
							]),
					),
				)
				const newerIds = Arr.map(newer, (candidate) => candidate.id)
				if (!Arr.isReadonlyArrayNonEmpty(newerIds)) return false
				const landed = yield* dbExecute((db) =>
					db.run(
						PG.from(AlertDeliveryEvents)
							.select("id")
							.where(($) => [
								$.orgId.eq(row.orgId),
								$.incidentId.in_(...newerIds),
								$.destinationId.eq(row.destinationId),
								$.eventType.in_("trigger", "renotify"),
								// A claimed page may already be at the provider, so it holds the key too.
								$.status.in_("success", "processing"),
							])
							.limit(1),
					),
				)
				return landed.length > 0
			})

			/**
			 * The pages among `rows` that must no longer go out, with why: a trigger or reminder whose
			 * incident resolved (or is gone), and an escalation step whose incident was acknowledged.
			 * Read now, not from the claim batch, which can be a drain old.
			 */
			const stalePages = Effect.fn("AlertsService.stalePages")(function* (
				rows: ReadonlyArray<AlertDeliveryEventRow>,
			) {
				const pages = Arr.filter(
					rows,
					(row) =>
						(row.eventType === "trigger" || row.eventType === "renotify") &&
						row.incidentId !== null,
				)
				const incidentIds = Arr.dedupe(
					Arr.filterMap(pages, (row) =>
						row.incidentId === null ? Result.failVoid : Result.succeed(row.incidentId),
					),
				)
				const orgIds = Arr.dedupe(Arr.map(pages, (row) => row.orgId))
				if (!Arr.isReadonlyArrayNonEmpty(incidentIds) || !Arr.isReadonlyArrayNonEmpty(orgIds)) {
					return new Map<string, string>()
				}
				const incidents = yield* dbExecute((db) =>
					db.run(
						PG.from(AlertIncidents)
							.select("id", "orgId", "status", "acknowledgedAt")
							.where(($) => [$.orgId.in_(...orgIds), $.id.in_(...incidentIds)]),
					),
				)
				const byKey = new Map(
					Arr.map(incidents, (incident) => [`${incident.orgId}:${incident.id}`, incident]),
				)
				const reasonOf = (row: AlertDeliveryEventRow): ReadonlyArray<readonly [string, string]> => {
					const incident = byKey.get(`${row.orgId}:${row.incidentId}`)
					const isStep = Predicate.hasProperty(row.payloadJson, "escalation")
					// A missing incident went with its rule, which queued the all-clear already.
					if (incident === undefined || incident.status !== "open") {
						return [[row.id, isStep ? STALE_STEP_RESOLVED_MESSAGE : STALE_PAGE_MESSAGE]]
					}
					return isStep && incident.acknowledgedAt !== null
						? [[row.id, STALE_STEP_ACKNOWLEDGED_MESSAGE]]
						: []
				}
				return new Map<string, string>(Arr.flatMap(pages, reasonOf))
			})

			const recordDeliveryFailure = Effect.fn("AlertsService.recordDeliveryFailure")(function* (
				row: AlertDeliveryEventRow,
				currentTime: number,
				failure: DeliveryAttemptFailure,
			) {
				yield* finalizeClaimedDelivery(row.id, currentTime, {
					status: "failed",
					attemptedAt: currentTime,
					errorMessage: failure.message,
				})
				yield* Effect.logWarning("Alert delivery attempt failed").pipe(
					Effect.annotateLogs({
						workerId,
						deliveryKey: row.deliveryKey,
						attemptNumber: row.attemptNumber,
						destinationId: row.destinationId,
						failureKind: failure.kind,
						errorMessage: failure.message,
					}),
				)
			})

			/**
			 * A delivery got through: the destination is alive, so the terminal-failure
			 * streak is over. Guarded on `> 0` so the overwhelmingly common case (a
			 * healthy destination) costs no write.
			 */
			const clearDestinationFailureStreak = Effect.fn("AlertsService.clearDestinationFailureStreak")(
				function* (destinationId: AlertDestinationRow["id"], currentTime: number) {
					yield* dbExecute((db) =>
						db.run(
							PG.update(AlertDestinations)
								.set({
									consecutiveFailures: 0,
									lastFailureAt: null,
									updatedAt: currentTime,
								})
								.where(($) => [$.id.eq(destinationId), $.consecutiveFailures.gte(1)]),
						),
					)
				},
			)

			/**
			 * Count a terminal (`retry: "never"`) failure against the destination and
			 * disable it once the streak reaches the threshold.
			 *
			 * One atomic statement on purpose. Conditioning on `enabled = true` makes
			 * it idempotent against two workers finishing failed deliveries at once —
			 * whoever crosses the threshold second finds `enabled = false` and counts
			 * nothing. Folding the disable into the same statement means a concurrent
			 * success (which zeroes the streak) or an admin repair can never lose to
			 * a stale disable decision taken from a streak that no longer exists.
			 */
			const noteTerminalDestinationFailure = Effect.fn("AlertsService.noteTerminalDestinationFailure")(
				function* (
					row: AlertDeliveryEventRow,
					destinationType: string | null,
					currentTime: number,
					failure: DeliveryAttemptFailure,
				) {
					const reason = Str.slice(0, DISABLED_REASON_MAX_LENGTH)(failure.message)
					const counted = yield* dbExecute((db) =>
						db.run(
							PG.update(AlertDestinations)
								.set(($) => {
									const crossesThreshold = $.consecutiveFailures
										.add(1)
										.gte(DESTINATION_DISABLE_AFTER_FAILURES)
									const columns = AlertDestinations.columns
									return {
										consecutiveFailures: $.consecutiveFailures.add(1),
										lastFailureAt: currentTime,
										updatedAt: currentTime,
										enabled: PG.caseWhen(
											[[crossesThreshold, PG.typedValue(columns.enabled, false)]],
											$.enabled,
										),
										disabledAt: PG.caseWhen(
											[
												[
													crossesThreshold,
													PG.typedValue(columns.disabledAt, currentTime),
												],
											],
											$.disabledAt,
										),
										disabledReason: PG.caseWhen(
											[
												[
													crossesThreshold,
													PG.typedValue(columns.disabledReason, reason),
												],
											],
											$.disabledReason,
										),
									}
								})
								.where(($) => [$.id.eq(row.destinationId), $.enabled.eq(true)])
								.returning("consecutiveFailures", "enabled"),
						),
					)

					// None: the `enabled = true` predicate matched no row (already
					// disabled elsewhere) or the update left the destination enabled.
					const disabled = Option.filter(Arr.head(counted), (row) => !row.enabled)
					if (Option.isNone(disabled)) return
					const streak = disabled.value.consecutiveFailures

					// The in-product signal is the setup audit: a disabled destination
					// makes every rule that selects it fail CFG-ALERT-03 ("will evaluate
					// and breach but deliver to nobody"), and `disabledReason` names the
					// provider sentence on the destination itself. There is no org-level
					// notification channel that does not itself go through a destination,
					// so this log is the operator-side signal — same shape as the dead
					// push token path in `MobilePushService`.
					yield* Effect.logWarning(
						"Alert destination auto-disabled after repeated terminal delivery failures",
					).pipe(
						Effect.annotateLogs({
							workerId,
							orgId: row.orgId,
							destinationId: row.destinationId,
							destinationType: destinationType ?? "",
							consecutiveFailures: streak,
							failureKind: failure.kind,
							reason,
						}),
					)
				},
			)

			const processDeliveryBatch = Effect.fn("AlertsService.processDeliveryBatch")(function* (
				deadline: number,
			) {
				const currentTime = yield* now
				const rows = yield* dbExecute((db) =>
					db.run(
						PG.from(AlertDeliveryEvents)
							.select()
							.where(($) => [claimableDeliveryWhere($, currentTime)])
							.orderBy(["scheduledAt", "asc"])
							.limit(DELIVERY_DRAIN_LIMIT),
					),
				)

				if (rows.length === 0) {
					return {
						claimedCount: 0,
						processedCount: 0,
						failureCount: 0,
					}
				}

				const uniqueDestinationIds = Arr.dedupe(Arr.map(rows, (r) => r.destinationId))
				const uniqueRuleIds = Arr.dedupe(Arr.map(rows, (r) => r.ruleId))
				const uniqueIncidentIds = Arr.dedupe(
					Arr.filterMap(rows, (r) =>
						r.incidentId != null ? Result.succeed(r.incidentId) : Result.failVoid,
					),
				)

				const [allDestinations, allRules, allIncidents] = yield* Effect.all(
					[
						dbExecute((db) =>
							db.run(
								PG.from(AlertDestinations)
									.select()
									.where(($) => [$.id.in_(...uniqueDestinationIds)]),
							),
						),
						dbExecute((db) =>
							db.run(selectStoredAlertRules().where(($) => [$.id.in_(...uniqueRuleIds)])),
						),
						uniqueIncidentIds.length > 0
							? dbExecute((db) =>
									db.run(
										PG.from(AlertIncidents)
											.select()
											.where(($) => [$.id.in_(...uniqueIncidentIds)]),
									),
								)
							: Effect.succeed<ReadonlyArray<AlertIncidentRow>>([]),
					],
					{ concurrency: "unbounded" },
				)

				const destinationMap = new Map(Arr.map(allDestinations, (r) => [r.id, r]))
				const ruleMap = new Map(Arr.map(allRules, (r) => [r.id, r]))
				const incidentMap = new Map(Arr.map(allIncidents, (r) => [r.id, r]))
				// The ids came off the delivery row and were loaded by id alone, so a row
				// resolves only what its own org owns: anything else reads as missing.
				const ownedBy = <A extends { readonly orgId: OrgId }>(
					row: AlertDeliveryEventRow,
					found: A | undefined,
				): A | undefined => (found?.orgId === row.orgId ? found : undefined)
				const destinationFor = (row: AlertDeliveryEventRow) =>
					ownedBy(row, destinationMap.get(row.destinationId))
				const ruleFor = (row: AlertDeliveryEventRow) => ownedBy(row, ruleMap.get(row.ruleId))
				const incidentFor = (row: AlertDeliveryEventRow) =>
					row.incidentId === null ? undefined : ownedBy(row, incidentMap.get(row.incidentId))

				const processedCount = yield* Ref.make(0)
				const failureCount = yield* Ref.make(0)

				const processOneDelivery = Effect.fn("AlertsService.processOneDelivery")(function* (
					row: AlertDeliveryEventRow,
				) {
					// A fresh read, NOT the batch timestamp: rows run sequentially, so
					// by the time a later row is reached the batch time can be older
					// than DELIVERY_LEASE_TTL_MS — a lease dated from it would be born
					// expired and an overlapping tick could reclaim and re-send the
					// event while this worker is still delivering it.
					const claimTime = yield* now
					const claimed = yield* claimDeliveryEvent(row.id, claimTime)
					if (claimed.length === 0) return
					const leaseUntil = yield* Ref.make(claimTime + DELIVERY_LEASE_TTL_MS)
					yield* Effect.forkScoped(keepDeliveryLease(row.id, leaseUntil))

					yield* Ref.update(processedCount, (count) => count + 1)
					yield* Metric.update(AlertingMetrics.deliveriesAttemptedTotal, 1)

					const destinationRow = destinationFor(row)
					// On the span before anything can fail, so a delivery error issue
					// names the destination it was aimed at without a DB round-trip.
					yield* Effect.annotateCurrentSpan({
						"maple.delivery.destination_id": row.destinationId,
						...(destinationRow
							? { "maple.delivery.destination_type": destinationRow.type }
							: undefined),
					})
					if (!destinationRow) {
						yield* Ref.update(failureCount, (count) => count + 1)
						yield* Metric.update(AlertingMetrics.deliveriesFailedTotal, 1)
						yield* recordDeliveryFailure(row, claimTime, {
							message: "Destination not found",
							kind: "destination",
							retryable: false,
						})
						return
					}

					if (!destinationRow.enabled) {
						yield* Ref.update(failureCount, (count) => count + 1)
						yield* Metric.update(AlertingMetrics.deliveriesFailedTotal, 1)
						yield* recordDeliveryFailure(row, claimTime, {
							message: "Destination disabled",
							kind: "destination",
							retryable: false,
						})
						return
					}

					const payload = yield* parseDeliveryPayload(row.payloadJson)
					const hydrated = yield* hydrateDestination(destinationRow)
					const incidentRow: AlertIncidentRow | null = incidentFor(row) ?? null
					// A page whose incident has resolved would open an alert the resolve, already sent, can
					// no longer close; an escalation step also stops for an ack. A ticket is still worth
					// filing late, and its transport marks it resolved.
					const stale = yield* stalePages([row])
					const staleReason = stale.get(row.id)
					const filesLateTickets =
						destinationRow.type === "linear" &&
						!Predicate.hasProperty(row.payloadJson, "escalation")
					// The claim batch's incident can be a drain old: a late ticket is filed as resolved.
					const incidentStatusNow =
						staleReason !== undefined ? "resolved" : (incidentRow?.status ?? "resolved")
					if (staleReason !== undefined && !filesLateTickets) {
						yield* recordDeliveryFailure(row, claimTime, {
							message: staleReason,
							kind: "incident",
							retryable: false,
						})
						return
					}
					// An escalation since the click cleared the ack and paged again: acking now would silence
					// that page. Read now, not from the claim batch, so a just-committed escalation counts.
					const ackIncidentId = row.incidentId
					const isStaleAcknowledgement =
						row.eventType === "acknowledge" &&
						(ackIncidentId === null ||
							(yield* dbExecute((db) =>
								db.run(
									PG.from(AlertIncidents)
										.select("id")
										.where(($) => [
											$.orgId.eq(row.orgId),
											$.id.eq(ackIncidentId),
											$.status.eq("open"),
											$.acknowledgedAt.isNotNull(),
										])
										.limit(1),
								),
							)).length === 0)
					if (isStaleAcknowledgement) {
						yield* finalizeClaimedDelivery(row.id, claimTime, {
							status: "success",
							attemptedAt: claimTime,
							providerMessage: "Skipped: the incident is no longer acknowledged",
							providerReference: null,
							responseCode: null,
							errorMessage: null,
						})
						return
					}
					if (
						row.eventType === "resolve" &&
						incidentRow !== null &&
						(destinationRow.type === "pagerduty" || destinationRow.type === "incident-io") &&
						(yield* resolveClosesNewerPage(row, incidentRow))
					) {
						yield* finalizeClaimedDelivery(row.id, claimTime, {
							status: "success",
							attemptedAt: claimTime,
							providerMessage: `${SKIPPED_POST_PREFIX} a newer incident holds this alert at the provider`,
							providerReference: null,
							responseCode: null,
							errorMessage: null,
						})
						return
					}
					const ruleRow = ruleFor(row) ?? null
					const payloadRule = payload.rule
					const storedRule = ruleRow ? yield* decodeStoredAlertRuleMetadata(ruleRow) : null
					const groupKey = incidentRow?.groupKey ?? payloadRule?.groupKey ?? null
					const signalType = decodeAlertSignalTypeSync(
						incidentRow?.signalType ?? payloadRule?.signalType ?? "throughput",
					)

					const deliveryStart = yield* now
					const payloadJson = yield* encodeJson(row.payloadJson).pipe(
						Effect.mapError(
							(cause) =>
								new AlertDeliveryError({
									message: "Stored delivery payload could not be encoded",
									cause,
								}),
						),
					)
					const result = yield* dispatchDelivery(
						{
							deliveryKey: row.deliveryKey,
							destination: hydrated.row,
							publicConfig: hydrated.publicConfig,
							secretConfig: hydrated.secretConfig,
							ruleId: decodeAlertRuleIdSync(row.ruleId),
							ruleName: ruleRow?.name ?? payloadRule?.name ?? "Alert",
							groupKey,
							signalType,
							// The rule row is the only place the measured quantity is
							// named — the delivery payload carries just the query kind.
							signalDisplay: resolveSignalDisplay({
								signalType,
								queryBuilderDraft: storedRule?.queryBuilderDraft ?? null,
								rawQueryReducer: ruleRow?.reducer ?? null,
							}),
							// The severity the event was raised at, not where the incident
							// has moved since it was queued.
							severity: decodeAlertSeveritySync(
								payloadRule?.severity ?? incidentRow?.severity ?? "warning",
							),
							...(incidentRow !== null && incidentStatusNow === "open"
								? { incidentSeverity: decodeAlertSeveritySync(incidentRow.severity) }
								: undefined),
							...dispatchTierFields(
								payloadRule?.severities,
								payload.peakSeverity ?? null,
								incidentRow?.peakSeverity ?? incidentRow?.severity ?? null,
								ruleRow === null ? Option.none() : yield* storedRuleCondition(ruleRow),
							),
							comparator: decodeAlertComparatorSync(
								incidentRow?.comparator ?? payloadRule?.comparator ?? "gt",
							),
							threshold: incidentRow?.threshold ?? payloadRule?.threshold ?? 0,
							thresholdUpper:
								incidentRow?.thresholdUpper ?? payloadRule?.thresholdUpper ?? null,
							windowMinutes: ruleRow?.windowMinutes ?? payloadRule?.windowMinutes ?? 5,
							eventType: decodeAlertEventTypeSync(row.eventType),
							incidentId: row.incidentId ? decodeAlertIncidentIdSync(row.incidentId) : null,
							incidentStatus: decodeAlertIncidentStatusSync(incidentStatusNow),
							incidentAcknowledgedBy: incidentAcknowledgedBy(incidentRow),
							dedupeKey: incidentRow?.dedupeKey ?? String(payload.dedupeKey ?? row.deliveryKey),
							value: payload.observed?.value ?? null,
							sampleCount: payload.observed?.sampleCount ?? null,
							detail: payload.observed?.detail ?? null,
							groupLabel: payloadRule?.groupLabel ?? incidentRow?.groupLabel ?? null,
							template: payload.template ?? storedRule?.notificationTemplate ?? null,
							sparkline: payload.chart?.sparkline ?? null,
							chartUrl: payload.chart?.url ?? null,
							linkUrl: resolveNotificationLinkUrl(
								{
									serviceNames: storedRule?.serviceNames ?? [],
									groupBy: storedRule?.groupBy ?? null,
								},
								groupKey,
								incidentRow === null ? null : row.incidentId,
							),
							isRuleDeleted: ruleRow === null,
							sentAtMs: deliveryStart,
						},
						payloadJson,
						withinDeliveryLease(leaseUntil),
					)
					const deliveryEnd = yield* now
					yield* Metric.update(
						AlertingMetrics.deliveryAttemptDurationMs,
						deliveryEnd - deliveryStart,
					)
					yield* Metric.update(AlertingMetrics.deliveriesSucceededTotal, 1)

					// The page landed whatever happens to its claim or its own row, so this runs first. A
					// late ticket was already filed as resolved; any other page needs its all-clear.
					if (staleReason === undefined) {
						yield* resolveLatePage(row, deliveryEnd).pipe(
							Effect.retry({ times: 2 }),
							isolate("A page that landed after its incident resolved could not be resolved", {
								deliveryKey: row.deliveryKey,
							}),
						)
					}
					const held = yield* recordLandedDelivery(row, claimTime, {
						attemptedAt: claimTime,
						providerMessage: result.providerMessage,
						providerReference: result.providerReference,
						responseCode: result.responseCode,
						errorMessage: null,
					})
					if (!held) return

					yield* clearDestinationFailureStreak(row.destinationId, claimTime)

					if (
						destinationRow.type === "pagerduty" &&
						(row.eventType === "trigger" || row.eventType === "renotify")
					) {
						// The page is recorded as sent and nothing queues this again, so a transient
						// failure is retried here. It never fails the delivery: that would send the page again.
						yield* acknowledgeLatePage(row, claimTime).pipe(
							Effect.retry({ times: 2 }),
							isolate("A late page could not be acknowledged at the pager", {
								deliveryKey: row.deliveryKey,
							}),
						)
					}

					// An acknowledgement is not a notification: it must not restart the reminder clock.
					yield* recordIncidentDelivery(row, claimTime).pipe(
						isolate("A delivered notification could not be recorded on its incident", {
							deliveryKey: row.deliveryKey,
						}),
					)

					yield* Effect.logInfo("Alert delivery attempt succeeded").pipe(
						Effect.annotateLogs({
							workerId,
							deliveryKey: row.deliveryKey,
							attemptNumber: row.attemptNumber,
							destinationId: row.destinationId,
							responseCode: result.responseCode,
						}),
					)
				})

				const recoverDeliveryDefect = Effect.fnUntraced(function* (
					row: AlertDeliveryEventRow,
					defect: unknown,
				) {
					yield* Effect.logError("Alert delivery crashed").pipe(
						Effect.annotateLogs({
							deliveryKey: row.deliveryKey,
							attemptNumber: row.attemptNumber,
							cause: summarizeCause(Cause.die(defect)),
						}),
					)
					// Retried through the bounded attempts, since a crash may be transient
					// and nothing was sent. It is Maple's fault, so the destination's
					// failure streak is left alone. A row whose stored data cannot be
					// read fails its retry insert too, and so is not re-queued.
					yield* recordFailedAttempt(
						row,
						{
							message: "Internal error while delivering this notification",
							kind: "internal",
							retryable: true,
						},
						false,
					)
				})

				const recoverDeliveryFailure = (
					row: AlertDeliveryEventRow,
					error:
						| AlertValidationError
						| AlertDeliveryFailure
						| AlertPersistenceError
						| AlertDestinationStorageError
						| AlertRuleStoredConfigInvalidError,
					// False for all but one row of a digest: one refused post is one destination failure.
					countable = true,
				) => {
					const failure = toDeliveryAttemptFailure(error)
					// Only the provider's own refusal counts: a Maple fault (decryption,
					// stored config, validation, persistence) never disables a destination.
					return recordFailedAttempt(
						row,
						failure,
						countable && !failure.retryable && isAlertDeliveryFailure(error),
					)
				}

				/** The next attempt of `row`, failed at `failedAt`: its payload, event type and due time. */
				const prepareRetry = Effect.fnUntraced(function* (
					row: AlertDeliveryEventRow,
					failedAt: number,
				) {
					// Carry the original delivery payload through the retry. Empty
					// payloads here would force the next attempt to fall back on
					// rule-row defaults, losing observed value, sample count,
					// dedupe context, and links.
					const retryPayload = yield* parseDeliveryPayload(row.payloadJson).pipe(
						// Validate known fields, but retain the original object so additive
						// payload fields (including the CloudEvent) survive every retry.
						// An unreadable one still retries, on rule-row defaults, and says so.
						Effect.catch((error) =>
							Effect.logWarning(
								"Alert delivery retry payload unreadable, retrying without it",
							).pipe(
								Effect.annotateLogs({
									deliveryId: row.id,
									deliveryKey: row.deliveryKey,
									ruleId: row.ruleId,
									errorMessage: error.message,
								}),
								Effect.as({}),
							),
						),
					)
					// An all-clear whose rule went while it was on its way out still carries links
					// to what is gone; its retry points at the alerts list, as a kept one does.
					// A failed lookup keeps the links rather than losing the retry.
					const ruleStillThere =
						row.eventType !== "resolve"
							? null
							: yield* dbExecute((db) =>
									db.run(
										PG.from(AlertRules)
											.select("id")
											.where(($) => [$.orgId.eq(row.orgId), $.id.eq(row.ruleId)])
											.limit(1),
									),
								).pipe(Effect.orElseSucceed(() => null))
					const outlivedRule = ruleStillThere !== null && ruleStillThere.length === 0
					return {
						eventType: decodeAlertEventTypeSync(row.eventType),
						payload: outlivedRule
							? Option.getOrElse(relinkedToAlertsList(retryPayload), () => retryPayload)
							: retryPayload,
						scheduledAt: failedAt + (yield* computeRetryDelayMs(row.attemptNumber)),
					}
				})

				const recordFailedAttempt = Effect.fnUntraced(function* (
					row: AlertDeliveryEventRow,
					failure: DeliveryAttemptFailure,
					countsAgainstDestination: boolean,
				) {
					// Fresh for the same reason as the claim in `processOneDelivery`:
					// retry scheduling from the batch timestamp would date the backoff
					// from before this attempt even started.
					const failedAt = yield* now
					yield* Ref.update(failureCount, (count) => count + 1)
					yield* Metric.update(AlertingMetrics.deliveriesFailedTotal, 1)
					const willRetry = canRetryAlertDelivery(row.attemptNumber, failure.retryable)
					// Prepared before the write, so the failed mark and its retry commit together: a blip
					// between them used to leave the row terminal with no retry, losing the page.
					const retry = willRetry ? yield* Effect.exit(prepareRetry(row, failedAt)) : null
					const held = yield* dbExecute((db) =>
						db.transaction(
							Effect.gen(function* () {
								const finalized = yield* db.run(
									PG.update(AlertDeliveryEvents)
										.set({
											status: "failed",
											attemptedAt: failedAt,
											errorMessage: failure.message,
											claimedAt: null,
											claimExpiresAt: null,
											claimedBy: null,
											updatedAt: failedAt,
										})
										.where(($) => [
											$.id.eq(row.id),
											$.status.eq("processing"),
											$.claimedBy.eq(workerId),
										])
										.returning("id"),
								)
								if (finalized.length === 0) return false
								if (retry !== null && Exit.isSuccess(retry)) {
									yield* insertDeliveryEventRecord(
										db,
										row.orgId,
										row.incidentId,
										row.ruleId,
										row.destinationId,
										retry.value.eventType,
										retry.value.payload,
										retry.value.scheduledAt,
										row.deliveryKey,
										row.attemptNumber + 1,
									)
								}
								return true
							}),
						),
					)
					// Another worker reclaimed the row and owns its retry; queueing one here would send it again.
					if (!held) {
						yield* Effect.annotateCurrentSpan("maple.delivery.claim_lost", true)
						return
					}
					if (retry !== null && Exit.isFailure(retry)) {
						yield* Effect.logError("Alert delivery retry could not be prepared").pipe(
							Effect.annotateLogs({
								deliveryKey: row.deliveryKey,
								attemptNumber: row.attemptNumber,
								cause: summarizeCause(retry.cause),
							}),
						)
					}

					// A terminal failure is never retried for this delivery, so without
					// this the destination would keep receiving (and losing) every
					// future incident.
					if (countsAgainstDestination) {
						yield* noteTerminalDestinationFailure(
							row,
							destinationFor(row)?.type ?? null,
							failedAt,
							failure,
						)
					}

					yield* Effect.logWarning("Alert delivery attempt failed").pipe(
						Effect.annotateLogs({
							workerId,
							deliveryKey: row.deliveryKey,
							attemptNumber: row.attemptNumber,
							destinationId: row.destinationId,
							failureKind: failure.kind,
							errorMessage: failure.message,
							willRetry,
						}),
					)
				})

				const digestItem = Effect.fnUntraced(function* (row: AlertDeliveryEventRow) {
					const incident = incidentFor(row) ?? null
					const ruleRow = ruleFor(row) ?? null
					// Best effort per line: one unreadable payload must not sink the whole digest.
					const parsedPayload = yield* Effect.option(parseDeliveryPayload(row.payloadJson))
					const payloadRule = Option.getOrUndefined(parsedPayload)?.rule
					const storedRule =
						ruleRow === null
							? null
							: yield* Effect.option(decodeStoredAlertRuleMetadata(ruleRow)).pipe(
									Effect.map(Option.getOrNull),
								)
					const groupKey = incident?.groupKey ?? payloadRule?.groupKey ?? null
					const signalType = ruleRow?.signalType ?? incident?.signalType ?? payloadRule?.signalType
					return {
						ruleName: ruleRow?.name ?? payloadRule?.name ?? "Alert",
						eventType: row.eventType,
						severity: decodeAlertSeveritySync(
							incident?.severity ?? payloadRule?.severity ?? "warning",
						),
						groupKey,
						groupLabel: payloadRule?.groupLabel ?? incident?.groupLabel ?? null,
						...(signalType === undefined ? undefined : { signalType }),
						linkUrl: resolveNotificationLinkUrl(
							{
								serviceNames: storedRule?.serviceNames ?? [],
								groupBy: storedRule?.groupBy ?? null,
							},
							groupKey,
							incident === null ? null : row.incidentId,
						),
					} satisfies ChatDigestItem
				})

				// One chat message for a burst to one destination; each row still finalizes on its own.
				const processChatDigest = Effect.fn("AlertsService.processChatDigest")(function* (
					destinationRow: AlertDestinationRow,
					group: ReadonlyArray<AlertDeliveryEventRow>,
				) {
					const claimTime = yield* now
					const claimed = (yield* Effect.forEach(group, (row) =>
						claimDeliveryEvent(row.id, claimTime).pipe(
							Effect.map((ids) => (ids.length > 0 ? [row] : [])),
						),
					)).flat()
					if (claimed.length === 0) return
					// Pages in the digest go out only for incidents still open, and steps only while unacknowledged.
					const staleSteps = yield* stalePages(claimed)
					yield* Effect.forEach(
						Arr.filter(claimed, (row) => staleSteps.has(row.id)),
						(row) =>
							recordDeliveryFailure(row, claimTime, {
								message: staleSteps.get(row.id) ?? "Not sent",
								kind: "incident",
								retryable: false,
							}),
						{ discard: true },
					)
					const sendable = Arr.filter(claimed, (row) => !staleSteps.has(row.id))
					if (sendable.length === 0) return
					yield* Ref.update(processedCount, (count) => count + sendable.length)
					yield* Metric.update(AlertingMetrics.deliveriesAttemptedTotal, sendable.length)
					yield* Effect.annotateCurrentSpan({
						"maple.delivery.destination_id": destinationRow.id,
						"maple.delivery.destination_type": "chat",
						"maple.delivery.digest_size": sendable.length,
					})
					yield* Effect.gen(function* () {
						const hydrated = yield* hydrateDestination(destinationRow)
						const config = hydrated.secretConfig
						if (config.type !== "chat")
							return yield* new AlertValidationError({
								message: "Chat destination has a non-chat config",
								details: [],
							})
						const items = yield* Effect.forEach(sendable, digestItem)
						const posted = yield* chatAlertPoster.post({
							orgId: destinationRow.orgId,
							workspaceId: config.workspaceId,
							channelId: config.channelId,
							blocks: buildChatDigestBlocks(items, composeLinkUrl(null), claimTime),
						})
						return { posted, channelName: config.channelName }
					}).pipe(
						Effect.matchEffect({
							onFailure: (error) =>
								Effect.forEach(
									sendable,
									(row, index) =>
										recoverDeliveryFailure(row, error, index === 0).pipe(
											isolate("Alert delivery recovery failed", {
												deliveryKey: row.deliveryKey,
											}),
										),
									{ discard: true },
								),
							onSuccess: ({ posted, channelName }) =>
								finalizeDigest(destinationRow, sendable, claimTime, {
									providerMessage:
										posted.messageId === null
											? `${SKIPPED_POST_PREFIX} alert notifications are off for this ${posted.connectorName} workspace`
											: `Delivered to ${posted.connectorName} #${channelName} in a digest of ${sendable.length}`,
									providerReference: posted.messageId,
									posted: posted.messageId !== null,
								}),
						}),
						Effect.catchDefect((defect) =>
							Effect.forEach(
								sendable,
								(row) =>
									recoverDeliveryDefect(row, defect).pipe(
										isolate("Alert delivery recovery failed", {
											deliveryKey: row.deliveryKey,
										}),
									),
								{ discard: true },
							),
						),
					)
				})

				const finalizeDigest = Effect.fnUntraced(function* (
					destinationRow: AlertDestinationRow,
					claimed: ReadonlyArray<AlertDeliveryEventRow>,
					claimTime: number,
					result: {
						readonly providerMessage: string
						readonly providerReference: string | null
						readonly posted: boolean
					},
				) {
					yield* Metric.update(AlertingMetrics.deliveriesSucceededTotal, claimed.length)
					const landedAt = yield* now
					// Before any row is finalized, so a failed write cannot strand a later row's all-clear.
					// A digest the workspace skipped reached nobody and needs none.
					if (result.posted)
						yield* Effect.forEach(
							claimed,
							(row) =>
								resolveLatePage(row, landedAt).pipe(
									Effect.retry({ times: 2 }),
									isolate(
										"A page that landed after its incident resolved could not be resolved",
										{ deliveryKey: row.deliveryKey },
									),
								),
							{ discard: true },
						)
					yield* Effect.forEach(
						claimed,
						(row) =>
							Effect.gen(function* () {
								const held = yield* recordLandedDelivery(row, claimTime, {
									attemptedAt: claimTime,
									providerMessage: result.providerMessage,
									providerReference: result.providerReference,
									responseCode: null,
									errorMessage: null,
								})
								if (held) {
									yield* recordIncidentDelivery(row, claimTime).pipe(
										isolate(
											"A delivered notification could not be recorded on its incident",
											{
												deliveryKey: row.deliveryKey,
											},
										),
									)
								}
							}),
						{ discard: true },
					)
					yield* clearDestinationFailureStreak(destinationRow.id, claimTime)
				})

				// Bursts of more than CHAT_DIGEST_THRESHOLD for one enabled chat destination.
				const digestGroups = Arr.filter(
					Record.values(
						Arr.groupBy(
							Arr.filter(
								rows,
								(row) =>
									row.eventType !== "test" &&
									destinationFor(row)?.type === "chat" &&
									destinationFor(row)?.enabled === true,
							),
							(row) => row.destinationId,
						),
					),
					(group) => group.length > CHAT_DIGEST_THRESHOLD,
				)
				// Each row maps to its digest; the digest goes out where its first row sits in batch order.
				const digestOf = new Map(
					Arr.flatMap(digestGroups, (group) => Arr.map(group, (row) => [row.id, group] as const)),
				)

				const deliverRow = (row: AlertDeliveryEventRow) => {
					const group = digestOf.get(row.id)
					if (group !== undefined) {
						const destinationRow = destinationFor(row)
						return group[0].id !== row.id || destinationRow === undefined
							? Effect.void
							: processChatDigest(destinationRow, group).pipe(
									isolate("Alert digest delivery failed", {
										destinationId: destinationRow.id,
									}),
								)
					}
					return processOneDelivery(row).pipe(
						// Ends the lease renewal with the delivery.
						Effect.scoped,
						Effect.catch((error) => recoverDeliveryFailure(row, error)),
						// A crash finalizes the row, so it cannot be re-claimed first on
						// every tick and stall the queue behind it.
						Effect.catchDefect((defect) => recoverDeliveryDefect(row, defect)),
						isolate("Alert delivery recovery failed", { deliveryKey: row.deliveryKey }),
					)
				}

				// Serial within a destination (its failure streak and ordering), parallel
				// across them, so one dead webhook costs its own rows and not every org's.
				// The budget is checked per row: a row past it is left unclaimed for the
				// next tick rather than started.
				yield* Effect.forEach(
					Record.values(Arr.groupBy(rows, (row) => row.destinationId)),
					(destinationRows) =>
						Effect.forEach(
							destinationRows,
							(row) =>
								Effect.flatMap(now, (time) =>
									time < deadline ? deliverRow(row) : Effect.void,
								),
							{ discard: true },
						),
					{ concurrency: DELIVERY_DESTINATION_CONCURRENCY, discard: true },
				)

				return {
					claimedCount: rows.length,
					processedCount: yield* Ref.get(processedCount),
					failureCount: yield* Ref.get(failureCount),
				}
			})

			// Batches until the queue is drained or the budget is spent, so a burst
			// larger than one batch does not build a backlog across ticks.
			const processQueuedDeliveries = Effect.fn("AlertsService.processQueuedDeliveries")(function* () {
				const deadline = (yield* now) + DELIVERY_DRAIN_BUDGET_MS
				const totals = yield* Ref.make({ processedCount: 0, failureCount: 0 })
				yield* processDeliveryBatch(deadline).pipe(
					Effect.tap((batch) =>
						Ref.update(totals, (sum) => ({
							processedCount: sum.processedCount + batch.processedCount,
							failureCount: sum.failureCount + batch.failureCount,
						})),
					),
					Effect.zipWith(
						now,
						(batch, time) => batch.claimedCount === DELIVERY_DRAIN_LIMIT && time < deadline,
					),
					Effect.repeat({ while: (more) => more }),
				)
				return yield* Ref.get(totals)
			})

			// Investigation starts the rule loop queued, run once every rule's claim-fenced
			// writes are done and the claims are released, so a slow model call holds no
			// claim. None is dropped: incidents open once, so a skipped start never retries.
			const startPendingTriages = Effect.fn("AlertsService.startPendingTriages")(function* (
				pending: ReadonlyArray<MaybeEnqueueTriageInput>,
			) {
				yield* Effect.annotateCurrentSpan("maple.alerting.triages_pending", pending.length)
				// The starter's per-org admission lock keeps the daily quota exact under concurrency.
				yield* Effect.forEach(
					pending,
					(triage) =>
						maybeEnqueueTriage(triage).pipe(
							Effect.provideService(Database, database),
							Effect.provideService(InvestigationStarter, starter),
						),
					{ concurrency: TRIAGE_START_CONCURRENCY, discard: true },
				)
			})

			const processEvaluation = Effect.fn("AlertsService.processEvaluation")(function* (
				row: StoredAlertRuleRow,
				storedRule: NormalizedRule,
				evaluation: EvaluatedRule,
				groupKey: string,
				timestamp: number,
				pendingChecks: Ref.Ref<Chunk.Chunk<AlertChecksRow>>,
				issueBudget: Ref.Ref<number>,
				pendingTriages: Ref.Ref<Chunk.Chunk<MaybeEnqueueTriageInput>>,
				pushBudget: IncidentPushBudget,
				prefetch: TickPrefetch,
				stateWrites: RuleStateWrites,
				windowEndMs: number,
			) {
				// The incident and its notifications name the threshold this check was judged against.
				const normalized = withTierThresholds(storedRule, evaluation.tierThresholds)
				// `timestamp` is the tick's claim on the rule. The claim can expire while
				// this runs (slow notification enrichment, a late warehouse result), so
				// every state and incident write goes through `writeUnderClaim`: once a
				// later tick re-claims the rule, the next write fails with
				// AlertRuleClaimLostError and the rest of the rule is left to that tick.
				// Slow notification reads happen before or after a write, never inside it.
				const claim: RuleClaim = {
					ruleId: row.id,
					claimedAt: timestamp,
					ruleUpdatedAt: row.updatedAt,
				}
				const evaluateTransition = Effect.fnUntraced(function* () {
					// Both reads come from the tick-head prefetch rather than a query per
					// group. Safe because this function is the only writer of either key
					// and runs at most once per key per tick — see `loadTickPrefetch`.
					const state = prefetch.stateFor(row.orgId, row.id, groupKey)

					// The open incident for this group, via the unique
					// (orgId, ruleId, status, groupKey) combination. Composite group
					// keys make serviceName ambiguous, so groupKey is authoritative.
					const openIncident = prefetch.openIncidentFor(row.orgId, row.id, groupKey)
					// A rule a live flow reads opens no incident: its episodes start flow runs. A shadow
					// flow only watches: the rule alerts as before and its episodes start shadow runs.
					const flows = prefetch.flowsFor(row.orgId, row.id)
					const routedFlows = Arr.filter(flows, (flow) => flow.mode === "live")
					const shadowFlows = Arr.filter(flows, (flow) => flow.mode === "shadow")

					// Default for check-history ingest: carry open-incident linkage (if any),
					// transition remains "none" unless a branch below overrides it.
					const carriedIncidentId = openIncident?.id ?? null

					// `alert_rule_states` is Electric-synced: every write advances the shape
					// log and wakes every connected client's live long-poll. Unchanged-state
					// ticks therefore skip the upsert entirely, refreshing lastEvaluatedAt at
					// most every STATE_HEARTBEAT_MS. The equality gate deliberately ignores
					// lastValue/lastSampleCount — they float every tick for real metrics and
					// nothing downstream reads their freshness (the web client and listRules
					// consume only lastError + lastEvaluatedAt from this table); they catch up
					// on every transition/heartbeat write.
					const upsertState = (
						fields: {
							consecutiveBreaches: number
							consecutiveHealthy: number
							historyJson: ReadonlyArray<number>
							lastStatus: string
							lastValue: number | null
							lastSampleCount: number
						},
						deferred: boolean,
					) => {
						const unchanged =
							state != null &&
							state.consecutiveBreaches === fields.consecutiveBreaches &&
							state.consecutiveHealthy === fields.consecutiveHealthy &&
							state.historyJson !== null &&
							state.historyJson.length === fields.historyJson.length &&
							Arr.every(
								state.historyJson,
								(code, index) => code === fields.historyJson[index],
							) &&
							state.lastStatus === fields.lastStatus &&
							state.lastError == null &&
							state.lastEvaluatedAt != null &&
							timestamp - state.lastEvaluatedAt < STATE_HEARTBEAT_MS
						if (unchanged) return Effect.void
						const stateRow: AlertRuleStateRow = {
							orgId: row.orgId,
							ruleId: row.id,
							groupKey,
							...fields,
							lastEvaluatedAt: timestamp,
							lastError: null,
							lastErrorKind: null,
							// Kept by the upserts below, which never set them; flow routing writes them.
							signalSince: state?.signalSince ?? null,
							signalSeverity: state?.signalSeverity ?? null,
							updatedAt: timestamp,
						}
						if (deferred)
							return Ref.update(stateWrites, (buffer) => ({
								...buffer,
								rows: HashMap.set(buffer.rows, groupKey, stateRow),
							}))
						return writeUnderClaim(claim, (db) =>
							db.run(
								PG.insertInto(AlertRuleStates)
									.values(stateRow)
									.onConflictDoUpdate({
										target: ["orgId", "ruleId", "groupKey"],
										set: {
											...fields,
											lastEvaluatedAt: timestamp,
											lastError: null,
											lastErrorKind: null,
											updatedAt: timestamp,
										},
									}),
							),
						)
					}

					const lifecycleInput: AlertLifecycleInput = {
						policy: {
							consecutiveBreachesRequired: normalized.consecutiveBreachesRequired,
							breachWindow: normalized.breachesOutOf ?? normalized.consecutiveBreachesRequired,
							consecutiveHealthyRequired: normalized.consecutiveHealthyRequired,
							renotifyIntervalMinutes: reminderMinutesFor(normalized, groupKey),
							severities: Arr.map(normalized.thresholds, (tier) => tier.severity),
						},
						evaluation,
						state:
							state == null
								? null
								: {
										consecutiveBreaches: state.consecutiveBreaches,
										consecutiveHealthy: state.consecutiveHealthy,
										history: state.historyJson,
									},
						openIncident:
							openIncident == null
								? routedFlows.length > 0
									? virtualSignalIncident(
											state,
											decodeAlertSeveritySync,
											normalized.severity,
										)
									: null
								: {
										severity: decodeAlertSeveritySync(openIncident.severity),
										firstTriggeredAtMs: openIncident.firstTriggeredAt,
										lastNotifiedAtMs: openIncident.lastNotifiedAt,
										acknowledged: openIncident.acknowledgedAt !== null,
										lastDeliveredEventType:
											openIncident.lastDeliveredEventType == null
												? null
												: decodeAlertEventTypeSync(
														openIncident.lastDeliveredEventType,
													),
									},
						nowMs: timestamp,
					}

					let lifecycle = yield* planAlertLifecycle(lifecycleInput)
					// Persist the counter/state decision before follow-up adapter work, as
					// before extraction. A failed flap-history or liveness query must not
					// discard an evaluation that already completed successfully.
					// A group with no incident or hold work only changes its state row,
					// so that row joins the rule's batched upsert. Any other group still
					// writes it inline, before its incident write, as before.
					yield* upsertState(
						{
							consecutiveBreaches: lifecycle.state.consecutiveBreaches,
							consecutiveHealthy: lifecycle.state.consecutiveHealthy,
							historyJson: lifecycle.state.history,
							lastStatus: evaluation.status,
							lastValue: evaluation.value,
							lastSampleCount: evaluation.sampleCount,
						},
						lifecycle.transition === "none" && lifecycle.hold === null,
					)

					const groupBy = normalized.groupBy ?? []
					const episodeLabels: Readonly<Record<string, string>> =
						groupBy.length === 1 && groupBy[0] !== undefined ? { [groupBy[0]]: groupKey } : {}
					const routedResult = {
						transition: "none" as const,
						incidentId: null,
						openedIncidentId: null,
						consecutiveBreaches: lifecycle.state.consecutiveBreaches,
						consecutiveHealthy: lifecycle.state.consecutiveHealthy,
						severity: lifecycle.severity,
					}

					// Someone resolved this group's incident by hand while it still breached: it opens
					// nothing (no incident, no flow episode) until a check that is well, or reads nothing, lifts that.
					const holdsQuiet = Effect.gen(function* () {
						const quietIds =
							openIncident == null ? prefetch.quietFor(row.orgId, row.id, groupKey) : []
						if (!Arr.isReadonlyArrayNonEmpty(quietIds)) return false
						if (endsQuiet(evaluation)) {
							yield* writeUnderClaim(claim, (db) =>
								db.run(
									PG.update(AlertIncidents)
										.set({ quietSince: null })
										.where(($) => [$.orgId.eq(row.orgId), $.id.in_(...quietIds)]),
								),
							)
							return false
						}
						if (lifecycle.transition !== "opened") return false
						yield* Effect.annotateCurrentSpan("maple.alert.quiet_after_manual_resolve", true)
						return true
					})

					// A live flow took a rule whose own incident is still open (a shadow flow switched to
					// live, or a flow saved mid-breach): the rule's incident ends and the flow's runs take
					// its episode from the start. The next tick sees a routed group.
					if (Arr.isReadonlyArrayNonEmpty(routedFlows) && openIncident != null) {
						yield* Effect.annotateCurrentSpan({ "maple.alert_flow.handover": true })
						yield* closeIncident(row.orgId, openIncident.id, {
							actor: null,
							note: `Handed to alert flow ${Arr.join(
								Arr.map(routedFlows, (flow) => flow.name),
								", ",
							)}`,
						}).pipe(
							Effect.catchTags({
								"@maple/http/errors/AlertIncidentResolvedError": () => Effect.void,
								"@maple/http/errors/AlertIncidentNotFoundError": () => Effect.void,
							}),
						)
						// A group the rule has already resolved (by its own hysteresis) hands over nothing:
						// its next breach starts a run. One healthy check still holds the episode.
						if (lifecycle.transition !== "resolved")
							yield* writeUnderClaim(claim, (db) =>
								openSignalEpisode(
									db,
									{
										orgId: row.orgId,
										ruleId: row.id,
										groupKey,
										severity: decodeAlertSeveritySync(openIncident.severity),
										value: evaluation.value,
										labels: episodeLabels,
										nowMs: openIncident.firstTriggeredAt,
									},
									flows,
									() => decodeAlertFlowRunIdSync(makeUuid()),
								),
							)
						return routedResult
					}

					if (Arr.isReadonlyArrayNonEmpty(routedFlows) && openIncident == null) {
						const episode: SignalEpisode = {
							orgId: row.orgId,
							ruleId: row.id,
							groupKey,
							severity: lifecycle.severity ?? normalized.severity,
							value: evaluation.value,
							labels: episodeLabels,
							nowMs: timestamp,
						}
						yield* Effect.annotateCurrentSpan({
							"maple.alert_flow.routed": true,
							"maple.alert_flow.signal_transition": lifecycle.transition,
						})
						if (yield* holdsQuiet) return routedResult
						if (lifecycle.transition === "opened")
							yield* writeUnderClaim(claim, (db) =>
								openSignalEpisode(db, episode, flows, () =>
									decodeAlertFlowRunIdSync(makeUuid()),
								),
							)
						else if (
							lifecycle.transition === "escalated" ||
							lifecycle.transition === "deescalated"
						)
							yield* writeUnderClaim(claim, (db) => setSignalSeverity(db, episode))
						else if (lifecycle.transition === "resolved")
							yield* writeUnderClaim(claim, (db) => closeSignalEpisode(db, episode))
						else if (lifecycle.hold === "missing_telemetry" && state?.signalSince != null) {
							// The group read no data: end the episode only if telemetry it needs still flows.
							const ended = yield* signalEpisodeQuietEnded(
								row.orgId,
								normalized,
								groupKey,
								state.signalSince,
								timestamp,
							)
							if (ended) yield* writeUnderClaim(claim, (db) => closeSignalEpisode(db, episode))
						}
						return routedResult
					}

					// Shadow flows watch the rule's own episodes, which go on to alert below.
					if (Arr.isReadonlyArrayNonEmpty(shadowFlows)) {
						const episode: SignalEpisode = {
							orgId: row.orgId,
							ruleId: row.id,
							groupKey,
							severity: lifecycle.severity ?? normalized.severity,
							value: evaluation.value,
							labels: episodeLabels,
							nowMs: timestamp,
						}
						// A shadow flow only watches: a failed write of its own must not stop the rule's alert below.
						yield* Effect.gen(function* () {
							if (lifecycle.transition === "opened")
								yield* writeUnderClaim(claim, (db) =>
									openSignalEpisode(db, episode, shadowFlows, () =>
										decodeAlertFlowRunIdSync(makeUuid()),
									),
								)
							else if (
								lifecycle.transition === "escalated" ||
								lifecycle.transition === "deescalated"
							)
								yield* writeUnderClaim(claim, (db) => setSignalSeverity(db, episode))
							else if (lifecycle.transition === "resolved")
								yield* writeUnderClaim(claim, (db) => closeSignalEpisode(db, episode))
							// A shadow flow saved while the rule's incident was already open watches that
							// episode from its start, as a live flow taking it over would.
							else if (openIncident != null && state?.signalSince == null)
								yield* writeUnderClaim(claim, (db) =>
									openSignalEpisode(
										db,
										{
											...episode,
											severity: decodeAlertSeveritySync(openIncident.severity),
											nowMs: openIncident.firstTriggeredAt,
										},
										shadowFlows,
										() => decodeAlertFlowRunIdSync(makeUuid()),
									),
								)
						}).pipe(
							Effect.catchIf(
								(error) => !Schema.is(AlertRuleClaimLostError)(error),
								(error) =>
									Effect.annotateCurrentSpan({
										"maple.alert_flow.shadow_write_failed": true,
									}).pipe(
										Effect.andThen(Effect.logWarning("Shadow flow episode write failed")),
										Effect.annotateLogs({
											orgId: row.orgId,
											"maple.alert.rule_id": row.id,
											"error.message": error.message,
										}),
									),
							),
						)
					}

					if (yield* holdsQuiet)
						return {
							transition: "none" as const,
							incidentId: null,
							openedIncidentId: null,
							consecutiveBreaches: lifecycle.state.consecutiveBreaches,
							consecutiveHealthy: lifecycle.state.consecutiveHealthy,
							severity: lifecycle.severity,
						}

					// Ask the persistence adapter for flap history only when the pure core
					// has decided that a new incident is otherwise ready to open.
					if (lifecycle.transition === "opened") {
						// A budget's incident from an earlier period is no flap of this one's: its
						// resolve must not mute the new period's trigger.
						const flapsSince =
							normalized.costBudget === null
								? 0
								: costBudgetPeriodWindow(normalized.costBudget.period, timestamp).startMs
						const priorNotified =
							(yield* dbExecute((db) =>
								db.run(
									PG.from(AlertIncidents)
										.select("id", "lastNotifiedAt", "severity", "peakSeverity")
										.where(($) => [
											$.orgId.eq(row.orgId),
											$.ruleId.eq(row.id),
											$.groupKey.eq(groupKey),
											$.status.eq("resolved"),
											$.firstTriggeredAt.gte(flapsSince),
											$.lastNotifiedAt.isNotNull(),
											$.lastNotifiedAt.gte(
												timestamp -
													flapWindowMinutesFor(normalized, groupKey) * 60_000,
											),
										])
										.orderBy(["lastNotifiedAt", "desc"])
										.limit(1),
								),
							))[0] ?? null
						// An earlier incident that reached nobody (every page failed or was dropped, or it
						// queued none) told nobody: its all-clear is no reason to open this one quietly.
						const priorPages =
							priorNotified === null
								? []
								: yield* dbExecute((db) =>
										db.run(
											PG.from(AlertDeliveryEvents)
												.select("status", "providerMessage")
												.where(($) => [
													$.orgId.eq(row.orgId),
													$.incidentId.eq(priorNotified.id),
													$.eventType.in_("trigger", "renotify"),
												]),
										),
									)
						// A chat post skipped because the workspace has notifications off is stored as a
						// success with nothing posted: nobody heard that one either.
						const isUnheard = !Arr.some(
							priorPages,
							(page) =>
								page.status === "success" &&
								!Str.startsWith(SKIPPED_POST_PREFIX)(page.providerMessage ?? ""),
						)
						// A chain that pages people leaves no delivery row: its pages are read too.
						const priorPeoplePaged =
							priorNotified === null || !isUnheard
								? []
								: yield* dbExecute((db) =>
										db.run(
											PG.from(AlertMemberNotifications)
												.select("id")
												.where(($) => [
													$.orgId.eq(row.orgId),
													$.incidentId.eq(priorNotified.id),
													$.status.eq("sent"),
												])
												.limit(1),
										),
									)
						const neverPaged = isUnheard && priorPeoplePaged.length === 0
						lifecycle = yield* planAlertLifecycle({
							...lifecycleInput,
							flapWindowMinutes: flapWindowMinutesFor(normalized, groupKey),
							previousNotificationAtMs: neverPaged
								? null
								: (priorNotified?.lastNotifiedAt ?? null),
							previousNotificationSeverity:
								priorNotified === null
									? null
									: decodeAlertSeveritySync(
											priorNotified.peakSeverity ?? priorNotified.severity,
										),
						})
					}

					// The core requests a liveness decision for an empty skipped window
					// or a synthesized healthy value. The host owns the durable hold
					// clock and reason-specific ceilings.
					let resolveEvaluation = evaluation
					let heldForMs = openIncident?.heldSince == null ? 0 : timestamp - openIncident.heldSince
					if (lifecycle.hold === "missing_telemetry" && openIncident != null) {
						const liveness = yield* telemetryStillFlowing(
							row.orgId,
							normalized,
							openIncident.firstTriggeredAt,
							timestamp,
							livenessServicesForIncident(normalized, groupKey),
						)
						const gate = decideLivenessGate(
							openIncident,
							liveness,
							livenessWindowMinutes(normalized),
							timestamp,
						)
						if (gate.kind === "hold") {
							yield* recordHold(openIncident, gate, liveness, timestamp, claim)
						} else {
							heldForMs = gate.heldForMs
							resolveEvaluation =
								evaluation.skipReason === "no_data"
									? makeSyntheticResolveEvaluation(
											normalized,
											gate.reason ??
												"Auto-resolved: no data for this group while telemetry kept flowing",
										)
									: gate.reason === null
										? evaluation
										: { ...evaluation, reason: gate.reason }
							lifecycle = yield* planAlertLifecycle({
								...lifecycleInput,
								allowNoDataResolution: true,
							})
						}
					}

					if (lifecycle.transition === "opened") {
						const incidentId = decodeAlertIncidentIdSync(makeUuid())
						const inheritedNotificationAt = lifecycle.inheritedNotificationAtMs ?? null
						const openedRule = ruleAtSeverity(
							normalized,
							lifecycle.severity ?? normalized.severity,
						)
						// An anomaly rule's incident links the anomaly it observed and shares its issue.
						const anomalyLink = evaluation.anomaly ?? null
						const labels = anomalyLink === null ? null : anomalyIncidentLabels(anomalyLink)
						const announces =
							lifecycle.notificationSuppression !== "flapping" &&
							lifecycle.eventType === "trigger"
						const silence = announces
							? yield* findActiveSilence(row.orgId, openedRule, groupKey, labels, timestamp)
							: null
						const incident: AlertIncidentRow = {
							id: incidentId,
							orgId: row.orgId,
							ruleId: row.id,
							incidentKey: incidentId,
							ruleName: row.name,
							groupKey,
							signalType: normalized.signalType,
							severity: openedRule.severity,
							peakSeverity: openedRule.severity,
							status: "open",
							comparator: normalized.comparator,
							threshold: openedRule.threshold,
							thresholdUpper: openedRule.thresholdUpper,
							firstTriggeredAt: timestamp,
							lastTriggeredAt: timestamp,
							resolvedAt: null,
							lastObservedValue: evaluation.value,
							lastSampleCount: evaluation.sampleCount,
							lastEvaluatedAt: timestamp,
							dedupeKey: `${row.orgId}:${row.id}:${groupKey}`,
							lastDeliveredEventType: null,
							lastNotifiedAt: inheritedNotificationAt,
							holdReason: null,
							heldSince: null,
							...clearedAcknowledgement,
							firstAcknowledgedAt: null,
							quietSince: null,
							errorIssueId: anomalyLink?.errorIssueId ?? null,
							anomalyIncidentId: anomalyLink?.anomalyIncidentId ?? null,
							groupLabel: anomalyLink?.groupLabel ?? evaluation.groupLabel ?? null,
							labelsJson: labels,
							silenceId: silence?.id ?? null,
							silencedAt: silence === null ? null : timestamp,
							flowId: null,
							flowRunId: null,
							createdAt: timestamp,
							updatedAt: timestamp,
						}

						// The trigger's delivery rows commit with the incident. Queued after
						// it, a failure in between left an open incident that never paged:
						// the next tick sees it open and plans `continued`. Prepared first so
						// the slow reads stay outside the claim lock; a failure here leaves
						// nothing open, and the next tick opens it again.
						const prepared = announces
							? yield* prepareIncidentNotification(
									row.orgId,
									openedRule,
									incident,
									evaluation,
									"trigger",
									timestamp,
									silence?.id ?? null,
									escalationChainFor(normalized.thresholds, openedRule.severity) !== null,
								)
							: null
						const deliveries = prepared?.deliveries ?? []
						// A flap-suppressed open still starts the chain, past its first step: the incident
						// it re-opens already paged step 1, and the later steps must still follow.
						const flapped = lifecycle.notificationSuppression === "flapping"
						const escalation =
							announces || flapped
								? yield* prepareEscalationStart(
										escalationChainTierFor(normalized.thresholds, openedRule.severity),
										row.orgId,
										normalized,
										openedRule.severity,
										incident,
										evaluation,
										timestamp,
										prepared,
									)
								: null

						// `alert_incidents_rule_open_group_idx` allows one open incident per
						// (org, rule, group). `writeUnderClaim` stops a tick whose claim
						// expired; this is the backstop for the tick that re-claimed it,
						// whose tick-head prefetch can predate the open. The loser lands
						// here and must not notify.
						const inserted = yield* writeUnderClaim(claim, (db) =>
							db
								.run(
									PG.insertInto(AlertIncidents)
										.values(incident)
										.onConflictDoNothing()
										.returning("id"),
								)
								.pipe(
									Effect.tap((rows) =>
										rows.length === 0
											? Effect.void
											: Effect.andThen(
													insertIncidentDeliveries(db, deliveries),
													escalation === null
														? Effect.void
														: startEscalationRun(db, {
																id: decodeAlertEscalationRunIdSync(
																	makeUuid(),
																),
																orgId: row.orgId,
																incidentId,
																...escalation,
																nowMs: timestamp,
																firstStepSent: flapped,
															}),
												),
									),
								),
						)
						if (inserted.length === 0) {
							yield* Effect.logWarning(
								"Skipped duplicate incident open: another worker won the race",
							).pipe(Effect.annotateLogs({ ruleId: row.id, groupKey }))
							return {
								transition: "none" as const,
								incidentId: carriedIncidentId,
								openedIncidentId: null,
								consecutiveBreaches: lifecycle.state.consecutiveBreaches,
								consecutiveHealthy: lifecycle.state.consecutiveHealthy,
								severity: lifecycle.severity,
							}
						}
						// Only an outage reaches a status page: a warning (an expiring certificate) stays internal.
						yield* syncStatusPages(
							openedRule.severity === "critical" ? normalized.signalType : null,
							{ orgId: row.orgId, alertIncidentId: incidentId },
							(db) =>
								openForAlertIncident(db, {
									orgId: row.orgId,
									ruleId: row.id,
									alertIncidentId: incidentId,
									at: timestamp,
								}),
						)
						if (lifecycle.notificationSuppression === "flapping") {
							yield* Effect.logInfo("Skipping trigger notification for flapping incident").pipe(
								Effect.annotateLogs({
									ruleId: row.id,
									incidentId,
									groupKey,
									priorNotifiedAt:
										inheritedNotificationAt === null
											? undefined
											: DateTime.formatIso(
													DateTime.makeUnsafe(inheritedNotificationAt),
												),
								}),
							)
						} else if (silence !== null) {
							yield* Metric.update(AlertingMetrics.notificationsSilencedTotal, 1)
							yield* Effect.logInfo("Alert trigger held back by a silence").pipe(
								Effect.annotateLogs({
									ruleId: row.id,
									incidentId,
									groupKey,
									silenceId: silence.id,
								}),
							)
						} else if (lifecycle.eventType === "trigger") {
							yield* pushIncidentNotification(
								row.orgId,
								openedRule,
								incident,
								evaluation,
								lifecycle.eventType,
								timestamp,
								pushBudget,
								null,
							)
						}
						return {
							transition: lifecycle.transition,
							incidentId,
							openedIncidentId: incidentId,
							consecutiveBreaches: lifecycle.state.consecutiveBreaches,
							consecutiveHealthy: lifecycle.state.consecutiveHealthy,
							severity: lifecycle.severity,
						}
					}

					const severityChanged =
						lifecycle.transition === "escalated" || lifecycle.transition === "deescalated"
					if ((lifecycle.transition === "continued" || severityChanged) && openIncident != null) {
						const severity = lifecycle.severity ?? decodeAlertSeveritySync(openIncident.severity)
						const peakSeverity = maxSeverity(
							severity,
							decodeAlertSeveritySync(openIncident.peakSeverity ?? openIncident.severity),
						)
						// A severity change reaches everyone notified so far; a reminder only the current tier.
						const tierRule = ruleAtSeverity(
							normalized,
							severity,
							severityChanged ? peakSeverity : null,
						)
						// A silence holds back the reminder; once every matching silence has ended,
						// the first breaching check sends the page it held back, exactly once.
						const owed = openIncident.silencedAt !== null
						const planned =
							lifecycle.eventType === "renotify" || lifecycle.eventType === "trigger"
								? lifecycle.eventType
								: null
						const silence =
							planned !== null || owed
								? yield* findActiveSilence(
										row.orgId,
										tierRule,
										groupKey,
										incidentLabels(evaluation, openIncident),
										timestamp,
									)
								: null
						// An acknowledged incident gets no reminder, so no catch-up either; `silencedAt` stays,
						// so an escalation that clears the ack still sends the page that was held back.
						const catchUp = owed && silence === null && openIncident.acknowledgedAt === null
						const notifyEvent: AlertEventTypeValue | null =
							silence !== null
								? null
								: catchUp
									? planned === "trigger" || openIncident.lastDeliveredEventType === null
										? "trigger"
										: "renotify"
									: planned
						const refreshedIncident = {
							...openIncident,
							severity,
							peakSeverity,
							threshold: tierRule.threshold,
							thresholdUpper: tierRule.thresholdUpper,
							lastTriggeredAt: timestamp,
							lastObservedValue: evaluation.value,
							lastSampleCount: evaluation.sampleCount,
							lastEvaluatedAt: timestamp,
							holdReason: null,
							heldSince: null,
							updatedAt: timestamp,
						}
						// An escalation's trigger is prepared once: it pages the tier and starts the tier's own
						// chain. A chain it only inherits from a lower tier carries on with the new payload (and
						// resumes, since the escalation clears the ack), or starts again when it had run out.
						const escalatedNotification =
							lifecycle.transition === "escalated" && lifecycle.eventType === "trigger"
								? yield* prepareIncidentNotification(
										row.orgId,
										tierRule,
										refreshedIncident,
										evaluation,
										"trigger",
										timestamp,
										silence?.id ?? null,
										true,
									)
								: null
						// Back down a tier, a chain that keeps running tells its next step of the breach as it
						// stands now, not of the higher one that ended.
						const deescalatedPayload =
							lifecycle.transition === "deescalated"
								? (yield* prepareIncidentNotification(
										row.orgId,
										tierRule,
										refreshedIncident,
										evaluation,
										"trigger",
										timestamp,
										null,
										true,
									)).payload
								: null
						const escalation =
							escalatedNotification !== null
								? yield* prepareEscalationStart(
										escalationChainTierFor(normalized.thresholds, severity),
										row.orgId,
										normalized,
										severity,
										refreshedIncident,
										evaluation,
										timestamp,
										escalatedNotification,
									)
								: null
						// `status = 'open'` plus RETURNING: the prefetch can predate a resolve
						// by a tick that held this rule before us, and a resolved incident
						// must not be refreshed or renotified.
						// The held-back page's rows commit with the refresh that clears `silencedAt`, as the
						// opened path does: a failure in between would otherwise lose the owed page.
						const catchUpDeliveries =
							catchUp && notifyEvent !== null
								? yield* prepareIncidentDeliveries(
										row.orgId,
										tierRule,
										{ ...refreshedIncident, silencedAt: null },
										evaluation,
										notifyEvent,
										timestamp,
										null,
									)
								: []
						// An escalation clears whatever ack stands when it commits, decided in SQL rather
						// than from the prefetch, which a human ack or unack may have overtaken.
						const refreshed = yield* writeUnderClaim(claim, (db) =>
							Effect.gen(function* () {
								const updated = yield* db.run(
									PG.update(AlertIncidents)
										.set(($) => ({
											// A rule edit can remap the severity without a transition.
											...(severity !== openIncident.severity
												? {
														severity,
														peakSeverity,
														threshold: tierRule.threshold,
														thresholdUpper: tierRule.thresholdUpper,
													}
												: undefined),
											lastTriggeredAt: timestamp,
											lastObservedValue: evaluation.value,
											lastSampleCount: evaluation.sampleCount,
											lastEvaluatedAt: timestamp,
											holdReason: null,
											heldSince: null,
											updatedAt: timestamp,
											// A silenced reminder moves no anchor: nobody heard it. A catch-up moves it
											// in its own conditional write below.
											// Written only when it advances, and never behind a delivery's own stamp.
											...(lifecycle.advanceNotificationAnchor &&
											silence === null &&
											!catchUp
												? {
														lastNotifiedAt: PG.greatest(
															$.lastNotifiedAt,
															PG.typedValue(
																AlertIncidents.columns.lastNotifiedAt,
																timestamp,
															),
														),
													}
												: undefined),
											// Any other page sent now (an escalation) settles what a silence held back.
											...(notifyEvent !== null && !catchUp
												? { silencedAt: null }
												: undefined),
											// The first page this silence holds back is owed from now on; written
											// with the refresh, under the claim, so it cannot be lost apart from it.
											...(silence !== null && planned !== null && !owed
												? { silenceId: silence.id, silencedAt: timestamp }
												: undefined),
										}))
										.where(($) => [$.id.eq(openIncident.id), $.status.eq("open")])
										.returning("id", "acknowledgedAt"),
								)
								// The catch-up is claimed in SQL: an ack that committed after the prefetch keeps
								// the page owed and unsent, rather than racing it out.
								const caughtUp =
									updated.length > 0 && catchUp
										? yield* db.run(
												PG.update(AlertIncidents)
													.set(($) => ({
														silencedAt: null,
														// Never behind a delivery that stamped the incident since the prefetch.
														lastNotifiedAt: PG.greatest(
															$.lastNotifiedAt,
															PG.typedValue(
																AlertIncidents.columns.lastNotifiedAt,
																timestamp,
															),
														),
													}))
													.where(($) => [
														$.id.eq(openIncident.id),
														$.status.eq("open"),
														$.acknowledgedAt.isNull(),
														$.silencedAt.isNotNull(),
													])
													.returning("id"),
											)
										: []
								if (caughtUp.length > 0 && catchUpDeliveries.length > 0)
									yield* insertIncidentDeliveries(db, catchUpDeliveries)
								// The chain's due step goes out keyed to the catch-up, so a destination in both is paged once.
								if (caughtUp.length > 0)
									yield* alignDueEscalationStep(db, {
										orgId: row.orgId,
										incidentId: openIncident.id,
										atMs: timestamp,
									})
								const result = {
									updated,
									isCatchUpSent: caughtUp.length > 0,
									// As committed, not as prefetched: an ack may have landed during the check.
									isAcknowledged: Arr.some(
										updated,
										(written) => written.acknowledgedAt !== null,
									),
								}
								if (updated.length === 0) return result
								// Back down a tier, the higher tier's chain stops paging its on-call.
								if (lifecycle.transition === "deescalated") {
									yield* endEscalationRunsAbove(db, {
										orgId: row.orgId,
										incidentId: openIncident.id,
										severity,
										nowMs: timestamp,
									})
									if (deescalatedPayload !== null) {
										yield* refreshEscalationRunPayload(db, {
											orgId: row.orgId,
											incidentId: openIncident.id,
											payload: deescalatedPayload,
											nowMs: timestamp,
										})
									}
								}
								if (lifecycle.transition !== "escalated") return result
								const inherited = escalation !== null && escalation.severity !== severity
								const carriedOn =
									(escalation === null || inherited) &&
									escalatedNotification?.payload != null
										? yield* refreshEscalationRunPayload(db, {
												orgId: row.orgId,
												incidentId: openIncident.id,
												payload: escalatedNotification.payload,
												nowMs: timestamp,
											})
										: []
								if (escalation !== null && (!inherited || carriedOn.length === 0)) {
									yield* startEscalationRun(db, {
										id: decodeAlertEscalationRunIdSync(makeUuid()),
										orgId: row.orgId,
										incidentId: openIncident.id,
										...escalation,
										nowMs: timestamp,
									})
								}
								const cleared = yield* db.run(
									PG.update(AlertIncidents)
										.set(clearedAcknowledgement)
										.where(($) => [
											$.id.eq(openIncident.id),
											$.status.eq("open"),
											$.acknowledgedAt.isNotNull(),
										])
										.returning("id"),
								)
								if (cleared.length > 0) {
									// Stamped at the write, not the tick's start: an ack that committed during
									// the evaluation must not sort after the event that cleared it.
									const writeTime = yield* now
									const clearedAt = Math.max(timestamp, writeTime)
									yield* db.run(
										PG.insertInto(AlertIncidentEvents).values({
											id: decodeAlertIncidentEventIdSync(makeUuid()),
											orgId: row.orgId,
											incidentId: openIncident.id,
											type: "ack_cleared",
											actorUserId: null,
											actorName: null,
											source: null,
											createdAt: clearedAt,
										}),
									)
								}
								return result
							}),
						)
						if (refreshed.updated.length === 0) {
							return {
								transition: "none" as const,
								incidentId: null,
								openedIncidentId: null,
								consecutiveBreaches: lifecycle.state.consecutiveBreaches,
								consecutiveHealthy: lifecycle.state.consecutiveHealthy,
								severity: lifecycle.severity,
							}
						}
						if (catchUp && !refreshed.isCatchUpSent) {
							yield* Effect.logInfo(
								"Held-back page stays owed: the incident was acknowledged",
							).pipe(
								Effect.annotateLogs({
									ruleId: row.id,
									incidentId: openIncident.id,
									groupKey,
								}),
							)
						} else if (notifyEvent === "renotify" && !catchUp && refreshed.isAcknowledged) {
							// The refresh moved the reminder clock for a reminder that is not going out: put it back,
							// so an unacknowledge finds the reminder as overdue as it was.
							yield* dbExecute((db) =>
								db.run(
									PG.update(AlertIncidents)
										.set({ lastNotifiedAt: openIncident.lastNotifiedAt })
										.where(($) => [
											$.id.eq(openIncident.id),
											$.orgId.eq(row.orgId),
											$.lastNotifiedAt.eq(timestamp),
										]),
								),
							)
							yield* Effect.logInfo(
								"Reminder not sent: the incident was acknowledged during this check",
							).pipe(
								Effect.annotateLogs({
									ruleId: row.id,
									incidentId: openIncident.id,
									groupKey,
								}),
							)
						} else if (notifyEvent !== null) {
							if (catchUp) {
								yield* Metric.update(AlertingMetrics.silenceCatchUpsTotal, 1)
								yield* Effect.logInfo(
									"Silence ended on an open incident: sending the held-back page",
								).pipe(
									Effect.annotateLogs({
										ruleId: row.id,
										incidentId: openIncident.id,
										groupKey,
									}),
								)
							}
							if (catchUp) {
								// Its delivery rows were written with the refresh; only the phone is left.
								yield* pushIncidentNotification(
									row.orgId,
									tierRule,
									{ ...refreshedIncident, silencedAt: null },
									evaluation,
									notifyEvent,
									timestamp,
									pushBudget,
									null,
								)
							} else {
								yield* queueIncidentNotifications(
									row.orgId,
									tierRule,
									refreshedIncident,
									evaluation,
									notifyEvent,
									timestamp,
									pushBudget,
									null,
									null,
									escalatedNotification?.deliveries,
								)
							}
						} else if (silence !== null && planned !== null && !owed) {
							// The first held-back page is recorded; later reminders in the same silence are not.
							yield* queueIncidentNotifications(
								row.orgId,
								tierRule,
								refreshedIncident,
								evaluation,
								planned,
								timestamp,
								pushBudget,
								silence,
								null,
								escalatedNotification?.deliveries,
							)
						}
						return {
							transition: lifecycle.transition,
							incidentId: openIncident.id,
							openedIncidentId: null,
							consecutiveBreaches: lifecycle.state.consecutiveBreaches,
							consecutiveHealthy: lifecycle.state.consecutiveHealthy,
							severity: lifecycle.severity,
						}
					}

					if (lifecycle.transition === "resolved" && openIncident != null) {
						const resolvedIncident = {
							...openIncident,
							status: "resolved" as const,
							resolvedAt: timestamp,
							lastObservedValue: resolveEvaluation.value,
							lastSampleCount: resolveEvaluation.sampleCount,
							lastEvaluatedAt: timestamp,
							holdReason: null,
							heldSince: null,
							...clearedAcknowledgement,
							updatedAt: timestamp,
						}
						// Same `status = 'open'` guard as above: only the write that actually
						// resolves the incident sends the resolve notification.
						const resolved = yield* writeUnderClaim(claim, (db) =>
							db.run(
								PG.update(AlertIncidents)
									.set({
										status: "resolved",
										resolvedAt: timestamp,
										lastObservedValue: resolveEvaluation.value,
										lastSampleCount: resolveEvaluation.sampleCount,
										lastEvaluatedAt: timestamp,
										holdReason: null,
										heldSince: null,
										silencedAt: null,
										...clearedAcknowledgement,
										updatedAt: timestamp,
									})
									.where(($) => [$.id.eq(openIncident.id), $.status.eq("open")])
									.returning("id"),
							),
						)
						if (resolved.length === 0) {
							return {
								transition: "none" as const,
								incidentId: null,
								openedIncidentId: null,
								consecutiveBreaches: lifecycle.state.consecutiveBreaches,
								consecutiveHealthy: lifecycle.state.consecutiveHealthy,
								severity: lifecycle.severity,
							}
						}
						if (openIncident.holdReason !== null) {
							yield* Metric.update(AlertingMetrics.incidentsResolvedAfterHoldTotal, 1)
						}
						const flapPaged =
							lifecycle.notificationSuppression === "flap_resolution"
								? yield* incidentPagedDestinations(row.orgId, openIncident.id)
								: undefined
						if (flapPaged !== undefined && flapPaged.size === 0) {
							yield* Effect.logInfo("Skipping resolve notification for flapping incident").pipe(
								Effect.annotateLogs({
									ruleId: row.id,
									incidentId: openIncident.id,
									groupKey,
								}),
							)
						} else if (lifecycle.eventType === "resolve" || flapPaged !== undefined) {
							const resolveRule = ruleForResolve(normalized, openIncident)
							const silence = yield* findActiveSilence(
								row.orgId,
								resolveRule,
								groupKey,
								incidentLabels(resolveEvaluation, openIncident),
								timestamp,
							)
							yield* queueIncidentNotifications(
								row.orgId,
								resolveRule,
								resolvedIncident,
								resolveEvaluation,
								"resolve",
								timestamp,
								pushBudget,
								silence,
								afterHold(openIncident, heldForMs),
								undefined,
								flapPaged,
							)
						}
						// Persist resolve deliveries before optional status-page sync so an
						// interrupted sync cannot drop the all-clear notification.
						yield* syncStatusPages(
							normalized.signalType,
							{ orgId: row.orgId, alertIncidentId: openIncident.id },
							(db) =>
								resolveForAlertIncident(db, {
									orgId: row.orgId,
									alertIncidentId: openIncident.id,
									at: timestamp,
								}),
						)
						return {
							transition: lifecycle.transition,
							incidentId: openIncident.id,
							openedIncidentId: null,
							consecutiveBreaches: lifecycle.state.consecutiveBreaches,
							consecutiveHealthy: lifecycle.state.consecutiveHealthy,
							severity: lifecycle.severity,
						}
					}

					return {
						transition: lifecycle.transition,
						incidentId: carriedIncidentId,
						openedIncidentId: null,
						consecutiveBreaches: lifecycle.state.consecutiveBreaches,
						consecutiveHealthy: lifecycle.state.consecutiveHealthy,
						severity: lifecycle.severity,
					}
				})
				const outcome = yield* evaluateTransition()

				// An anomaly can gain its issue after the alert incident opened; copy it across once.
				const linkedIssueId = evaluation.anomaly?.errorIssueId ?? null
				const linkTarget = prefetch.openIncidentFor(row.orgId, row.id, groupKey)
				if (linkedIssueId !== null && linkTarget !== null && linkTarget.errorIssueId === null) {
					yield* writeUnderClaim(claim, (db) =>
						db.run(
							PG.update(AlertIncidents)
								.set({ errorIssueId: linkedIssueId, updatedAt: timestamp })
								.where(($) => [
									$.orgId.eq(row.orgId),
									$.id.eq(linkTarget.id),
									$.status.eq("open"),
									$.errorIssueId.isNull(),
								]),
						),
					)
				}

				if (outcome.transition === "opened") {
					yield* Metric.update(AlertingMetrics.incidentsOpenedTotal, 1)
				}
				if (outcome.transition === "resolved") {
					yield* Metric.update(AlertingMetrics.incidentsResolvedTotal, 1)
				}
				// An anomaly incident already has its issue and AI triage; the alert must not add a second.
				// An audit detection is no fault in a service: it has no place in the triage queue,
				// and a root-cause run over telemetry has nothing to find.
				// Neither is a budget that is spent, nor a certificate to renew.
				const ownsIssue =
					normalized.signalType !== "anomaly" &&
					normalized.signalType !== "audit" &&
					normalized.signalType !== "cost_budget" &&
					!isStandingWarning(normalized, groupKey)
				if (ownsIssue && outcome.transition === "escalated" && outcome.severity === "critical") {
					yield* escalateAlertIssue({
						orgId: row.orgId,
						ruleId: row.id,
						groupKey,
						timestamp,
					}).pipe(Effect.provideService(Database, database))
				}

				// Issue-hub: a freshly opened incident creates/refreshes its issue
				// (kind="alert") so it lands in the unified triage queue. Budgeted per
				// tick as a storm fuse for pathological group-by rules; upsertAlertIssue
				// never fails, so the scheduler tick is isolated from issue problems.
				if (ownsIssue && outcome.openedIncidentId != null) {
					const incidentId = outcome.openedIncidentId
					const allowed = yield* Ref.modify(issueBudget, (remaining): [boolean, number] =>
						remaining > 0 ? [true, remaining - 1] : [false, remaining],
					)
					if (allowed) {
						// The tier the incident opened at, so severity and threshold agree.
						const openedRule = ruleAtSeverity(normalized, outcome.severity ?? normalized.severity)
						const linked = yield* upsertAlertIssue({
							orgId: row.orgId,
							ruleId: row.id,
							ruleName: row.name,
							groupKey,
							signalType: normalized.signalType,
							severity: openedRule.severity,
							comparator: normalized.comparator,
							threshold: openedRule.threshold,
							thresholdUpper: openedRule.thresholdUpper,
							windowMinutes: normalized.windowMinutes,
							observedValue: evaluation.value,
							sampleCount: evaluation.sampleCount,
							incidentId,
							serviceName:
								normalized.groupBy?.[0] === "service.name"
									? groupKey
									: (normalized.serviceNames[0] ?? ""),
							timestamp,
						}).pipe(Effect.provideService(Database, database))
						// Started after the rule loop (`startPendingTriages`), off this rule's claim.
						if (linked.triage !== null) {
							yield* Ref.update(pendingTriages, Chunk.append(linked.triage))
						}
					} else {
						yield* Effect.logWarning(
							"Alert issue upsert budget exhausted; skipping issue link",
						).pipe(Effect.annotateLogs({ ruleId: row.id, incidentId, groupKey }))
					}
				}

				// Record one audit row per evaluation to the Tinybird alert_checks datasource.
				const evaluationEndMs = yield* now
				const checkRow: AlertChecksRow = {
					OrgId: row.orgId,
					RuleId: row.id,
					GroupKey: groupKey,
					Timestamp: toIngestDateTime64(timestamp),
					Status: evaluation.status,
					SkipReason: evaluation.skipReason ?? "",
					SignalType: normalized.signalType,
					Comparator: normalized.comparator,
					Threshold: normalized.threshold,
					ObservedValue: evaluation.value,
					SampleCount: evaluation.sampleCount,
					WindowMinutes: normalized.windowMinutes,
					// The window the tick read, not the claim time: the claim lands later in the spread.
					WindowStart: toIngestDateTime64(windowEndMs - normalized.windowMinutes * 60_000),
					WindowEnd: toIngestDateTime64(windowEndMs),
					ConsecutiveBreaches: outcome.consecutiveBreaches,
					ConsecutiveHealthy: outcome.consecutiveHealthy,
					IncidentId: outcome.incidentId,
					// The checks API (and the iOS client) decode a closed set; a severity
					// change is a continuing incident there, and `Level` says which tier.
					IncidentTransition:
						outcome.transition === "escalated" || outcome.transition === "deescalated"
							? "continued"
							: outcome.transition,
					Level: highestBreachedLevel(evaluation.levels) ?? "",
					EvaluationDurationMs: Math.max(0, evaluationEndMs - timestamp),
					ErrorMessage: null,
					ErrorCategory: "",
				}
				// Buffer instead of POSTing per-evaluation; the scheduler tick flushes
				// all rows once at the end (one POST per orgId). Awaited flush keeps
				// the Cloudflare Worker isolate alive across the batch write.
				// A group whose state row is still buffered reports its check only once
				// `flushRuleStates` commits that row.
				const staged = yield* Ref.modify(stateWrites, (buffer) =>
					HashMap.has(buffer.rows, groupKey)
						? [true, { ...buffer, checks: Chunk.append(buffer.checks, checkRow) }]
						: [false, buffer],
				)
				if (!staged) yield* Ref.update(pendingChecks, Chunk.append(checkRow))
			})

			const computeStaleGroupKeys = (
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

			const groupByEqual = (
				a: ReadonlyArray<string> | null,
				b: ReadonlyArray<string> | null,
			): boolean => {
				if (a == null || b == null) return a == null && b == null
				if (a.length !== b.length) return false
				for (let i = 0; i < a.length; i++) {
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

			const ruleStructureChanged = (oldRule: NormalizedRule, newRule: NormalizedRule): boolean => {
				if (!groupByEqual(effectiveGroupByKeys(oldRule), effectiveGroupByKeys(newRule))) return true
				if (oldRule.signalType !== newRule.signalType) return true
				// An incident opened on an empty window cannot resolve once empty windows are skipped again.
				if (oldRule.compiledPlan.noDataBehavior !== newRule.compiledPlan.noDataBehavior) return true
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

			const makeSyntheticResolveEvaluation = (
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

			/**
			 * What follows an incident resolved outside a check, once its row says so: its status
			 * page, its hold metric and the all-clear. A flap-suppressed incident announces nothing.
			 */
			const announceResolved = Effect.fn("AlertsService.announceResolved")(function* (
				orgId: OrgId,
				normalized: NormalizedRule,
				incident: AlertIncidentRow,
				evaluation: EvaluatedRule,
				timestamp: number,
				pushBudget: IncidentPushBudget | null,
				/** The all-clear rows, when the caller already wrote them with the resolve. */
				queued?: ReadonlyArray<PreparedIncidentDelivery>,
			) {
				if (incident.holdReason !== null) {
					yield* Metric.update(AlertingMetrics.incidentsResolvedAfterHoldTotal, 1)
				}
				const flapPaged = toldNobody(incident)
					? yield* incidentPagedDestinations(orgId, incident.id)
					: undefined
				if (flapPaged !== undefined && flapPaged.size === 0) {
					yield* Effect.logInfo("Skipping resolve notification for flapping incident").pipe(
						Effect.annotateLogs({ ruleId: normalized.id, incidentId: incident.id }),
					)
				} else {
					// A held incident still tells the phone it was waiting on data, not that a value recovered.
					const heldForMs = incident.heldSince === null ? 0 : timestamp - incident.heldSince
					const resolveRule = ruleForResolve(normalized, incident)
					const silence = yield* findActiveSilence(
						orgId,
						resolveRule,
						incident.groupKey,
						incident.labelsJson,
						timestamp,
					)
					yield* queueIncidentNotifications(
						orgId,
						resolveRule,
						{
							...incident,
							status: "resolved",
							resolvedAt: timestamp,
							holdReason: null,
							heldSince: null,
							...clearedAcknowledgement,
							updatedAt: timestamp,
						},
						evaluation,
						"resolve",
						timestamp,
						pushBudget,
						silence,
						afterHold(incident, heldForMs),
						// Already written: nothing more to insert, the phone still hears it.
						queued === undefined ? undefined : [],
						flapPaged,
					)
				}
				yield* syncStatusPages(normalized.signalType, { orgId, alertIncidentId: incident.id }, (db) =>
					resolveForAlertIncident(db, { orgId, alertIncidentId: incident.id, at: timestamp }),
				)
			})

			const resolveIncident = (orgId: OrgId, incidentId: AlertIncidentId, actor: AlertIncidentActor) =>
				closeIncident(orgId, incidentId, { actor, note: manualResolveNote(actor.name) })

			/**
			 * Resolves an open incident and sends its all-clear. A person's resolve (`actor`) is recorded
			 * and keeps the group quiet until it has been well; an alert flow's resolve is neither.
			 */
			const closeIncident = Effect.fn("AlertsService.closeIncident")(function* (
				orgId: OrgId,
				incidentId: AlertIncidentId,
				options: { readonly actor: AlertIncidentActor | null; readonly note: string },
			) {
				const actor = options.actor
				yield* Effect.annotateCurrentSpan({
					orgId,
					"maple.alert.incident_id": incidentId,
					"maple.alert.resolve_source": actor?.source ?? "alert_flow",
				})
				const found = yield* dbExecute((db) =>
					db.run(
						PG.from(AlertIncidents)
							.select()
							.where(($) => [$.orgId.eq(orgId), $.id.eq(incidentId)])
							.limit(1),
					),
				)
				const incident = found[0]
				if (incident === undefined) {
					return yield* new AlertIncidentNotFoundError({
						message: `No such alert incident: '${incidentId}'`,
						incidentId,
					})
				}
				const alreadyResolved = new AlertIncidentResolvedError({
					message: "The incident is already resolved",
					incidentId,
				})
				if (incident.status !== "open") return yield* alreadyResolved
				const timestamp = yield* now
				const note = options.note
				// The all-clear is prepared before anything changes and written with the resolve, so an
				// incident is never left resolved here and still firing in a pager.
				const allClear = yield* Effect.gen(function* () {
					const ruleRow = yield* requireRuleRow(orgId, incident.ruleId)
					const normalized = yield* normalizeRuleRow(ruleRow)
					const evaluation: EvaluatedRule = {
						...makeSyntheticResolveEvaluation(normalized, note),
						resolutionNote: note,
					}
					// Prepared even for an incident that told nobody: a page may land before the resolve
					// commits, and the transaction decides from what it then holds. A flow's incident
					// owes its all-clear only to the destinations its run told.
					const atSeverity = ruleForResolve(normalized, incident)
					const resolveRule =
						incident.flowId === null
							? atSeverity
							: { ...atSeverity, name: incident.ruleName, destinationIds: [] }
					const silence = yield* findActiveSilence(
						orgId,
						resolveRule,
						incident.groupKey,
						incident.labelsJson,
						timestamp,
					)
					const deliveries = yield* prepareIncidentDeliveries(
						orgId,
						resolveRule,
						{
							...incident,
							status: "resolved",
							resolvedAt: timestamp,
							holdReason: null,
							heldSince: null,
							...clearedAcknowledgement,
							updatedAt: timestamp,
						},
						evaluation,
						"resolve",
						timestamp,
						silence?.id ?? (incident.silencedAt !== null ? incident.silenceId : null),
					)
					return { normalized, evaluation, deliveries }
				}).pipe(
					Effect.mapError((error) =>
						Schema.is(AlertPersistenceError)(error)
							? error
							: new AlertPersistenceError({
									message:
										"The all-clear could not be prepared, so the incident was left open",
									cause: error.message,
								}),
					),
				)
				const resolved = yield* dbExecute((db) =>
					db.transaction(
						Effect.gen(function* () {
							const rows = yield* db.run(
								PG.update(AlertIncidents)
									.set({
										status: "resolved",
										resolvedAt: timestamp,
										holdReason: null,
										heldSince: null,
										silencedAt: null,
										// The rule may still breach: nothing reopens until it has been well once.
										quietSince: actor === null ? null : timestamp,
										...clearedAcknowledgement,
										updatedAt: timestamp,
									})
									.where(($) => [
										$.orgId.eq(orgId),
										$.id.eq(incidentId),
										$.status.eq("open"),
									])
									.returning(),
							)
							if (rows.length > 0) {
								// A person's resolve names them; the engine's (a handover, a flow's end) keeps its
								// reason on the timeline, since the all-clear carrying it may not be delivered.
								yield* db.run(
									PG.insertInto(AlertIncidentEvents).values({
										id: decodeAlertIncidentEventIdSync(makeUuid()),
										orgId,
										incidentId,
										type: "resolved",
										actorUserId: actor === null ? null : actor.userId,
										actorName: actor === null ? null : actor.name,
										source: actor === null ? null : actor.source,
										detail: actor === null ? note : null,
										createdAt: timestamp,
									}),
								)
								// Read under the resolve's lock: an incident that told nobody still owes the
								// all-clear to each destination a page reached before it committed.
								const owed = !toldNobody(rows[0] ?? incident)
									? allClear.deliveries
									: yield* db.run(pagedDestinationsQuery(orgId, incidentId)).pipe(
											Effect.map(toDestinationSet),
											Effect.map((paged) =>
												Arr.filter(allClear.deliveries, (delivery) =>
													paged.has(delivery.destinationId),
												),
											),
										)
								if (owed.length > 0) yield* insertIncidentDeliveries(db, owed)
								if (incident.flowRunId !== null) {
									yield* completeFlowDeferred(db, {
										orgId,
										runId: incident.flowRunId,
										deferred: IncidentResolvedDeferred,
										exit: Exit.succeed({ resolvedAtMs: timestamp }),
										nowMs: timestamp,
									})
								}
							}
							return rows
						}),
					),
				)
				const resolvedRow = resolved[0]
				if (resolvedRow === undefined) return yield* alreadyResolved
				yield* Metric.update(AlertingMetrics.incidentsResolvedTotal, 1)
				// What is left tells status pages and phones: best effort, logged when it fails.
				yield* announceResolved(
					orgId,
					allClear.normalized,
					incident,
					allClear.evaluation,
					timestamp,
					null,
					allClear.deliveries,
				).pipe(isolate("A hand-resolved incident could not be announced", { incidentId }))
				return rowToIncidentDocument(resolvedRow)
			})

			const resolveStaleIncidents = Effect.fn("AlertsService.resolveStaleIncidents")(function* (
				orgId: OrgId,
				ruleId: AlertRuleId,
				normalized: NormalizedRule,
				opts: {
					readonly staleGroupKeys?: HashSet.HashSet<string>
					readonly resolveAll?: boolean
					/** Absent on the rule-edit paths, which are one user action. */
					readonly pushBudget?: IncidentPushBudget
				},
			) {
				yield* Effect.annotateCurrentSpan({ orgId, "maple.alert.rule_id": ruleId })
				const openIncidents = yield* dbExecute((db) =>
					db.run(
						PG.from(AlertIncidents)
							.select()
							.where(($) => [
								$.orgId.eq(orgId),
								$.ruleId.eq(ruleId),
								$.status.eq("open"),
								$.flowId.isNull(),
							]),
					),
				)

				const toResolve = opts.resolveAll
					? openIncidents
					: Arr.filter(
							openIncidents,
							(i) =>
								i.groupKey != null &&
								(opts.staleGroupKeys ? HashSet.has(opts.staleGroupKeys, i.groupKey) : false),
						)

				// Routed groups have no incident of their own: end their episodes so flows resolve theirs.
				const staleKeys = opts.resolveAll
					? ("all" as const)
					: opts.staleGroupKeys === undefined
						? []
						: Arr.fromIterable(opts.staleGroupKeys)
				const closedAt = yield* now
				yield* dbExecute((db) => closeSignalEpisodes(db, orgId, ruleId, staleKeys, closedAt))

				if (toResolve.length === 0) return

				const timestamp = yield* now
				const syntheticEvaluation = makeSyntheticResolveEvaluation(
					normalized,
					"Auto-resolved: rule configuration changed",
				)
				const staleGroupKeys = Arr.map(toResolve, (i) => i.groupKey ?? UNGROUPED_GROUP_KEY)

				// Same guards as resolveOrphanedGroupIncidents: `status = 'open'` plus
				// RETURNING skips an incident resolved since the select (no second
				// all-clear), and a flap-suppressed incident gets no resolve notification.
				const resolveOutcomes = yield* Effect.forEach(toResolve, (incident) =>
					Effect.gen(function* () {
						// A hold is a sub-state of open; a config-driven resolve ends it too.
						const resolved = yield* dbExecute((db) =>
							db.run(
								PG.update(AlertIncidents)
									.set({
										status: "resolved",
										resolvedAt: timestamp,
										holdReason: null,
										heldSince: null,
										silencedAt: null,
										...clearedAcknowledgement,
										updatedAt: timestamp,
									})
									.where(($) => [$.id.eq(incident.id), $.status.eq("open")])
									.returning("id"),
							),
						)
						if (resolved.length === 0) return false
						yield* announceResolved(
							orgId,
							normalized,
							incident,
							syntheticEvaluation,
							timestamp,
							opts.pushBudget ?? null,
						)
						return true
					}),
				)

				if (opts.resolveAll) {
					yield* dbExecute((db) =>
						db.run(
							PG.deleteFrom(AlertRuleStates).where(($) => [
								$.orgId.eq(orgId),
								$.ruleId.eq(ruleId),
							]),
						),
					)
				} else if (staleGroupKeys.length > 0) {
					yield* dbExecute((db) =>
						db.run(
							PG.deleteFrom(AlertRuleStates).where(($) => [
								$.orgId.eq(orgId),
								$.ruleId.eq(ruleId),
								$.groupKey.in_(...staleGroupKeys),
							]),
						),
					)
				}

				const resolvedCount = Arr.countBy(resolveOutcomes, (ok) => ok)
				yield* Metric.update(AlertingMetrics.incidentsResolvedTotal, resolvedCount)
				yield* Metric.update(AlertingMetrics.staleIncidentsResolvedTotal, resolvedCount)
			})

			const resolveOrphanedGroupIncidents = Effect.fn("AlertsService.resolveOrphanedGroupIncidents")(
				function* (
					orgId: OrgId,
					ruleId: AlertRuleId,
					normalized: NormalizedRule,
					evaluatedGroups: HashSet.HashSet<string>,
					timestamp: number,
					openIncidents: ReadonlyArray<AlertIncidentRow>,
					pushBudget: IncidentPushBudget,
				) {
					// Supplied from the tick-head prefetch instead of re-read here — this
					// was the single heaviest query shape in the service, because it read
					// the same set `processEvaluation` had already read moments earlier.
					//
					// Only incidents whose group was NOT evaluated survive the filter
					// below, and an unevaluated group is by definition one this tick wrote
					// nothing for, so the snapshot and a fresh read agree on every row that
					// matters here. What the snapshot cannot see is an incident resolved
					// out-of-band (a manual resolve via the API) since the tick began. The
					// resolve statement below is guarded on `status = 'open'` and gated on
					// its own row count so that case is a no-op rather than a duplicate
					// all-clear notification.
					const orphaned = Arr.filter(
						openIncidents,
						(i) => !HashSet.has(evaluatedGroups, i.groupKey ?? UNGROUPED_GROUP_KEY),
					)

					if (orphaned.length === 0) return

					// A group leaves the result set either because the thing it described
					// genuinely went away, or because the service stopped reporting — and
					// this path closes the incident AND fires a resolve notification, so
					// getting it wrong pages an all-clear in the middle of an ingest
					// outage.
					//
					// One probe per distinct (service scope, onset), one decision per
					// incident. A service-grouped rule probes each quiet service on its
					// own, and each incident's onset anchors its own fallback baseline: a
					// group that opened at noon must not be compared against the traffic
					// it had at 10:00, before it existed. Each orphan also carries its own
					// hold clock, so two groups that went quiet an hour apart reach their
					// ceilings an hour apart.
					const probes = new Map<string, LivenessVerdict>()
					const livenessFor = (services: ReadonlyArray<string>, openedAtMs: number) =>
						Effect.gen(function* () {
							const key = `${openedAtMs}\u0000${Arr.join(services, "\u0000")}`
							const cached = probes.get(key)
							if (cached !== undefined) return cached
							const verdict = yield* telemetryStillFlowing(
								orgId,
								normalized,
								openedAtMs,
								timestamp,
								services,
							)
							probes.set(key, verdict)
							return verdict
						})

					const resolveOutcomes = yield* Effect.forEach(orphaned, (incident) => {
						const groupKey = incident.groupKey ?? UNGROUPED_GROUP_KEY
						return Effect.gen(function* () {
							// An uptime group leaves when its monitor is relinked or deleted, never
							// because telemetry stopped, so there is nothing to probe.
							const liveness: LivenessVerdict =
								normalized.signalType === "uptime"
									? {
											dataFlowing: true,
											reason: "ok",
											observedCount: 0,
											baselineCount: 0,
											ratio: null,
											samplingDelta: null,
										}
									: yield* livenessFor(
											livenessServicesForIncident(normalized, incident.groupKey),
											incident.firstTriggeredAt,
										)
							const gate = decideLivenessGate(
								incident,
								liveness,
								livenessWindowMinutes(normalized),
								timestamp,
							)
							if (gate.kind === "hold") {
								yield* recordHold(incident, gate, liveness, timestamp, null)
								return false
							}
							const syntheticEvaluation = makeSyntheticResolveEvaluation(
								normalized,
								gate.reason ?? "Auto-resolved: group no longer appears in evaluation results",
							)
							// `status = 'open'` in the predicate, plus RETURNING, is what makes
							// the prefetched snapshot safe: if this incident was resolved
							// out-of-band since the tick began, zero rows come back and we skip
							// the notification instead of paging a second all-clear. (The old
							// re-read had the same race between its own select and update; this
							// closes it rather than just narrowing it.)
							const resolved = yield* dbExecute((db) =>
								db.run(
									PG.update(AlertIncidents)
										.set({
											status: "resolved",
											resolvedAt: timestamp,
											holdReason: null,
											heldSince: null,
											silencedAt: null,
											...clearedAcknowledgement,
											updatedAt: timestamp,
										})
										.where(($) => [$.id.eq(incident.id), $.status.eq("open")])
										.returning("id"),
								),
							)
							if (resolved.length === 0) return false
							if (incident.holdReason !== null) {
								yield* Metric.update(AlertingMetrics.incidentsResolvedAfterHoldTotal, 1)
							}

							// Same rule as the lifecycle core's resolution plan: an incident
							// whose trigger was flap-suppressed carries an inherited
							// notification anchor and no delivered event. Announcing its
							// all-clear would also refresh that anchor, muting the trigger of
							// every later reopen while the resolves keep arriving.
							const flapPaged =
								incident.lastDeliveredEventType == null && incident.lastNotifiedAt != null
									? yield* incidentPagedDestinations(orgId, incident.id)
									: undefined
							if (flapPaged !== undefined && flapPaged.size === 0) {
								yield* Effect.logInfo(
									"Skipping resolve notification for flapping incident",
								).pipe(Effect.annotateLogs({ ruleId, incidentId: incident.id, groupKey }))
							} else {
								const resolveRule = ruleForResolve(normalized, incident)
								const silence = yield* findActiveSilence(
									orgId,
									resolveRule,
									incident.groupKey,
									incident.labelsJson,
									timestamp,
								)
								yield* queueIncidentNotifications(
									orgId,
									resolveRule,
									{
										...incident,
										status: "resolved",
										resolvedAt: timestamp,
										holdReason: null,
										heldSince: null,
										...clearedAcknowledgement,
										updatedAt: timestamp,
									},
									syntheticEvaluation,
									"resolve",
									timestamp,
									pushBudget,
									silence,
									afterHold(incident, gate.heldForMs),
									undefined,
									flapPaged,
								)
							}
							// Persist resolve deliveries before optional status-page sync so an
							// interrupted sync cannot drop the all-clear notification.
							yield* syncStatusPages(
								normalized.signalType,
								{ orgId, alertIncidentId: incident.id },
								(db) =>
									resolveForAlertIncident(db, {
										orgId,
										alertIncidentId: incident.id,
										at: timestamp,
									}),
							)

							yield* dbExecute((db) =>
								db.run(
									PG.deleteFrom(AlertRuleStates).where(($) => [
										$.orgId.eq(orgId),
										$.ruleId.eq(ruleId),
										$.groupKey.eq(groupKey),
									]),
								),
							)
							return true
						})
					})

					// Counts what actually resolved, not what was a candidate: an incident
					// resolved out-of-band since the tick began is skipped above and must
					// not be counted here.
					const resolvedCount = Arr.countBy(resolveOutcomes, (ok) => ok)
					yield* Metric.update(AlertingMetrics.incidentsResolvedTotal, resolvedCount)
					yield* Metric.update(AlertingMetrics.staleIncidentsResolvedTotal, resolvedCount)
				},
			)

			const SCHEDULER_LOCK_TTL_MS = 30_000

			// The tick deadline sits this far below SCHEDULER_LOCK_TTL_MS, leaving room
			// for processEvaluation's Postgres writes after the last warehouse call.
			const SCHEDULER_LOCK_MARGIN_MS = 5_000

			// Rules claimed per round trip. A chunk's locks are all dated from its
			// claim and its rules queue for the 5 lanes, so a larger chunk means older
			// locks by the time the last rule starts. The tick deadline bounds that
			// age below SCHEDULER_LOCK_TTL_MS; a larger chunk only defers more rules.
			const RULE_CLAIM_CHUNK_SIZE = 25

			// Time kept clear at the end of a tick for evaluations started late in its
			// spread: the last rule starts at least this long before the deadline.
			const SCHEDULER_SPREAD_TAIL_MS = 10_000

			const longQueryEvalMs = (row: StoredAlertRuleRow) =>
				alertQueryLimits(alertRuleIntervalMinutes(row)).timeSeconds * 1000 + 10_000

			// Raw SQL rules allowed more than the 1-minute query time limit run in their own
			// lane, so a 25s query holds neither the standard lane's slots nor its 30s claim.
			// Evaluations end by 60s, leaving the writes and tail inside the cron's 110s.
			const SCHEDULER_LANES = {
				standard: {
					concurrency: 5,
					lockTtlMs: SCHEDULER_LOCK_TTL_MS,
					claimChunkSize: RULE_CLAIM_CHUNK_SIZE,
					tickBudgetMs: () => runtime.schedulerTickBudgetMs(),
					evalTimeoutMs: (_row: StoredAlertRuleRow) => runtime.schedulerEvalTimeoutMs(),
					// Starts until the deadline; the deadline cuts a late evaluation short.
					startRoomMs: (_row: StoredAlertRuleRow) => 0,
				},
				long_query: {
					concurrency: 2,
					lockTtlMs: 100_000,
					claimChunkSize: 2,
					tickBudgetMs: () => 60_000,
					evalTimeoutMs: longQueryEvalMs,
					// Starts a rule only with room for its whole time limit, so a slow query is never cut short.
					startRoomMs: longQueryEvalMs,
				},
			} satisfies Record<AlertSchedulerLane, unknown>

			// Unchanged-state ticks skip the alert_rule_states upsert so the Electric
			// shape stays quiet; lastEvaluatedAt is refreshed at most this often. Under
			// 5 minutes, so claim jitter cannot skip a refresh on a 5-minute rule.
			const STATE_HEARTBEAT_MS = 4.5 * 60_000

			// `alert_rules.last_scheduled_at` is still exposed on the API and read by the
			// web diagnosis panel, but it is only refreshed this often — the per-minute
			// claim itself lives in the unpublished `alert_rule_claims` table so it never
			// enters Electric's replication stream. Mirrors STATE_HEARTBEAT_MS above.
			const SCHEDULER_HEARTBEAT_MS = STATE_HEARTBEAT_MS

			/**
			 * Rules are claimed a chunk at a time, not one statement per rule.
			 *
			 * This was the single largest cost in the service: 6,127 `INSERT
			 * alert_rule_claims` per hour at p50 1,187ms — 8,155s of wall time, MORE
			 * than every warehouse query in the alerting worker combined (5,388s), to
			 * acquire a lock guarding a query whose own p50 is 393ms. With the rule
			 * loop at concurrency 5 and `MAX_CONNECTIONS` also 5, every slot spent
			 * ~40% of each rule's critical path on the claim alone.
			 *
			 * Chunked rather than one batch for the whole tick, and that is the
			 * correctness constraint, not a tuning knob. `SCHEDULER_LOCK_TTL_MS` is
			 * 30s against a 60s tick interval, and the tick itself runs p50 51s / p95
			 * 85s — so it already overruns its interval and overlaps itself. Claiming
			 * every rule at tick head would date the whole tick's locks from T0: a
			 * rule evaluated at T0+50s would hold a lock that expired at T0+30s, and
			 * the next tick starting at T0+60s would re-claim and evaluate it
			 * CONCURRENTLY. Per-chunk claiming keeps a lock's age bounded by how long
			 * one chunk takes (~10s at this size) instead of by the whole tick, which
			 * preserves the guarantee the per-rule claim gave.
			 *
			 * Both statements still run inside ONE `execute` — under `DatabasePgLive`
			 * the handshake count is what costs, not the statement count.
			 *
			 * The claim: one multi-row `INSERT`, whose `INSERT` arm covers a rule's
			 * first tick. `setWhere` gates each row INDEPENDENTLY, so a loser's
			 * conflict update stays a no-op and `RETURNING` comes back as exactly the
			 * winners — the same row-level CAS as before, one round trip instead of N.
			 *
			 * The heartbeat: `alert_rules.last_scheduled_at` is gated in SQL so it
			 * touches zero rows — and writes no WAL tuple — on the ~4 of every 5 ticks
			 * that fall inside the heartbeat window. It runs only for the claim
			 * winners, and its failure is swallowed so it cannot cost a rule its
			 * evaluation: the claims are already committed by then, and the heartbeat
			 * is cosmetic.
			 */
			const claimRuleChunk = (
				chunk: ReadonlyArray<StoredAlertRuleRow>,
				timestamp: number,
				lockTtlMs: number,
			) =>
				dbExecute((db) =>
					Effect.gen(function* () {
						const claimed = yield* db.run(
							PG.insertInto(AlertRuleClaims)
								.values(
									Arr.map(chunk, (row) => ({
										ruleId: row.id,
										orgId: row.orgId,
										lastScheduledAt: timestamp,
									})),
								)
								.onConflictDoUpdate({
									target: ["ruleId"],
									set: { lastScheduledAt: timestamp },
									where: ($) => $.lastScheduledAt.lt(timestamp - lockTtlMs),
								})
								.returning(($) => ({ id: $.ruleId })),
						)

						const [first, ...rest] = claimed
						if (first === undefined) return claimed

						yield* db
							.run(
								PG.update(AlertRules)
									.set({ lastScheduledAt: timestamp })
									.where(($) => [
										$.id.in_(first.id, ...Arr.map(rest, (row) => row.id)),
										PG.or(
											$.lastScheduledAt.isNull(),
											$.lastScheduledAt.lt(timestamp - SCHEDULER_HEARTBEAT_MS),
										),
									]),
							)
							.pipe(
								Effect.ignore({
									log: "Warn",
									message: "Failed to stamp lastScheduledAt on claimed alert rules",
								}),
							)

						return claimed
					}),
				)

			// Each rule's last claim time, and the query limit failures it has run up.
			const loadClaims = (rows: ReadonlyArray<StoredAlertRuleRow>) =>
				(Arr.isReadonlyArrayEmpty(rows)
					? Effect.succeed([])
					: dbExecute((db) =>
							db.run(
								PG.from(AlertRuleClaims)
									.select("ruleId", "lastScheduledAt", "consecutiveLimitFailures")
									.where(($) => [$.ruleId.in_(...Arr.map(rows, (row) => row.id))]),
							),
						)
				).pipe(
					Effect.map((claims) => ({
						lastClaimedAt: new Map(
							Arr.map(claims, (claim) => [claim.ruleId, claim.lastScheduledAt] as const),
						),
						limitFailures: new Map(
							Arr.map(
								claims,
								(claim) => [claim.ruleId, claim.consecutiveLimitFailures] as const,
							),
						),
					})),
				)

			// Expires each claim at the given timestamp (the predicate leaves a newer
			// claim alone), so the next tick finds the rule due and orders it first.
			// Best-effort: an unreleased claim still expires after SCHEDULER_LOCK_TTL_MS.
			const releaseClaims = (claims: ReadonlyArray<{ id: AlertRuleId; timestamp: number }>) =>
				Effect.forEach(
					Record.values(Arr.groupBy(claims, (claim) => String(claim.timestamp))),
					(group) => {
						const [first, ...rest] = group
						return dbExecute((db) =>
							db.run(
								PG.update(AlertRuleClaims)
									.set({ lastScheduledAt: 0 })
									.where(($) => [
										$.ruleId.in_(first.id, ...Arr.map(rest, (claim) => claim.id)),
										$.lastScheduledAt.eq(first.timestamp),
									]),
							),
						)
					},
					{ discard: true },
				).pipe(Effect.ignore({ log: "Warn", message: "Failed to release alert rule claims" }))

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
			interface TickPrefetch {
				readonly stateFor: (
					orgId: OrgId,
					ruleId: AlertRuleId,
					groupKey: string,
				) => AlertRuleStateRow | null
				readonly openIncidentFor: (
					orgId: OrgId,
					ruleId: AlertRuleId,
					groupKey: string,
				) => AlertIncidentRow | null
				readonly openIncidentsForRule: (
					orgId: OrgId,
					ruleId: AlertRuleId,
				) => ReadonlyArray<AlertIncidentRow>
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
				/** Every group of the rule that is quiet after a resolve by hand, with those incidents. */
				readonly quietGroupsForRule: (
					orgId: OrgId,
					ruleId: AlertRuleId,
				) => ReadonlyArray<{ readonly id: AlertIncidentRow["id"]; readonly groupKey: string }>
			}

			const EMPTY_INCIDENTS: ReadonlyArray<AlertIncidentRow> = []

			const groupCacheKey = (orgId: string, ruleId: string, groupKey: string) =>
				`${orgId}\u0000${ruleId}\u0000${groupKey}`
			const ruleCacheKey = (orgId: string, ruleId: string) => `${orgId}\u0000${ruleId}`

			/**
			 * Load the tick's state and open-incident rows in ONE `execute`.
			 *
			 * Two statements, one dial — the handshake is the cost, not the statement
			 * (`ErrorsService.loadOrgTickPreamble`). `orgId` is in both predicates for
			 * the index rather than for correctness: rule ids are globally unique, so
			 * the id list already scopes the read, but without `orgId` neither predicate
			 * can use its leading index column.
			 */
			const loadTickPrefetch = Effect.fnUntraced(function* (rows: ReadonlyArray<StoredAlertRuleRow>) {
				if (Arr.isReadonlyArrayEmpty(rows)) {
					return {
						stateFor: () => null,
						openIncidentFor: () => null,
						openIncidentsForRule: () => EMPTY_INCIDENTS,
						stateKeysForRule: () => [],
						quietFor: () => [],
						quietGroupsForRule: () => [],
						flowsFor: () => [],
					} satisfies TickPrefetch
				}

				const ruleIds = Arr.map(rows, (row) => row.id)
				const orgIds = Arr.dedupe(Arr.map(rows, (row) => row.orgId))

				const { stateRows, incidentRows, quietRows, flowRows } = yield* dbExecute((db) =>
					Effect.all(
						{
							flowRows: Arr.isReadonlyArrayNonEmpty(orgIds)
								? selectRoutingFlows(db, orgIds)
								: Effect.succeed<ReadonlyArray<RoutingFlow>>([]),
							stateRows: db.run(
								PG.from(AlertRuleStates)
									.select()
									.where(($) => [$.orgId.in_(...orgIds), $.ruleId.in_(...ruleIds)]),
							),
							incidentRows: db.run(
								PG.from(AlertIncidents)
									.select()
									.where(($) => [
										$.orgId.in_(...orgIds),
										$.ruleId.in_(...ruleIds),
										$.status.eq("open"),
										// A flow's incident names its trigger rule but belongs to the flow's run.
										$.flowId.isNull(),
									]),
							),
							// Almost always empty, and read off its own partial index.
							quietRows: db.run(
								PG.from(AlertIncidents)
									.select("id", "orgId", "ruleId", "groupKey", "quietSince")
									.where(($) => [
										$.orgId.in_(...orgIds),
										$.ruleId.in_(...ruleIds),
										$.quietSince.isNotNull(),
										$.flowId.isNull(),
									]),
							),
						},
						{ concurrency: "unbounded" },
					),
				)

				const stateByGroup = MutableHashMap.fromIterable(
					Arr.map(
						stateRows,
						(state) => [groupCacheKey(state.orgId, state.ruleId, state.groupKey), state] as const,
					),
				)

				// `groupKey` is nullable on this table. The per-group lookup replaces an
				// `eq(groupKey, …)` predicate, and SQL equality never matches NULL, so a
				// null-keyed incident must not be reachable from it — hence the filterMap.
				// The per-rule grouping below keeps them: its consumer coalesces null to
				// the ungrouped key.
				const incidentByGroup = MutableHashMap.fromIterable(
					Arr.filterMap(incidentRows, (incident) =>
						incident.groupKey === null
							? Result.failVoid
							: Result.succeed([
									groupCacheKey(incident.orgId, incident.ruleId, incident.groupKey),
									incident,
								] as const),
					),
				)

				// A quiet past its ceiling is over, whatever the group has read since.
				const nowMs = yield* now
				const isLapsed = (row: (typeof quietRows)[number]) =>
					row.quietSince !== null && nowMs - row.quietSince >= QUIET_AFTER_RESOLVE_CEILING_MS
				const lapsed = Arr.filter(quietRows, isLapsed)
				const quiet = Arr.filter(quietRows, (row) => !isLapsed(row))
				if (Arr.isReadonlyArrayNonEmpty(lapsed)) {
					const lapsedIds = Arr.map(lapsed, (row) => row.id)
					yield* dbExecute((db) =>
						db.run(
							PG.update(AlertIncidents)
								.set({ quietSince: null })
								.where(($) => [$.orgId.in_(...orgIds), $.id.in_(...lapsedIds)]),
						),
					)
				}
				const quietByGroup = Arr.groupBy(quiet, (row) =>
					groupCacheKey(row.orgId, row.ruleId, row.groupKey ?? UNGROUPED_GROUP_KEY),
				)
				const quietByRule = Arr.groupBy(quiet, (row) => ruleCacheKey(row.orgId, row.ruleId))
				const incidentsByRule = Arr.groupBy(incidentRows, (incident) =>
					ruleCacheKey(incident.orgId, incident.ruleId),
				)
				const stateKeysByRule = Arr.groupBy(stateRows, (state) =>
					ruleCacheKey(state.orgId, state.ruleId),
				)

				// Enabled alert flows stay routed even if the rollout flag flips off (the flag gates
				// creating new flows only, per docs/multi-step-alerts-plan.md).
				const flowsByRule = routingFlowsByRule(flowRows)
				return {
					flowsFor: (orgId, ruleId) => flowsByRule.get(ruleCacheKey(orgId, ruleId)) ?? [],
					stateFor: (orgId, ruleId, groupKey) =>
						Option.getOrNull(
							MutableHashMap.get(stateByGroup, groupCacheKey(orgId, ruleId, groupKey)),
						),
					openIncidentFor: (orgId, ruleId, groupKey) =>
						Option.getOrNull(
							MutableHashMap.get(incidentByGroup, groupCacheKey(orgId, ruleId, groupKey)),
						),
					openIncidentsForRule: (orgId, ruleId) =>
						Record.get(incidentsByRule, ruleCacheKey(orgId, ruleId)).pipe(
							Option.getOrElse(() => EMPTY_INCIDENTS),
						),
					stateKeysForRule: (orgId, ruleId) =>
						Record.get(stateKeysByRule, ruleCacheKey(orgId, ruleId)).pipe(
							Option.match({
								onNone: () => [],
								onSome: (states) => Arr.map(states, (state) => state.groupKey),
							}),
						),
					quietFor: (orgId, ruleId, groupKey) =>
						Arr.map(
							Record.get(quietByGroup, groupCacheKey(orgId, ruleId, groupKey)).pipe(
								Option.getOrElse((): typeof quiet => []),
							),
							(row) => row.id,
						),
					quietGroupsForRule: (orgId, ruleId) =>
						Arr.map(
							Record.get(quietByRule, ruleCacheKey(orgId, ruleId)).pipe(
								Option.getOrElse((): typeof quiet => []),
							),
							(row) => ({ id: row.id, groupKey: row.groupKey ?? UNGROUPED_GROUP_KEY }),
						),
				} satisfies TickPrefetch
			})

			/**
			 * Apply the tick's accumulated `alert_rule_states` housekeeping set-based.
			 *
			 * Replaces two per-rule statements that were each gated to touch zero rows
			 * in steady state — cheap in WAL terms, but still a full dial apiece under
			 * `DatabasePgLive`, every rule, every minute. At most three statements per
			 * tick now, and none at all when nothing evaluated.
			 *
			 * `orgId` is in each predicate for the index, not for correctness: rule ids
			 * are globally unique (`alert_rules.id` is the primary key), so the id lists
			 * already scope these to the right tenant. Without it the predicate could
			 * not use the `(org_id, rule_id, group_key)` primary key at all.
			 *
			 * Best-effort by design. Housekeeping must not fail a tick whose real work —
			 * evaluation, incidents, notifications — has already completed. This does
			 * cost per-rule attribution: a failure here is logged for the tick rather
			 * than recorded against the individual rule as it was when inline.
			 */
			const flushRuleStateHousekeeping = Effect.fnUntraced(function* (
				selfHeal: ReadonlyArray<{
					readonly orgId: OrgId
					readonly ruleId: AlertRuleId
					readonly grouped: boolean
					/** Anomaly and uptime rules only: state rows to drop. They skip the shape self-heal below. */
					readonly staleGroupKeys: ReadonlyArray<string> | undefined
				}>,
				clearError: ReadonlyArray<{
					readonly orgId: OrgId
					readonly ruleId: AlertRuleId
				}>,
				timestamp: number,
				limitFailures: ReadonlyMap<string, number>,
			) {
				const bestEffort =
					(label: string) => (effect: Effect.Effect<unknown, AlertPersistenceError>) =>
						effect.pipe(
							Effect.tapError((error) =>
								Effect.logWarning(label).pipe(
									Effect.annotateLogs({ message: error.message }),
								),
							),
							Effect.ignore,
						)

				// Anomaly rules own both a heartbeat row and per-anomaly rows, so they only drop the
				// groups they no longer report. Zero statements unless an anomaly has gone.
				yield* Effect.forEach(
					Arr.filter(
						selfHeal,
						(t) => t.staleGroupKeys !== undefined && t.staleGroupKeys.length > 0,
					),
					(target) =>
						dbExecute((db) =>
							db.run(
								PG.deleteFrom(AlertRuleStates).where(($) => [
									$.orgId.eq(target.orgId),
									$.ruleId.eq(target.ruleId),
									$.groupKey.in_(...(target.staleGroupKeys ?? [])),
								]),
							),
						).pipe(bestEffort("Failed to drop state rows for ended anomalies")),
					{ discard: true },
				)
				const keyedRules = Arr.filter(selfHeal, (t) => t.staleGroupKeys === undefined)
				const selfHealOrgIds = Arr.dedupe(Arr.map(keyedRules, (t) => t.orgId))
				// One pass: since Effect 4.0.0 `partition` returns [passes, fails], so the
				// `Result` success arm carries the grouped ids and the failure arm the ungrouped.
				const [groupedRuleIds, ungroupedRuleIds] = Arr.partition(keyedRules, (t) =>
					t.grouped ? Result.succeed(t.ruleId) : Result.fail(t.ruleId),
				)

				// A grouped rule can never legitimately own an ungrouped state row, and
				// an ungrouped rule can never own a grouped one. Two statements because
				// the two shapes need opposite `group_key` predicates.
				if (groupedRuleIds.length > 0) {
					yield* dbExecute((db) =>
						db.run(
							PG.deleteFrom(AlertRuleStates).where(($) => [
								$.orgId.in_(...selfHealOrgIds),
								$.ruleId.in_(...groupedRuleIds),
								$.groupKey.eq(UNGROUPED_GROUP_KEY),
							]),
						),
					).pipe(bestEffort("Failed to self-heal ungrouped state rows for grouped rules"))
				}

				if (ungroupedRuleIds.length > 0) {
					yield* dbExecute((db) =>
						db.run(
							PG.deleteFrom(AlertRuleStates).where(($) => [
								$.orgId.in_(...selfHealOrgIds),
								$.ruleId.in_(...ungroupedRuleIds),
								$.groupKey.neq(UNGROUPED_GROUP_KEY),
							]),
						),
					).pipe(bestEffort("Failed to self-heal grouped state rows for ungrouped rules"))
				}

				// Only rules that evaluated cleanly are listed, so a rule that failed
				// this tick keeps the `lastError` `recordEvaluationFailure` wrote for it.
				if (clearError.length > 0) {
					yield* dbExecute((db) =>
						db.run(
							PG.update(AlertRuleStates)
								.set({ lastError: null, lastErrorKind: null, updatedAt: timestamp })
								.where(($) => [
									$.orgId.in_(...Arr.dedupe(Arr.map(clearError, (t) => t.orgId))),
									$.ruleId.in_(...Arr.map(clearError, (t) => t.ruleId)),
									$.lastError.isNotNull(),
								]),
						),
					).pipe(bestEffort("Failed to clear stored evaluation errors"))
					// A clean check ends a run of query limit failures; only rules that had one are written.
					const [firstReset, ...restReset] = Arr.filter(
						clearError,
						(target) => (limitFailures.get(target.ruleId) ?? 0) > 0,
					)
					if (firstReset !== undefined) {
						yield* dbExecute((db) =>
							db.run(
								PG.update(AlertRuleClaims)
									.set({ consecutiveLimitFailures: 0 })
									.where(($) => [
										$.ruleId.in_(
											firstReset.ruleId,
											...Arr.map(restReset, (t) => t.ruleId),
										),
										$.consecutiveLimitFailures.gt(0),
									]),
							),
						).pipe(bestEffort("Failed to reset alert rule query limit failures"))
					}
				}
			})

			const recordEvaluationStatus = (evaluation: EvaluatedRule) =>
				Match.value(evaluation.status).pipe(
					Match.when("breached", () => Metric.update(AlertingMetrics.rulesBreachedTotal, 1)),
					Match.when("healthy", () => Metric.update(AlertingMetrics.rulesHealthyTotal, 1)),
					Match.when("skipped", () => Metric.update(AlertingMetrics.rulesSkippedTotal, 1)),
					Match.exhaustive,
				)

			// One POST per org. Awaited by the tick so the Worker stays alive for the writes; a failed
			// or timed-out POST, or one cut by the budget, drops its rows (Postgres holds the alert state).
			const ingestAlertChecks = Effect.fn("AlertsService.ingestAlertChecks")(function* (
				checks: ReadonlyArray<AlertChecksRow>,
			) {
				const written = yield* Ref.make(0)
				yield* Effect.forEach(
					Record.toEntries(Arr.groupBy(checks, (check) => check.OrgId)),
					([orgId, rows]) =>
						// Not metered to Autumn: internal bookkeeping rows, not customer telemetry.
						warehouse
							.ingest(
								systemTenant(decodeOrgIdSync(orgId), ALERTING_SYSTEM_USER_ID),
								"alert_checks",
								rows,
							)
							.pipe(
								Effect.timeout(ALERT_CHECK_INGEST_TIMEOUT),
								Effect.andThen(Ref.update(written, (n) => n + rows.length)),
								Effect.catchCause((cause) =>
									Cause.hasInterruptsOnly(cause)
										? Effect.interrupt
										: Effect.logWarning("Dropped alert_checks audit rows").pipe(
												Effect.annotateLogs({
													orgId,
													rowCount: rows.length,
													cause: summarizeCause(cause),
												}),
											),
								),
							),
					{ concurrency: ALERT_CHECK_INGEST_CONCURRENCY, discard: true },
				).pipe(
					Effect.timeout(ALERT_CHECK_INGEST_BUDGET),
					Effect.catchCause((cause) =>
						Cause.hasInterruptsOnly(cause)
							? Effect.interrupt
							: Effect.logWarning("alert_checks ingest hit its budget"),
					),
				)
				const droppedCount = checks.length - (yield* Ref.get(written))
				if (droppedCount > 0) {
					yield* Metric.update(AlertingMetrics.alertChecksDroppedTotal, droppedCount)
				}
				yield* Effect.annotateCurrentSpan({
					"maple.alerting.alert_checks_rows": checks.length,
					"maple.alerting.alert_checks_dropped": droppedCount,
				})
				return droppedCount
			})

			const evaluateScheduledRules = Effect.fn("AlertsService.evaluateScheduledRules")(function* (
				laneName: AlertSchedulerLane,
				// Receives the forked alert_checks ingest; the caller joins it.
				checkIngest: Ref.Ref<Option.Option<Fiber.Fiber<number>>>,
			) {
				const lane = SCHEDULER_LANES[laneName]
				const tickStart = yield* now
				// One window for the whole tick: a rule that starts after the spread crossed a
				// minute must not skip ahead of the rules that started before it.
				const tickWindowEndMs = snapAlertWindowEndMs(tickStart)
				const enabledRows = yield* dbExecute((db) =>
					db.run(
						selectStoredAlertRules()
							.where(($) => [$.enabled.eq(true)])
							.orderBy(["updatedAt", "asc"]),
					),
				)
				if (laneName === "standard") {
					yield* Metric.update(AlertingMetrics.activeRulesGauge, enabledRows.length)
				}
				const rows = Arr.filter(enabledRows, (row) => alertSchedulerLaneOf(row) === laneName)

				// A rule is checked on its interval (a fifth of its window unless picked), not every tick.
				const { lastClaimedAt, limitFailures } = yield* loadClaims(rows)
				const dueRows = Arr.filter(rows, (row) =>
					isAlertRuleDue({
						ruleId: row.id,
						intervalMinutes: alertRuleIntervalMinutes(row),
						updatedAt: row.updatedAt,
						lastClaimedAt: lastClaimedAt.get(row.id),
						windowEndMs: tickWindowEndMs,
					}),
				)
				yield* Effect.annotateCurrentSpan({
					"maple.alerting.lane": laneName,
					"maple.alerting.rules_enabled": rows.length,
					"maple.alerting.rules_due": dueRows.length,
				})

				const prefetch = yield* loadTickPrefetch(dueRows)

				// Warm the org warehouse-config memo for the whole tick in one read,
				// before the per-rule forEach below fans out at concurrency 5.
				//
				// Without this, the fan-out is the worst possible shape for that memo:
				// `interleaveAlertRulesByOrg` deliberately puts consecutive rules on
				// DIFFERENT orgs (for fairness), so the five in-flight fibers miss on
				// five different orgs at once and none of them has written the memo yet
				// when the others look. Measured at 13,989 Postgres resolutions/day at
				// p50 632ms — ~2.4 hours of blocked wall time — against a 94% memo hit
				// rate, i.e. the misses are concurrency, not cache sizing.
				//
				// Best-effort: priming is an optimization, and a failure here must not
				// take down a tick that would otherwise resolve each config on demand.
				yield* orgChSettings
					.primeRuntimeConfigs(Arr.dedupe(Arr.map(dueRows, (row) => row.orgId)))
					.pipe(Effect.ignore({ log: "Warn", message: "Failed to prime alert runtime configs" }))

				// Incremented from fibers running under the concurrent per-rule forEach
				// below, so it must be a Ref rather than a mutable closure variable.
				const evaluationFailureCount = yield* Ref.make(0)
				const warehouseUnavailableSkips = yield* Ref.make(
					HashMap.empty<
						OrgId,
						{
							readonly rules: number
							readonly upstreamStatus: number | undefined
							readonly message: string
						}
					>(),
				)
				// Chunk makes concurrent appends immutable without copying the full buffer.
				const pendingChecks = yield* Ref.make(Chunk.empty<AlertChecksRow>())
				const issueBudget = yield* Ref.make(ISSUE_UPSERTS_PER_TICK)
				const pendingTriages = yield* Ref.make(Chunk.empty<MaybeEnqueueTriageInput>())
				const pushBudget = yield* makeIncidentPushBudget

				// Two housekeeping statements used to run per rule, inside the loop.
				// Both are gated to touch zero rows in steady state (to keep the
				// Electric shape quiet), but a zero-row statement still costs a full
				// dial under `DatabasePgLive` — ~2 dials × every rule × every minute.
				// The rules they need are accumulated here and applied set-based once
				// per tick instead. Refs for the same reason as `evaluationFailureCount`:
				// the forEach below runs at concurrency 5.
				//
				// Deliberately separate lists, because the two statements do not cover
				// the same rules: the self-heal delete is skipped on the multi-service
				// path (which returns early), while the error clear applies to every
				// rule that evaluated cleanly.
				const selfHealTargets = yield* Ref.make(
					Chunk.empty<{
						readonly orgId: OrgId
						readonly ruleId: AlertRuleId
						readonly grouped: boolean
						readonly staleGroupKeys: ReadonlyArray<string> | undefined
					}>(),
				)
				const clearErrorTargets = yield* Ref.make(
					Chunk.empty<{
						readonly orgId: OrgId
						readonly ruleId: AlertRuleId
					}>(),
				)

				const recordEvaluationFailure = Effect.fnUntraced(function* (
					row: StoredAlertRuleRow,
					error: { readonly message: string },
					failureCategory: string,
					failure: {
						readonly kind: AlertEvaluationErrorKind
						readonly durationMs: number
						/** The claim the failed check ran under. */
						readonly claimedAt: number
					},
					fields?: {
						readonly upstreamStatus?: number
						readonly quotaSetting?: string
						readonly pipe?: string
					},
				) {
					yield* Ref.update(evaluationFailureCount, (count) => count + 1)
					yield* Metric.update(AlertingMetrics.evaluationFailuresTotal, 1)
					yield* Effect.logError("Alert rule evaluation failed").pipe(
						Effect.annotateLogs({
							workerId,
							ruleId: row.id,
							orgId: row.orgId,
							failureCategory,
							errorKind: failure.kind,
							errorMessage: error.message,
							upstreamStatus: fields?.upstreamStatus,
							quotaSetting: fields?.quotaSetting,
							pipe: fields?.pipe,
						}),
					)
					yield* persistEvaluationError(row, error.message, failureCategory, true, failure)
					if (isQueryLimitFailure(failure.kind))
						yield* recordQueryLimitFailure(row, failure.claimedAt, failure.kind)
				})

				// The rule's query hit its time or memory limit. Three times in a row slows the rule to
				// the next interval with a larger limit, written without `updatedAt` so it is not an edit.
				const recordQueryLimitFailure = (
					row: StoredAlertRuleRow,
					claimedAt: number,
					kind: AlertEvaluationErrorKind,
				) =>
					Effect.gen(function* () {
						const counted = yield* dbExecute((db) =>
							db.run(
								PG.update(AlertRuleClaims)
									.set(($) => ({
										consecutiveLimitFailures: $.consecutiveLimitFailures.add(1),
									}))
									// Under this check's claim: an edit since replaced it and starts a fresh count.
									.where(($) => [$.ruleId.eq(row.id), $.lastScheduledAt.eq(claimedAt)])
									.returning(($) => ({ failures: $.consecutiveLimitFailures })),
							),
						)
						if ((counted[0]?.failures ?? 0) < SLOWDOWN_AFTER_LIMIT_FAILURES) return
						const fromMinutes = alertRuleIntervalMinutes(row)
						const toMinutes = nextSlowerAlertInterval(
							fromMinutes,
							row.windowMinutes,
							kind === "query_too_much_memory" ? "memory" : "time",
						)
						if (toMinutes === null) return
						const slowedAt = yield* now
						yield* dbExecute((db) =>
							db.transaction(
								Effect.andThen(
									db.run(
										PG.update(AlertRules)
											.set({ slowedIntervalMinutes: toMinutes, slowedAt })
											// Fenced on the version that failed: an edit since has its own fresh start.
											.where(($) => [
												$.orgId.eq(row.orgId),
												$.id.eq(row.id),
												$.updatedAt.eq(row.updatedAt),
											]),
									),
									db.run(
										PG.update(AlertRuleClaims)
											.set({ consecutiveLimitFailures: 0 })
											.where(($) => [$.ruleId.eq(row.id)]),
									),
								),
							),
						)
						yield* Metric.update(AlertingMetrics.rulesSlowedTotal, 1)
						yield* Effect.logWarning(
							"Alert rule slowed down after repeated query limit failures",
						).pipe(
							Effect.annotateLogs({
								workerId,
								ruleId: row.id,
								orgId: row.orgId,
								fromIntervalMinutes: fromMinutes,
								toIntervalMinutes: toMinutes,
							}),
						)
					}).pipe(
						// Best-effort like the error it follows: the rule still retries on its interval.
						Effect.ignore({
							log: "Warn",
							message: "Failed to record an alert rule query limit failure",
						}),
					)

				// The warehouse itself is down (a 5xx or unreachable backend): the rule is
				// fine, so this is a skip, not a failure. Logged once per org per tick.
				const recordWarehouseUnavailableSkip = Effect.fnUntraced(function* (
					row: StoredAlertRuleRow,
					error: { readonly message: string },
					failureCategory: string,
					upstreamStatus: number | undefined,
					durationMs: number,
				) {
					yield* Ref.update(warehouseUnavailableSkips, (skips) =>
						HashMap.set(skips, row.orgId, {
							rules: Option.match(HashMap.get(skips, row.orgId), {
								onNone: () => 1,
								onSome: (entry) => entry.rules + 1,
							}),
							upstreamStatus,
							message: error.message,
						}),
					)
					yield* Metric.update(AlertingMetrics.rulesSkippedTotal, 1)
					yield* persistEvaluationError(row, error.message, failureCategory, false, {
						kind: null,
						durationMs,
					})
				})

				const persistEvaluationError = Effect.fnUntraced(function* (
					row: StoredAlertRuleRow,
					rawMessage: string,
					failureCategory: string,
					ruleAtFault: boolean,
					failure: { readonly kind: AlertEvaluationErrorKind | null; readonly durationMs: number },
				) {
					const failedAt = yield* now
					const message = Str.slice(0, 500)(rawMessage)

					// Audit row: a failed evaluation is a check that produced no
					// observation — record it so the check history has no silent gaps.
					yield* Ref.update(
						pendingChecks,
						Chunk.append({
							OrgId: row.orgId,
							RuleId: row.id,
							GroupKey: UNGROUPED_GROUP_KEY,
							Timestamp: toIngestDateTime64(failedAt),
							Status: "error",
							SkipReason: "",
							SignalType: row.signalType,
							Comparator: row.comparator,
							Threshold: row.threshold,
							ObservedValue: null,
							SampleCount: 0,
							WindowMinutes: row.windowMinutes,
							WindowStart: toIngestDateTime64(tickWindowEndMs - row.windowMinutes * 60_000),
							WindowEnd: toIngestDateTime64(tickWindowEndMs),
							ConsecutiveBreaches: 0,
							ConsecutiveHealthy: 0,
							IncidentId: null,
							IncidentTransition: "none",
							EvaluationDurationMs: failure.durationMs,
							ErrorMessage: message,
							ErrorCategory: failureCategory,
							Level: "",
						}),
					)

					// An outage keeps the check row but not lastError, so the rule is not shown
					// as broken for a fault that is not its own.
					if (!ruleAtFault) return

					// Persist the failure to alert_rule_states so listRules/Electric can
					// surface it. Churn-gated (the states shape is Electric-synced): skip
					// when the same message was written within the heartbeat window, and
					// never clobber the state-machine counters in the conflict set.
					// Best-effort: recording a failure must not itself fail the tick.
					yield* Effect.gen(function* () {
						const state =
							(yield* dbExecute((db) =>
								db.run(
									PG.from(AlertRuleStates)
										.select("lastError", "lastEvaluatedAt")
										.where(($) => [
											$.orgId.eq(row.orgId),
											$.ruleId.eq(row.id),
											$.groupKey.eq(UNGROUPED_GROUP_KEY),
										])
										.limit(1),
								),
							))[0] ?? null
						const unchanged =
							state != null &&
							state.lastError === message &&
							state.lastEvaluatedAt != null &&
							failedAt - state.lastEvaluatedAt < STATE_HEARTBEAT_MS
						if (unchanged) return
						yield* dbExecute((db) =>
							db.run(
								PG.insertInto(AlertRuleStates)
									.values({
										orgId: row.orgId,
										ruleId: row.id,
										groupKey: UNGROUPED_GROUP_KEY,
										consecutiveBreaches: 0,
										consecutiveHealthy: 0,
										lastStatus: null,
										lastValue: null,
										lastSampleCount: null,
										lastEvaluatedAt: failedAt,
										lastError: message,
										lastErrorKind: failure.kind,
										updatedAt: failedAt,
									})
									.onConflictDoUpdate({
										target: ["orgId", "ruleId", "groupKey"],
										set: {
											lastError: message,
											lastErrorKind: failure.kind,
											lastEvaluatedAt: failedAt,
											updatedAt: failedAt,
										},
									}),
							),
						)
					}).pipe(
						Effect.tapError((persistError) =>
							Effect.logWarning("Failed to persist alert evaluation error").pipe(
								Effect.annotateLogs({
									ruleId: row.id,
									message: persistError.message,
								}),
							),
						),
						Effect.ignore,
					)
				})

				// No claim and no evaluation starts after `deadline`, and an evaluation
				// cannot run past it, so a rule's warehouse work ends before its claim
				// (dated at or after tickStart) expires and the next tick re-claims it.
				// Rules not started are left unclaimed or expire, and run next tick.
				const deadline =
					tickStart + Math.min(lane.tickBudgetMs(), lane.lockTtlMs - SCHEDULER_LOCK_MARGIN_MS)
				const deferredRules = yield* Ref.make(0)
				const deferRules = (count: number) => Ref.update(deferredRules, (n) => n + count)
				// Claims released after the pool drains, so these rules are due next tick: won but
				// never started, failed, or (with their earlier claim) never claimed this tick.
				const retryClaims = yield* Ref.make(Chunk.empty<{ id: AlertRuleId; timestamp: number }>())
				const retryUnclaimed = (chunk: ReadonlyArray<StoredAlertRuleRow>) =>
					Ref.update(
						retryClaims,
						Chunk.appendAll(
							Chunk.fromIterable(
								Arr.filterMap(chunk, (row) => {
									// A live claim belongs to another tick still evaluating the rule.
									const claimedAt = lastClaimedAt.get(row.id) ?? 0
									return claimedAt > 0 && claimedAt < tickStart - lane.lockTtlMs
										? Result.succeed({ id: row.id, timestamp: claimedAt })
										: Result.failVoid
								}),
							),
						),
					)
				const evaluatedRules = yield* Ref.make(0)
				// Orgs whose warehouse was down (5xx or unreachable) on a rule this tick.
				// Their other rules are skipped rather than evaluated: each would fail the
				// same way while holding one of the five evaluation lanes. A timeout does
				// not trip it: that may be one rule's query or the tick's own deadline.
				const unavailableOrgs = yield* Ref.make(HashSet.empty<OrgId>())
				const markOrgUnavailable = (orgId: OrgId) => Ref.update(unavailableOrgs, HashSet.add(orgId))

				// A budget has no rolling window to snap. It is judged at its claim's own time, which
				// is what its incident's `firstTriggeredAt` records: the two name the same period.
				const evaluateBeforeDeadline = (
					row: StoredAlertRuleRow,
					rule: NormalizedRule,
					claimedAt: number,
				) =>
					Effect.flatMap(now, (startedAt) =>
						evaluateRule(
							row.orgId,
							rule,
							rule.costBudget === null ? tickWindowEndMs : claimedAt,
						).pipe(
							Effect.timeoutOrElse({
								duration: Duration.millis(
									Math.max(0, Math.min(lane.evalTimeoutMs(row), deadline - startedAt)),
								),
								orElse: () =>
									Effect.fail(
										new QueryEngineTimeoutError({
											message: "Alert evaluation exceeded the scheduler tick deadline",
										}),
									),
							}),
						),
					)

				// A rule whose claim this tick won. `timestamp` is its chunk's claim time,
				// which processEvaluation stamps on state and incident rows.
				const evaluateClaimedRule = (row: StoredAlertRuleRow, timestamp: number, startedAt: number) =>
					Effect.gen(function* () {
						// Uptime rules never read the warehouse, so its outage does not skip them.
						if (row.signalType !== "uptime" && row.signalType !== "anomaly") {
							const unavailable = yield* Ref.get(unavailableOrgs)
							if (HashSet.has(unavailable, row.orgId)) {
								return yield* new WarehouseUpstreamError({
									message: "Skipped: this org's warehouse failed earlier in the tick",
									pipeName: "alertEvaluation",
								})
							}
						}
						const ruleStart = yield* now
						const normalized = yield* normalizeRuleRow(row)
						const stateWrites: RuleStateWrites = yield* Ref.make(emptyRuleStateBuffer)
						const flushingStates = withRuleStateFlush(
							{ ruleId: row.id, claimedAt: timestamp, ruleUpdatedAt: row.updatedAt },
							stateWrites,
							pendingChecks,
						)

						if (normalized.serviceNames.length > 1 && normalized.signalType !== "anomaly") {
							const serviceRules = yield* perServiceRules(normalized)
							yield* Effect.forEach(serviceRules, ({ groupKey, rule }) =>
								Effect.gen(function* () {
									const observations = yield* evaluateBeforeDeadline(row, rule, timestamp)
									// A service with no rows at all used to be dropped here,
									// which left its open incident frozen for as long as it
									// stayed quiet. An empty window is an observation too,
									// the same one the ungrouped path derives, and its open
									// incident goes through the liveness gate like any other.
									const evaluation =
										observations[0]?.evaluation ??
										applyEvaluationLogic(rule, {
											value: null,
											sampleCount: 0,
											hasData: false,
										})
									yield* recordEvaluationStatus(evaluation)
									yield* processEvaluation(
										row,
										normalized,
										evaluation,
										groupKey,
										timestamp,
										pendingChecks,
										issueBudget,
										pendingTriages,
										pushBudget,
										prefetch,
										stateWrites,
										tickWindowEndMs,
									)
								}),
							).pipe(flushingStates)

							yield* resolveOrphanedGroupIncidents(
								row.orgId,
								normalized.id,
								normalized,
								HashSet.fromIterable(normalized.serviceNames),
								timestamp,
								prefetch.openIncidentsForRule(row.orgId, row.id),
								pushBudget,
							)
							yield* Metric.update(
								AlertingMetrics.ruleEvaluationDurationMs,
								(yield* now) - ruleStart,
							)
							return
						}

						// Uniform grouped/ungrouped path. `evaluateRule` returns one
						// outcome per group already keyed in storage vocabulary: a single
						// UNGROUPED_GROUP_KEY entry (with a no-data fallback) when the
						// compiled plan is ungrouped. So both shapes flow through the
						// same loop with no key translation here.
						const results = yield* evaluateBeforeDeadline(row, normalized, timestamp)
						// An uptime rule has no plan; it is keyed by its monitor's service when linked.
						// An anomaly rule is always keyed by anomaly incident.
						const grouped =
							normalized.signalType === "anomaly"
								? true
								: normalized.signalType === "uptime"
									? Arr.some(
											results,
											(r) =>
												r.groupKey !== UNGROUPED_GROUP_KEY &&
												r.groupKey !== UPTIME_CERTIFICATE_GROUP_KEY,
										)
									: isGroupedPlan(normalized.compiledPlan)
						const excludeSet = HashSet.fromIterable(normalized.excludeServiceNames)
						const eligible = grouped
							? Arr.filter(results, (r) => !HashSet.has(excludeSet, r.groupKey))
							: results

						yield* Effect.forEach(eligible, ({ evaluation: observed, groupKey }) =>
							Effect.gen(function* () {
								// A budget's incident belongs to the period it opened in.
								const evaluation =
									normalized.costBudget === null
										? observed
										: closeLastPeriod(
												normalized.costBudget,
												observed,
												prefetch.openIncidentFor(row.orgId, row.id, groupKey)
													?.firstTriggeredAt ?? null,
												timestamp,
											)
								yield* recordEvaluationStatus(evaluation)
								yield* processEvaluation(
									row,
									normalized,
									evaluation,
									groupKey,
									timestamp,
									pendingChecks,
									issueBudget,
									pendingTriages,
									pushBudget,
									prefetch,
									stateWrites,
									tickWindowEndMs,
								)
							}),
						).pipe(flushingStates)

						const evaluatedGroups = HashSet.fromIterable(Arr.map(eligible, (r) => r.groupKey))
						// A group resolved by hand that left the results has nothing left to measure,
						// which ends its quiet as a check that read no data does. Back, it opens again.
						const departedQuietIds = Arr.filterMap(
							prefetch.quietGroupsForRule(row.orgId, row.id),
							(quiet) =>
								HashSet.has(evaluatedGroups, quiet.groupKey)
									? Result.failVoid
									: Result.succeed(quiet.id),
						)
						if (Arr.isReadonlyArrayNonEmpty(departedQuietIds)) {
							yield* writeUnderClaim(
								{ ruleId: row.id, claimedAt: timestamp, ruleUpdatedAt: row.updatedAt },
								(db) =>
									db.run(
										PG.update(AlertIncidents)
											.set({ quietSince: null })
											.where(($) => [
												$.orgId.eq(row.orgId),
												$.id.in_(...departedQuietIds),
											]),
									),
							)
						}
						// An anomaly rule's source reports every open incident it still owns, so a missing
						// group was closed elsewhere; never probe the warehouse for it.
						// A routed rule's group that left the results holds its episode the same way an
						// orphaned incident would; end it when the liveness gate believes the absence.
						const routedQuiet = Arr.isReadonlyArrayNonEmpty(prefetch.flowsFor(row.orgId, row.id))
							? Arr.flatMap(prefetch.stateKeysForRule(row.orgId, row.id), (key) => {
									const quiet = prefetch.stateFor(row.orgId, row.id, key)
									return quiet !== null &&
										quiet.signalSince !== null &&
										!HashSet.has(evaluatedGroups, key)
										? [{ groupKey: key, signalSince: quiet.signalSince }]
										: []
								})
							: []
						yield* Effect.forEach(
							routedQuiet,
							(quiet) =>
								signalEpisodeQuietEnded(
									row.orgId,
									normalized,
									quiet.groupKey,
									quiet.signalSince,
									timestamp,
								).pipe(
									Effect.flatMap((ended) =>
										ended
											? // Fenced to the episode the probe read: a newer one for the group stays.
												dbExecute((db) =>
													db.transaction(
														closeSignalEpisode(
															db,
															{
																orgId: row.orgId,
																ruleId: row.id,
																groupKey: quiet.groupKey,
																severity: normalized.severity,
																value: null,
																labels: {},
																nowMs: timestamp,
															},
															quiet.signalSince,
														),
													),
												)
											: Effect.void,
									),
								),
							{ discard: true },
						)
						if (normalized.signalType !== "anomaly") {
							yield* resolveOrphanedGroupIncidents(
								row.orgId,
								normalized.id,
								normalized,
								evaluatedGroups,
								timestamp,
								prefetch.openIncidentsForRule(row.orgId, row.id),
								pushBudget,
							)
						}

						// Self-heal state rows whose key shape contradicts the rule's
						// groupedness: a grouped rule can never legitimately own an
						// ungrouped row (left behind when this rule evaluated ungrouped,
						// or by recordEvaluationFailure), and vice versa. Orphan resolution
						// above only deletes incident-backed rows. Zero rows touched in
						// steady state, so the Electric shape stays quiet.
						//
						// Applied set-based after the loop (see `flushRuleStateHousekeeping`). Safe to
						// defer: it is scoped to this rule and this rule's own writes are
						// already done, so end-of-tick is the same state it would have seen
						// here.
						// An anomaly rule keeps its heartbeat and the groups reported this tick; `observe`
						// reports a group while its incident is open, so the rest are anomalies long gone.
						// An uptime rule owns its monitor's row beside its certificate's, and an SLO rule its
						// burn's beside its budget's: both key shapes, so they too drop only the groups they
						// stopped reporting.
						const staleGroupKeys =
							normalized.signalType === "anomaly" ||
							normalized.signalType === "uptime" ||
							normalized.signalType === "slo_burn_rate"
								? Arr.filter(
										prefetch.stateKeysForRule(row.orgId, row.id),
										(key) => !HashSet.has(evaluatedGroups, key),
									)
								: undefined
						yield* Ref.update(
							selfHealTargets,
							Chunk.append({ orgId: row.orgId, ruleId: row.id, grouped, staleGroupKeys }),
						)

						yield* Metric.update(
							AlertingMetrics.ruleEvaluationDurationMs,
							(yield* now) - ruleStart,
						)
					}).pipe(
						// The rule evaluated cleanly: clear any stored evaluation error.
						// Conditional on lastError IS NOT NULL so healthy steady-state
						// ticks touch zero rows (no Electric shape churn). This also
						// covers grouped/multi-service rules, whose "__total__" error row
						// is never revisited by upsertState.
						//
						// Accumulated and applied set-based after the loop. Only rules that
						// reach here are cleared, so a rule that failed this tick keeps the
						// `lastError` that `recordEvaluationFailure` just wrote for it.
						Effect.tap(() =>
							Ref.update(clearErrorTargets, Chunk.append({ orgId: row.orgId, ruleId: row.id })),
						),
						// A rule that did not finish cleanly retries next tick, not a full interval later,
						// unless its query hit its limit: it would only hit it again.
						Effect.tapCause((cause) =>
							Option.exists(Cause.findErrorOption(cause), (error) =>
								isQueryLimitFailure(evaluationErrorKind(error)),
							)
								? Effect.void
								: Ref.update(retryClaims, Chunk.append({ id: row.id, timestamp })),
						),
						// Not an evaluation failure: the tick that re-claimed the rule owns
						// its state now, so record nothing and leave the rest to it.
						Effect.catchTag("@maple/alerts/AlertRuleClaimLostError", (lost) =>
							Effect.logWarning(
								"Alert rule claim lost mid-evaluation; stopping this rule",
							).pipe(
								Effect.annotateLogs({
									workerId,
									ruleId: lost.ruleId,
									claimedAt: lost.claimedAt,
									currentClaimAt: lost.currentClaimAt ?? undefined,
								}),
							),
						),
						Effect.catch((error) =>
							Option.match(warehouseOutageOf(error), {
								onSome: (outage) =>
									markOrgUnavailable(row.orgId).pipe(
										Effect.andThen(
											Effect.flatMap(now, (failedAt) =>
												recordWarehouseUnavailableSkip(
													row,
													outage,
													outage.error.code,
													outage.upstreamStatus,
													failedAt - startedAt,
												),
											),
										),
									),
								onNone: () =>
									Effect.flatMap(now, (failedAt) =>
										recordEvaluationFailure(
											row,
											{ message: evaluationErrorMessage(error) },
											error.error.code,
											{
												kind: evaluationErrorKind(error),
												durationMs: failedAt - startedAt,
												claimedAt: timestamp,
											},
											"pipeName" in error
												? {
														pipe: error.pipeName,
														...(isWarehouseQuotaExceeded(error)
															? {
																	quotaSetting: error.setting,
																}
															: undefined),
														...(hasUpstreamStatus(error) &&
														error.upstreamStatus !== undefined
															? {
																	upstreamStatus: error.upstreamStatus,
																}
															: undefined),
													}
												: undefined,
										),
									),
							}),
						),
						// A crash in one rule must not end the tick for every rule after it.
						Effect.catchDefect((defect) =>
							Effect.logError("Alert rule evaluation crashed").pipe(
								Effect.annotateLogs({
									ruleId: row.id,
									orgId: row.orgId,
									cause: summarizeCause(Cause.die(defect)),
								}),
								Effect.andThen(
									Effect.flatMap(now, (failedAt) =>
										recordEvaluationFailure(
											row,
											{ message: "Internal error while evaluating this rule" },
											"defect",
											{
												kind: "other",
												durationMs: failedAt - startedAt,
												claimedAt: timestamp,
											},
										),
									),
								),
							),
						),
					)

				// Rolling pool: a lane that frees pulls the next claimed rule, and the
				// next chunk is claimed only when the current one is fully handed out.
				// Lock ages stay bounded by a chunk's queueing, as before, but one slow
				// rule no longer idles the other lanes until its chunk drains.
				// Space rule starts across the spread so a tick is not one warehouse CPU burst.
				// Windows snap to the minute, so a later start reads the same data; a tick that
				// starts late gets a shorter spread, never deferrals.
				const spreadStart = yield* now
				const spreadMs = Math.max(
					0,
					Math.min(runtime.schedulerSpreadMs(), deadline - SCHEDULER_SPREAD_TAIL_MS - spreadStart),
				)
				const startSpacingMs = dueRows.length > 0 ? spreadMs / dueRows.length : 0
				yield* Effect.annotateCurrentSpan("maple.alerting.spread_ms", Math.round(spreadMs))
				const waitForStartSlot = (index: number) =>
					Effect.flatMap(now, (time) => {
						const waitMs = spreadStart + index * startSpacingMs - time
						return waitMs > 0 ? Effect.sleep(Duration.millis(waitMs)) : Effect.void
					})

				yield* Stream.fromIterable(
					Arr.chunksOf(
						interleaveAlertRulesByOrg(orderAlertRulesByLastClaim(dueRows, lastClaimedAt)),
						lane.claimChunkSize,
					),
				).pipe(
					Stream.mapEffect((chunk) =>
						Effect.gen(function* () {
							const timestamp = yield* now
							if (timestamp >= deadline) {
								yield* deferRules(chunk.length)
								yield* retryUnclaimed(chunk)
								return []
							}
							// A failed claim skips this chunk; its rules are claimed next tick.
							const skipChunk = (cause: Cause.Cause<unknown>) =>
								Effect.logError("Alert rule chunk claim failed").pipe(
									Effect.annotateLogs({
										chunkSize: chunk.length,
										cause: summarizeCause(cause),
									}),
									Effect.andThen(deferRules(chunk.length)),
									Effect.andThen(retryUnclaimed(chunk)),
									Effect.as([]),
								)
							const claimed = yield* claimRuleChunk(chunk, timestamp, lane.lockTtlMs).pipe(
								Effect.catch((error) => skipChunk(Cause.fail(error))),
								Effect.catchDefect((defect) => skipChunk(Cause.die(defect))),
							)
							const claimedIds = new Set(Arr.map(claimed, (row) => row.id))
							return Arr.map(
								Arr.filter(chunk, (row) => claimedIds.has(row.id)),
								(row) => ({ row, timestamp }),
							)
						}),
					),
					Stream.flattenIterable,
					// One at a time, so the next chunk is claimed only when its first rule's slot comes up.
					Stream.mapEffect((claimed, index) => Effect.as(waitForStartSlot(index), claimed)),
					Stream.mapEffect(
						({ row, timestamp }) =>
							Effect.flatMap(now, (startedAt) =>
								startedAt + lane.startRoomMs(row) >= deadline
									? deferRules(1).pipe(
											Effect.andThen(
												Ref.update(
													retryClaims,
													Chunk.append({ id: row.id, timestamp }),
												),
											),
										)
									: evaluateClaimedRule(row, timestamp, startedAt).pipe(
											Effect.andThen(Ref.update(evaluatedRules, (n) => n + 1)),
										),
							),
						{ concurrency: lane.concurrency, unordered: true },
					),
					Stream.runDrain,
				)

				const claimsToRelease = yield* Ref.get(retryClaims)
				yield* releaseClaims(Chunk.toReadonlyArray(claimsToRelease)).pipe(
					Effect.withSpan("AlertsService.releaseClaims"),
				)

				// Every rule's writes are done and its claims released; triage overlaps the tail and
				// is joined before returning, since a fiber that outlives a Worker invocation is cancelled.
				const triagesToStart = yield* Ref.get(pendingTriages)
				const triages = yield* forkRequestScoped(
					startPendingTriages(Chunk.toReadonlyArray(triagesToStart)),
				)
				const deferred = yield* Ref.get(deferredRules)
				yield* Effect.annotateCurrentSpan("maple.alerting.rules_deferred", deferred)
				if (deferred > 0) {
					yield* Effect.logWarning("Alert scheduler tick deadline reached").pipe(
						Effect.annotateLogs({ workerId, deferredRules: deferred }),
					)
				}

				// One warning per org for a warehouse outage, however many of its rules it hit.
				const unavailable = yield* Ref.get(warehouseUnavailableSkips)
				const unavailableSkipCount = HashMap.reduce(unavailable, 0, (n, entry) => n + entry.rules)
				yield* Effect.annotateCurrentSpan(
					"maple.alerting.rules_skipped_warehouse_unavailable",
					unavailableSkipCount,
				)
				yield* Effect.forEach(
					unavailable,
					([orgId, entry]) =>
						Effect.logWarning("Alert rule evaluations skipped: warehouse unavailable").pipe(
							Effect.annotateLogs({
								workerId,
								orgId,
								skippedRules: entry.rules,
								upstreamStatus: entry.upstreamStatus,
								errorMessage: entry.message,
							}),
						),
					{ discard: true },
				)

				const selfHeal = yield* Ref.get(selfHealTargets)
				const clearErrors = yield* Ref.get(clearErrorTargets)
				const housekeeping = flushRuleStateHousekeeping(
					Chunk.toReadonlyArray(selfHeal),
					Chunk.toReadonlyArray(clearErrors),
					tickStart,
					limitFailures,
				).pipe(Effect.withSpan("AlertsService.flushRuleStateHousekeeping"))

				// One card per rule for everything its share held back, in place of
				// the banners themselves. After the whole rule loop, so a rule that
				// broke across forty groups is one digest rather than one per chunk.
				// Best-effort like every other push: a digest is a courtesy, and it
				// must never fail the tick that produced it.
				const suppressedRules = yield* pushBudget.suppressed
				const digests = Effect.forEach(
					suppressedRules,
					(rule) =>
						mobilePush
							.notifyIncidentDigest(rule)
							.pipe(
								Effect.timeout("20 seconds"),
								Effect.catchCause((cause) =>
									Cause.hasInterruptsOnly(cause) ? Effect.interrupt : Effect.void,
								),
							),
					{ concurrency: 4, discard: true },
				).pipe(Effect.withSpan("AlertsService.notifyIncidentDigests"))

				// Monitors created before backing rules existed get theirs; evaluated from the next tick.
				const backfillUptimeRules = uptimeAlerts.backfillRules.pipe(
					Effect.catch((error) =>
						Effect.logWarning("Uptime rule backfill failed").pipe(
							Effect.annotateLogs({ error: error.message }),
						),
					),
				)

				const sweepDisabledRules = Effect.gen(function* () {
					const disabledRulesWithOpenIncidents = yield* dbExecute((db) =>
						db.run(
							PG.from(AlertIncidents, "i")
								.innerJoin(AlertRules, "r", (incident, rule) =>
									incident.ruleId.eq(rule.id).and(incident.orgId.eq(rule.orgId)),
								)
								.select(($) => ({ ruleId: $.ruleId, orgId: $.orgId }))
								.where(($) => [$.status.eq("open"), $.flowId.isNull(), $.r.enabled.eq(false)])
								.distinct(),
						),
					)
					yield* Effect.forEach(disabledRulesWithOpenIncidents, ({ ruleId, orgId }) =>
						Effect.gen(function* () {
							const ruleRow = (yield* dbExecute((db) =>
								db.run(
									selectStoredAlertRules()
										.where(($) => [$.orgId.eq(orgId), $.id.eq(ruleId)])
										.limit(1),
								),
							))[0]
							if (ruleRow == null) return
							const normalized = yield* normalizeRuleRow(ruleRow)
							// Budgeted: a sweep that resolves every incident of every
							// disabled rule is exactly the shape that storms phones.
							yield* resolveStaleIncidents(orgId, normalized.id, normalized, {
								resolveAll: true,
								pushBudget,
							})
						}).pipe(isolate("Disabled alert rule sweep failed", { ruleId, orgId })),
					)
				})

				// The history rows go out on their own fiber so a stalled insert never holds the
				// delivery drain; runSchedulerTick joins it before the tick returns.
				const accumulatedChecks = yield* Ref.getAndSet(pendingChecks, Chunk.empty())
				const checkIngestFiber = yield* forkRequestScoped(
					ingestAlertChecks(Chunk.toReadonlyArray(accumulatedChecks)),
				)
				yield* Ref.set(checkIngest, Option.some(checkIngestFiber))

				// Every rule's writes are done, and these steps do not read each other's writes:
				// disabled rules are never in the housekeeping lists, and the sweep only resolves,
				// which adds nothing to the digests. Run together; a failure still fails the tick.
				// One lane sweeps, so two lanes never resolve the same disabled rule's incidents.
				const tail = yield* Effect.all(
					Arr.map(
						laneName === "standard"
							? [housekeeping, digests, sweepDisabledRules, backfillUptimeRules]
							: [housekeeping, digests],
						Effect.exit,
					),
					{ concurrency: "unbounded" },
				)
				yield* Effect.forEach(tail, (exit) => exit, { discard: true })

				yield* Fiber.join(triages)

				const evaluatedCount = yield* Ref.get(evaluatedRules)
				yield* Metric.update(AlertingMetrics.rulesEvaluatedTotal, evaluatedCount)
				return {
					evaluatedCount,
					evaluationFailureCount: yield* Ref.get(evaluationFailureCount),
					warehouseUnavailableSkipCount: unavailableSkipCount,
					deferredCount: deferred,
				}
			})

			/**
			 * The org's members and admins, or null to page everyone resolved: no directory on this
			 * deployment, one that could not be read, or one that listed nobody (delivery then decides).
			 */
			const memberDirectory = (orgId: OrgId) =>
				orgMembers.listMembers(orgId).pipe(
					Effect.map((members): MemberDirectory | null =>
						members.length === 0
							? null
							: {
									memberIds: new Set(Arr.map(members, (member) => member.userId)),
									adminIds: Arr.getSomes(
										Arr.map(
											Arr.filter(
												members,
												(member) =>
													member.role !== undefined &&
													Policy.can(
														Policy.grantsOf([member.role]),
														"members:manage",
													),
											),
											(member) => decodeUserIdOption(member.userId),
										),
									),
								},
					),
					Effect.catchTags({
						"@maple/http/errors/AlertMemberDirectoryNotConfiguredError": () =>
							Effect.succeed(null),
						"@maple/http/errors/AlertMemberDirectoryUnavailableError": () =>
							Effect.as(
								Effect.logWarning("Member directory unavailable at an escalation step"),
								null,
							),
					}),
				)

			/**
			 * The silence covering a run's incident now, if any; a due step under one is deferred. A rule
			 * whose stored config no longer decodes cannot be matched, and its chain keeps paging.
			 */
			const activeSilenceForEscalation = Effect.fn("AlertsService.activeSilenceForEscalation")(
				function* (row: EscalationWorkRow, nowMs: number) {
					const ruleRows = yield* dbExecute((db) =>
						db.run(
							selectStoredAlertRules()
								.where(($) => [$.orgId.eq(row.orgId), $.id.eq(row.ruleId)])
								.limit(1),
						),
					)
					const ruleRow = ruleRows[0]
					if (ruleRow === undefined) return null
					const rule = yield* normalizeRuleRow(ruleRow).pipe(
						Effect.asSome,
						Effect.catchTag("@maple/http/errors/AlertRuleStoredConfigInvalidError", (error) =>
							Effect.logWarning(
								"Escalation silence check skipped: the rule's config is invalid",
							).pipe(
								Effect.annotateLogs({
									ruleId: row.ruleId,
									runId: row.id,
									error: error.message,
								}),
								Effect.as(Option.none<NormalizedRule>()),
							),
						),
					)
					if (Option.isNone(rule)) return null
					return yield* findActiveSilence(
						row.orgId,
						rule.value,
						row.groupKey,
						row.labelsJson,
						nowMs,
					)
				},
			)

			/** One step of a run: plan from the row, then a conditional write that only one tick can win. */
			const advanceEscalationStep = Effect.fn("AlertsService.advanceEscalationStep")(function* (
				row: EscalationWorkRow,
				nowMs: number,
				directoryOf: (orgId: OrgId) => Effect.Effect<MemberDirectory | null>,
				/** Every earlier step of this pass was skipped just now: the pass has reached nobody. */
				isPassUnreached: boolean,
			) {
				yield* Effect.annotateCurrentSpan({
					orgId: row.orgId,
					"maple.escalation.run_id": row.id,
					"maple.escalation.chain_id": row.chainId,
					"maple.alert.incident_id": row.incidentId,
				})
				const unsilenced = planEscalationWork(row, false, nowMs)
				// Only a step about to go out asks whether a silence covers the incident: one rule read.
				const silence =
					unsilenced.kind === "send" ? yield* activeSilenceForEscalation(row, nowMs) : null
				const plan = silence === null ? unsilenced : planEscalationWork(row, true, nowMs)
				yield* Effect.annotateCurrentSpan({
					"maple.escalation.silenced": silence !== null,
					...(silence === null ? undefined : { "maple.alert_silence.id": silence.id }),
				})
				const done = (outcome: EscalationApplyOutcome) => ({
					outcome,
					next: Option.none<EscalationWorkRow>(),
				})
				if (plan.kind === "wait") return done("idle")
				if (plan.kind !== "send") {
					const settled = yield* dbExecute((db) =>
						db.transaction(
							applyEscalationPlan(db, {
								row,
								plan,
								nowMs,
								enabled: new Set<AlertDestinationId>(),
								makeDeliveryId: makeUuid,
							}),
						),
					)
					yield* Effect.annotateCurrentSpan({
						"maple.escalation.plan": plan.kind,
						"maple.escalation.outcome": settled,
					})
					return done(settled)
				}
				const step = plan.step
				const enabled = yield* dbExecute((db) =>
					enabledDestinationIds(db, row.orgId, stepDestinationIds(step)),
				)
				// A pass ending having reached nobody, on this run or on this pass of it: if this step
				// reaches nobody either, admins are paged.
				const isLastChance =
					(row.stepsSent === 0 || row.stepIndex === 0 || isPassUnreached) && !continuesPass(plan)
				const pagesPeople = Arr.some(step.targets, (target) => target.type !== "destination")
				const directory =
					pagesPeople || (isLastChance && enabled.size === 0) ? yield* directoryOf(row.orgId) : null
				const memberIds = directory?.memberIds ?? null
				// Who is on call is read now, at step time, not when the chain was saved.
				const resolved = yield* dbExecute((db) =>
					loadStepRecipients(db, row.orgId, step, nowMs, directMessageConnectors, memberIds),
				)
				const paged = withoutDepartedMembers(resolved, memberIds)
				if (paged.missingUserIds.length > 0) {
					yield* Effect.annotateCurrentSpan(
						"maple.escalation.recipients_missing",
						paged.missingUserIds.length,
					)
					yield* Effect.logWarning("Escalation step targets people who left the organization").pipe(
						Effect.annotateLogs({
							runId: row.id,
							incidentId: row.incidentId,
							userIds: Arr.join(paged.missingUserIds, ","),
						}),
					)
				}
				if (paged.gapScheduleIds.length > 0) {
					yield* Effect.annotateCurrentSpan("maple.escalation.oncall_gap", true)
					yield* Effect.logWarning("Escalation step targets a schedule with nobody on call").pipe(
						Effect.annotateLogs({
							runId: row.id,
							incidentId: row.incidentId,
							scheduleIds: Arr.join(paged.gapScheduleIds, ","),
						}),
					)
				}
				const reachesNobody = enabled.size === 0 && paged.recipients.length === 0
				const admins: ReadonlyArray<MemberRecipient> =
					reachesNobody && isLastChance
						? Arr.map(directory?.adminIds ?? [], (userId) => ({ userId, channel: "email" }))
						: []
				if (reachesNobody && isLastChance) {
					yield* Effect.annotateCurrentSpan("maple.escalation.last_resort_admins", admins.length)
					yield* Effect.logError("Escalation chain reached nobody; paging the org's admins").pipe(
						Effect.annotateLogs({
							runId: row.id,
							incidentId: row.incidentId,
							admins: admins.length,
						}),
					)
				}
				const outcome = yield* dbExecute((db) =>
					db.transaction(
						applyEscalationPlan(db, {
							row,
							plan,
							nowMs,
							enabled,
							recipients: admins.length > 0 ? admins : paged.recipients,
							gapScheduleNames: paged.gapScheduleNames,
							lastResort: admins.length > 0,
							makeDeliveryId: makeUuid,
						}),
					),
				)
				yield* Effect.annotateCurrentSpan({
					"maple.escalation.plan": plan.kind,
					"maple.escalation.outcome": outcome,
					"maple.escalation.step": plan.stepIndex + 1,
					"maple.escalation.pass": plan.passIndex + 1,
					"maple.escalation.lateness_ms": nowMs - row.nextStepAt,
					"maple.escalation.targets": enabled.size,
					"maple.escalation.users_paged": admins.length > 0 ? admins.length : paged.userIds.length,
				})
				// A step that reached nobody mid-pass left the run on its next step, due as it was.
				return outcome === "skipped" && plan.next.kind === "step" && continuesPass(plan)
					? {
							outcome,
							next: Option.some<EscalationWorkRow>({
								...row,
								status: "active",
								stepIndex: plan.next.stepIndex,
								passIndex: plan.next.passIndex,
							}),
						}
					: done(outcome)
			})

			/** One run: its due step, then straight on through the steps of the pass that reach nobody. */
			const advanceEscalationRun = (
				row: EscalationWorkRow,
				nowMs: number,
				directoryOf: (orgId: OrgId) => Effect.Effect<MemberDirectory | null>,
				isPassUnreached = false,
			): Effect.Effect<
				EscalationApplyOutcome,
				Effect.Error<ReturnType<typeof advanceEscalationStep>>
			> =>
				Effect.flatMap(
					advanceEscalationStep(row, nowMs, directoryOf, isPassUnreached),
					({ outcome, next }) =>
						Option.match(next, {
							onNone: () => Effect.succeed(outcome),
							// Only a skip leads here, so the pass stays unreached if it was from its first step.
							onSome: (nextRow) =>
								advanceEscalationRun(
									nextRow,
									nowMs,
									directoryOf,
									row.stepIndex === 0 || isPassUnreached,
								),
						}),
				)

			/** Sends every due escalation step, so the drain that follows delivers it this tick. */
			const advanceEscalations = Effect.fn("AlertsService.advanceEscalations")(function* () {
				const nowMs = yield* now
				const work = yield* dbExecute((db) => selectEscalationWork(db, nowMs))
				// One directory read per org and tick, however many of its runs are due.
				const directories = yield* Cache.make({ lookup: memberDirectory, capacity: 256 })
				const directoryOf = (orgId: OrgId) => Cache.get(directories, orgId)
				const outcomes = yield* Effect.forEach(
					work,
					(row) =>
						advanceEscalationRun(row, nowMs, directoryOf).pipe(
							Effect.catchCause((cause) =>
								Cause.hasInterruptsOnly(cause)
									? Effect.interrupt
									: Effect.logError("Escalation step failed").pipe(
											Effect.annotateLogs({
												runId: row.id,
												incidentId: row.incidentId,
												cause: summarizeCause(cause),
											}),
											Effect.as("failed" as const),
										),
							),
						),
					{ concurrency: 4 },
				)
				const sent = Arr.filter(outcomes, (outcome) => outcome === "sent").length
				yield* Effect.annotateCurrentSpan({
					"maple.escalation.runs": work.length,
					"maple.escalation.sent": sent,
					"maple.escalation.failed": Arr.filter(outcomes, (outcome) => outcome === "failed").length,
				})
				return sent
			})

			// Deliveries drain even when evaluation fails, so a broken rule pass
			// never holds back notifications already queued. The failure is raised
			// after the drain.
			const runSchedulerTick = Effect.fn("AlertsService.runSchedulerTick")(function* (
				lane: AlertSchedulerLane = "standard",
			) {
				const tickStart = yield* now
				// The standard lane runs every minute, so it alone also advances escalations, drains
				// deliveries (on its own 20s budget) and pages members; the long-query lane only evaluates.
				const ownsQueues = lane === "standard"
				const checkIngest = yield* Ref.make(Option.none<Fiber.Fiber<number>>())
				const evaluation = yield* Effect.exit(evaluateScheduledRules(lane, checkIngest))
				// The alert_checks ingest runs beside the drain and is joined even when the drain fails,
				// so no write outlives the tick.
				const joinCheckIngest = Effect.flatMap(Ref.get(checkIngest), (fiber) =>
					Option.match(fiber, { onNone: () => Effect.succeed(0), onSome: Fiber.join }),
				)
				// Escalations advance after evaluation (which may have resolved an incident) and before
				// the drain (which then sends the step this tick).
				if (ownsQueues) {
					yield* advanceEscalations().pipe(isolate("Escalation advance failed", {}))
				}
				const delivery = yield* Effect.exit(
					ownsQueues
						? processQueuedDeliveries()
						: Effect.succeed({ processedCount: 0, failureCount: 0 }),
				)
				const alertChecksDroppedCount = yield* joinCheckIngest
				yield* Effect.annotateCurrentSpan(
					"maple.alerting.alert_checks_dropped",
					alertChecksDroppedCount,
				)
				// People an escalation step paged, after the destinations the same step queued.
				if (ownsQueues) {
					yield* memberNotifier.drain.pipe(isolate("Escalation member paging failed", {}))
				}
				const deliveryResult = yield* delivery
				const evaluated = yield* evaluation
				yield* Effect.annotateCurrentSpan("maple.alerting.rules_deferred", evaluated.deferredCount)
				yield* Metric.update(AlertingMetrics.tickDurationMs, (yield* now) - tickStart)
				return {
					...evaluated,
					processedCount: deliveryResult.processedCount,
					deliveryFailureCount: deliveryResult.failureCount,
					alertChecksDroppedCount,
				}
			}, withAlertEvaluationScope)

			/** The run's incident, or a new one the caller inserts with its first action. */
			const flowIncident = Effect.fn("AlertsService.flowIncident")(function* (
				input: AlertFlowActInput,
				normalized: NormalizedRule,
			) {
				const existing = yield* dbExecute((db) =>
					db.run(
						PG.from(AlertIncidents)
							.select()
							.where(($) => [$.orgId.eq(input.orgId), $.flowRunId.eq(input.runId)])
							.limit(1),
					),
				)
				const found = existing[0]
				if (found !== undefined) return { incident: found, isNew: false }
				const incidentId = decodeAlertIncidentIdSync(makeUuid())
				const opened = ruleAtSeverity(normalized, input.severity)
				const incident: AlertIncidentRow = {
					id: incidentId,
					orgId: input.orgId,
					ruleId: input.triggerRuleId,
					incidentKey: incidentId,
					ruleName: input.flowName,
					groupKey: input.groupKey,
					signalType: normalized.signalType,
					severity: input.severity,
					peakSeverity: input.severity,
					status: "open",
					comparator: normalized.comparator,
					threshold: opened.threshold,
					thresholdUpper: opened.thresholdUpper,
					firstTriggeredAt: input.nowMs,
					lastTriggeredAt: input.nowMs,
					resolvedAt: null,
					lastObservedValue: input.value,
					lastSampleCount: null,
					lastEvaluatedAt: input.nowMs,
					dedupeKey: `${input.orgId}:flow:${input.flowId}:${input.runId}`,
					lastDeliveredEventType: null,
					lastNotifiedAt: null,
					holdReason: null,
					heldSince: null,
					...clearedAcknowledgement,
					firstAcknowledgedAt: null,
					quietSince: null,
					errorIssueId: null,
					anomalyIncidentId: null,
					groupLabel: null,
					labelsJson: null,
					silenceId: null,
					silencedAt: null,
					flowId: input.flowId,
					flowRunId: input.runId,
					createdAt: input.nowMs,
					updatedAt: input.nowMs,
				}
				return { incident, isNew: true }
			})

			const toFlowPersistenceError = (error: { readonly message: string }) =>
				Schema.is(AlertPersistenceError)(error)
					? error
					: new AlertPersistenceError({
							message: "An alert flow action failed",
							cause: error.message,
						})

			const flowAct = Effect.fn("AlertsService.flowAct")(function* (
				input: AlertFlowActInput,
				action: AlertFlowAction,
			) {
				yield* Effect.annotateCurrentSpan({
					orgId: input.orgId,
					"maple.alert_flow.id": input.flowId,
					"maple.alert_flow.run_id": input.runId,
					"maple.alert_flow.action": action.kind,
				})
				const ruleRow = yield* requireRuleRow(input.orgId, input.triggerRuleId)
				const normalized = yield* normalizeRuleRow(ruleRow)
				const rule: NormalizedRule = {
					...ruleAtSeverity(normalized, input.severity),
					name: input.flowName,
					destinationIds: action.kind === "notify" ? action.destinationIds : [],
				}
				const evaluation: EvaluatedRule = {
					...makeSyntheticResolveEvaluation(normalized, input.detail ?? ""),
					status: "breached",
					value: input.value,
				}
				const silence = yield* findActiveSilence(input.orgId, rule, input.groupKey, null, input.nowMs)
				const committer = yield* Effect.serviceOption(WorkflowActivityCommitter)

				type FlowActTxOutcome =
					| { readonly _tag: "Adopted"; readonly incident: AlertIncidentRow }
					| {
							readonly _tag: "AlreadyActed"
							readonly incidentId: AlertIncidentId
							readonly count: number | null
							readonly statusPage: FlowComponentOutcome | null
					  }
					| {
							readonly _tag: "Acted"
							readonly incidentId: AlertIncidentId
							readonly count: number
							readonly statusPage: FlowComponentOutcome | null
							readonly insertedNew: boolean
					  }

				const executeWithIncident = (
					incident: AlertIncidentRow,
					isNew: boolean,
				): Effect.Effect<FlowActTxOutcome, AlertPersistenceError> =>
					Effect.gen(function* () {
						// A path off a resolved incident (an on-resolve notify) tells destinations it resolved,
						// and starts no chain.
						const isResolved = incident.status !== "open"
						const prepared =
							action.kind === "status_page"
								? null
								: yield* prepareIncidentNotification(
										input.orgId,
										rule,
										incident,
										evaluation,
										isResolved ? "resolve" : "trigger",
										input.nowMs,
										silence?.id ?? null,
										action.kind === "page",
									)
						const chain =
							action.kind === "page" && !isResolved
								? yield* dbExecute((db) => loadEscalationChain(db, input.orgId, action.chainId))
								: null
						const deliveries = prepared?.deliveries ?? []
						return yield* dbExecute((db) =>
							db.transaction(
								Effect.gen(function* (): Effect.fn.Return<
									FlowActTxOutcome,
									AlertPersistenceError | MapleDbError
								> {
									// Locks the run: a tick whose claim lapsed acts on a run another tick now holds
									// at most after that tick commits, and then finds the attempt moved and stops.
									const held = yield* db.run(
										PG.from(AlertFlowRuns)
											.select("id")
											.where(($) => [
												$.id.eq(input.runId),
												$.attempt.eq(input.attempt),
												$.status.in_("running", "incident_open"),
											])
											.forUpdate(),
									)
									if (held.length === 0)
										return yield* new AlertPersistenceError({
											message: "The alert flow run's claim lapsed",
										})
									// A node that already acted (a retried tick) acts no more; two notify nodes to one
									// destination each send.
									const acted = yield* db.run(
										PG.from(AlertFlowRunSteps)
											.select("outcome", "outputJson")
											.where(($) => [
												$.runId.eq(input.runId),
												$.nodeId.eq(input.nodeId),
												$.outcome.in_("sent", "failed", "passed"),
											])
											.limit(1),
									)
									// A retried notify reports what its first attempt queued, so "reached nobody" holds.
									const prior = acted[0]
									if (prior !== undefined) {
										const queued = prior.outputJson?.["queued"]
										const priorStatusPage = prior.outputJson?.["statusPage"]
										const statusPage: FlowComponentOutcome | null =
											priorStatusPage === "created" ||
											priorStatusPage === "attached" ||
											priorStatusPage === "unchanged" ||
											priorStatusPage === "missing"
												? priorStatusPage
												: null
										const existingIncident = yield* db.run(
											PG.from(AlertIncidents)
												.select("id")
												.where(($) => [$.orgId.eq(input.orgId), $.flowRunId.eq(input.runId)])
												.limit(1),
										)
										const incidentId = existingIncident[0]?.id ?? incident.id
										return {
											_tag: "AlreadyActed",
											incidentId,
											count: typeof queued === "number" ? queued : statusPage !== null ? 0 : null,
											statusPage,
										}
									}
									// Re-check inside the run lock so two parallel acts never emit payloads referencing
									// different incident IDs: if a sibling already created the incident, exit cleanly
									// and re-prepare notification/escalation payloads with the adopted incident.
									let insertedNew = false
									if (isNew) {
										const existingInsideLock = yield* db.run(
											PG.from(AlertIncidents)
												.select()
												.where(($) => [$.orgId.eq(input.orgId), $.flowRunId.eq(input.runId)])
												.limit(1),
										)
										if (existingInsideLock[0] !== undefined) {
											return { _tag: "Adopted", incident: existingInsideLock[0] }
										}
										yield* db.run(
											PG.insertInto(AlertIncidents).values(incident).onConflictDoNothing(),
										)
										insertedNew = true
									}
									// Persist incidentId + acted on the run in the same transaction so a cancelled/stopped
									// run can never orphan the incident it opened.
									yield* db.run(
										PG.update(AlertFlowRuns)
											.set({
												incidentId: incident.id,
												acted: true,
												updatedAt: input.nowMs,
											})
											.where(($) => [$.id.eq(input.runId), $.attempt.eq(input.attempt)]),
									)
									yield* insertIncidentDeliveries(
										db,
										Arr.map(deliveries, (delivery) => ({
											...delivery,
											incidentId: incident.id,
											keySuffix: input.nodeId,
										})),
									)
									if (chain !== null && prepared?.payload != null)
										yield* startEscalationRun(db, {
											// Two Page nodes in one run each page their own chain.
											supersede: false,
											id: decodeAlertEscalationRunIdSync(makeUuid()),
											orgId: input.orgId,
											incidentId: incident.id,
											chain,
											severity: input.severity,
											payload: prepared.payload,
											nowMs: input.nowMs,
										})
									const shown =
										action.kind === "status_page"
											? yield* openForFlowComponent(db, {
													orgId: input.orgId,
													alertIncidentId: incident.id,
													pageId: action.pageId,
													componentId: action.componentId,
													status: action.status,
													at: input.nowMs,
												})
											: null
									const wrote = shown === "created" || shown === "attached" ? 1 : 0
									const count = deliveries.length + (chain === null ? 0 : 1) + wrote
									const stepOutcome =
										shown === "missing"
											? ("failed" as const)
											: shown === "unchanged"
												? ("passed" as const)
												: action.kind === "notify" && count === 0
													? ("failed" as const)
													: ("sent" as const)
									const stepDetail =
										shown === "missing"
											? "status_page: the page or component no longer exists"
											: action.kind === "notify" && count === 0
												? "notify: no enabled destination to send to"
												: shown === "unchanged"
													? "status_page: the component is already on the incident"
													: `${action.kind}: ${count} queued`
									const stepOutput =
										action.kind === "notify"
											? { queued: count }
											: shown !== null
												? { statusPage: shown }
												: null
									// The marker the check above reads, in the act's own transaction.
									yield* db.run(
										PG.insertInto(AlertFlowRunSteps)
											.values({
												orgId: input.orgId,
												runId: input.runId,
												nodeId: input.nodeId,
												port: "out",
												outcome: stepOutcome,
												detail: stepDetail,
												outputJson: stepOutput,
												startedAt: input.nowMs,
												endedAt: input.nowMs,
											})
											.onConflictDoUpdate({
												target: ["runId", "nodeId"],
												set: {
													port: "out",
													outcome: stepOutcome,
													detail: stepDetail,
													outputJson: stepOutput,
													endedAt: input.nowMs,
												},
											}),
									)
									if (Option.isSome(committer)) {
										yield* committer.value.commitSuccessInTx(
											db,
											{
												port: "out",
												outcome: stepOutcome,
												detail: stepDetail,
												acted: true,
												incidentId: incident.id,
											},
											input.nowMs,
										)
									}
									return {
										_tag: "Acted",
										count,
										statusPage: shown,
										incidentId: incident.id,
										insertedNew,
									}
								}),
							),
						)
					}).pipe(Effect.mapError(toFlowPersistenceError))

				const initial = yield* flowIncident(input, normalized)
				const first = yield* executeWithIncident(initial.incident, initial.isNew)
				const outcome =
					first._tag === "Adopted" ? yield* executeWithIncident(first.incident, false) : first
				if (outcome._tag === "Adopted") {
					return yield* new AlertPersistenceError({
						message: "Alert flow incident adoption did not converge",
					})
				}
				if (outcome._tag === "Acted" && outcome.insertedNew)
					yield* Metric.update(AlertingMetrics.incidentsOpenedTotal, 1)
				return {
					incidentId: outcome.incidentId,
					queued: outcome.count,
					statusPage: outcome.statusPage,
				}
			}, Effect.mapError(toFlowPersistenceError))

			const flowResolve = Effect.fn("AlertsService.flowResolve")(function* (
				orgId: OrgId,
				incidentId: AlertIncidentId,
				note: string,
			) {
				yield* closeIncident(orgId, incidentId, { actor: null, note }).pipe(
					Effect.asVoid,
					Effect.catchTags({
						"@maple/http/errors/AlertIncidentResolvedError": () => Effect.void,
						"@maple/http/errors/AlertIncidentNotFoundError": () => Effect.void,
					}),
				)
				const timestamp = yield* now
				yield* dbExecute((db) =>
					db.transaction(
						resolveForAlertIncident(db, { orgId, alertIncidentId: incidentId, at: timestamp }),
					),
				)
			}, Effect.mapError(toFlowPersistenceError))

			const flowResolveRun = Effect.fn("AlertsService.flowResolveRun")(function* (
				orgId: OrgId,
				runId: AlertFlowRunId,
				note: string,
			) {
				const openIncidents = yield* dbExecute((db) =>
					db.run(
						PG.from(AlertIncidents)
							.select("id")
							.where(($) => [
								$.orgId.eq(orgId),
								$.flowRunId.eq(runId),
								$.status.eq("open"),
							]),
					),
				)
				yield* Effect.forEach(openIncidents, (row) => flowResolve(orgId, row.id, note), {
					discard: true,
				})
			}, Effect.mapError(toFlowPersistenceError))

			/** A gate's silence facts: any matching silence, and one written by a maintenance window. */
			const flowSilenced = Effect.fn("AlertsService.flowSilenced")(function* (
				orgId: OrgId,
				ruleId: AlertRuleId,
				groupKey: string,
				atMs: number,
			) {
				const ruleRow = yield* requireRuleRow(orgId, ruleId)
				const normalized = yield* normalizeRuleRow(ruleRow)
				const rows = yield* dbExecute((db) => selectActiveSilences(db, orgId, atMs))
				const scope = {
					ruleId: normalized.id,
					tags: normalized.tags,
					serviceNames: normalized.serviceNames,
					environments: normalized.environments,
					groupBy: alertSilenceGroupBy(normalized),
					groupKey,
					labels: null,
				}
				return {
					silenced: firstMatchingSilence(rows, scope) !== null,
					maintenance:
						firstMatchingSilence(
							Arr.filter(rows, (row) => row.maintenanceWindowId !== null),
							scope,
						) !== null,
				}
			}, Effect.mapError(toFlowPersistenceError))

			// `AlertsService.of(...)` can't be used here — referencing the class inside
			// its own `make` is a TS2506 circular base-expression error.
			return {
				updateRule,
				testRule,
				previewRule,
				resolveIncident,
				flowAct,
				flowResolve,
				flowResolveRun,
				flowSilenced,
				runSchedulerTick,
			} satisfies AlertsServiceApi
		}),
	},
) {
	static readonly layer = Layer.effect(this, this.make).pipe(
		Layer.provide(
			Layer.mergeAll(
				InvestigationStarter.layer,
				AlertMemberNotifier.layer,
				OrgProductService.layer,
				OrgMembersService.layer,
				ChatAlertPoster.layer,
				LinearIssueTracker.layer,
				MobilePushService.layer,
				OrgClickHouseSettingsService.layer,
				WarehouseQueryService.layer,
				EmailService.layer,
				QueryEngineService.layer,
				AlertReadModelsService.layer,
				UptimeAlertSource.layer,
				SloAlertSource.layer,
				AnomalyAlertSource.layer,
				AuditTrailService.layer,
				CostBudgetSource.layer,
			),
		),
	)
}
