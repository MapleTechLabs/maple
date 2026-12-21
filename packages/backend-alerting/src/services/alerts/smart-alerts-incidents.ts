import { createHash, randomUUID } from "node:crypto"
import * as PG from "@maple-dev/effect-orm/postgres"
import {
	AlertDeliveryEvents,
	AlertIncidents,
	AlertRules,
	SmartAlertsSettings,
	type AlertIncidentRow,
} from "@maple/db/tables"
import type { MapleDb } from "@maple/db/client"
import {
	AlertDeliveryEventId,
	AlertIncidentId,
	AlertRuleId,
	type AlertDestinationId,
	type AlertSilenceId,
	type OrgId,
	type UserId,
} from "@maple/primitives"
import { alertThresholdLegacyFields, type AlertEventType, type AlertThresholds } from "@maple/domain/http"
import type { SmartAlertsEvidence, SmartAlertsShadowDecisionKind } from "@maple/domain/smart-alerts-shadow"
import { Array as Arr, Duration, Effect, HashSet, Number as Num, Option, Order, Schema, String as Str } from "effect"
import { ALERTING_SYSTEM_USER_ID } from "@maple/backend-core/auth/system-tenant"
import { lockOrgAlertRules } from "@maple/backend-notifications/alert-persistence"
import { queuedDeliveryEventRow } from "@maple/backend-notifications/alert-delivery-rows"

export const SMART_ALERT_RULE_NAME = "Maple AI Alerts"

const SMART_ALERT_RULE_NAMES = [
	SMART_ALERT_RULE_NAME,
	`${SMART_ALERT_RULE_NAME} (built-in)`,
	...Arr.makeBy(8, (index) => `${SMART_ALERT_RULE_NAME} (${Num.sum(index, 2)})`),
]

/**
 * Quiet scoring time after which an open Maple AI Alerts incident auto-resolves.
 * The scorer reports every minute and emits `update` while an incident stays active.
 */
export const SMART_ALERT_AUTO_RESOLVE_QUIET_MS = Duration.toMillis(Duration.minutes(60))

const isNotifyingKind = Schema.is(Schema.Literals(["page", "update", "warn"]))

const digest = (...parts: ReadonlyArray<string>): string =>
	Str.slice(0, 32)(createHash("sha256").update(Arr.join(parts, "\u0000")).digest("hex"))

/** Strip NUL and replace lone UTF-16 surrogates so Postgres text & jsonb columns always accept the service name. */
const sanitizeServiceText = (text: string): string =>
	Str.replace(
		/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g,
		"\uFFFD",
	)(Str.replaceAll("\u0000", "")(text))

const smartAlertThresholds = (
	pageDestinationIds: ReadonlyArray<AlertDestinationId>,
	warningDestinationIds: ReadonlyArray<AlertDestinationId>,
): AlertThresholds => [
	{
		severity: "warning",
		value: 1,
		upper: null,
		recoveryValue: null,
		destinationIds: [...warningDestinationIds],
	},
	{
		severity: "critical",
		value: 2,
		upper: null,
		recoveryValue: null,
		destinationIds: [...pageDestinationIds],
	},
]

/** Find the org's hidden `smart_alert` backing rule, if one exists. */
export const findSmartAlertRule = (db: MapleDb, orgId: OrgId) =>
	db
		.run(
			PG.from(AlertRules)
				.select("id", "name")
				.where(($) => [$.orgId.eq(orgId), $.signalType.eq("smart_alert")])
				.limit(1),
		)
		.pipe(Effect.map((rows) => rows[0] ?? null))

/**
 * Ensure the org has its hidden backing `smart_alert` rule so Maple AI Alerts incidents have a
 * real rule row for ack, resolve, silences, delivery logs, and Electric sync.
 */
export const ensureSmartAlertRule = (
	db: MapleDb,
	orgId: OrgId,
	nowMs: number,
	destinations?: {
		readonly pageDestinationIds: ReadonlyArray<AlertDestinationId>
		readonly warningDestinationIds: ReadonlyArray<AlertDestinationId>
	},
) =>
	Effect.gen(function* () {
		const existing = yield* findSmartAlertRule(db, orgId)
		if (existing !== null) return existing
		return yield* db.transaction(
			Effect.gen(function* () {
				yield* lockOrgAlertRules(db, orgId)
				const inside = yield* findSmartAlertRule(db, orgId)
				if (inside !== null) return inside
				const settingsRows =
					destinations !== undefined
						? []
						: yield* db.run(
								PG.from(SmartAlertsSettings)
									.select("pageDestinationIdsJson", "warningDestinationIdsJson")
									.where(($) => [$.orgId.eq(orgId)])
									.limit(1),
							)
				const pageIds = destinations?.pageDestinationIds ?? settingsRows[0]?.pageDestinationIdsJson ?? []
				const warnIds =
					destinations?.warningDestinationIds ?? settingsRows[0]?.warningDestinationIdsJson ?? []
				const thresholds = smartAlertThresholds(pageIds, warnIds)
				const legacy = alertThresholdLegacyFields(thresholds)
				const existingRules = yield* db.run(
					PG.from(AlertRules)
						.select("name")
						.where(($) => [$.orgId.eq(orgId)]),
				)
				const taken = HashSet.fromIterable(Arr.map(existingRules, (r) => r.name))
				const name = Option.getOrElse(
					Arr.findFirst(SMART_ALERT_RULE_NAMES, (candidate) => !HashSet.has(taken, candidate)),
					() => `${SMART_ALERT_RULE_NAME} (${Str.slice(0, 8)(randomUUID())})`,
				)
				const id = AlertRuleId.make(randomUUID())
				yield* db.run(
					PG.insertInto(AlertRules).values({
						id,
						orgId,
						name,
						notes: null,
						notificationTemplateJson: null,
						enabled: true,
						severity: legacy.severity,
						serviceNamesJson: null,
						excludeServiceNamesJson: null,
						environmentsJson: null,
						anomalySignalsJson: null,
						auditFiltersJson: null,
						auditCountFrom: null,
						costBudgetJson: null,
						tagsJson: null,
						groupBy: null,
						signalType: "smart_alert",
						comparator: "gte",
						threshold: legacy.threshold,
						thresholdUpper: legacy.thresholdUpper,
						thresholdsJson: thresholds,
						windowMinutes: 1,
						evaluationIntervalMinutes: 1,
						slowedIntervalMinutes: null,
						slowedAt: null,
						minimumSampleCount: 0,
						consecutiveBreachesRequired: 1,
						breachesOutOf: null,
						consecutiveHealthyRequired: 1,
						renotifyIntervalMinutes: 30,
						apdexThresholdMs: null,
						queryBuilderDraftJson: null,
						rawQuerySql: null,
						destinationIdsJson: [...legacy.destinationIds],
						querySpecJson: null,
						reducer: "identity",
						sampleCountStrategy: null,
						noDataBehavior: "skip",
						lastScheduledAt: null,
						createdAt: nowMs,
						updatedAt: nowMs,
						createdBy: ALERTING_SYSTEM_USER_ID,
						updatedBy: ALERTING_SYSTEM_USER_ID,
					}),
				)
				return { id, name }
			}),
		)
	})

/** Keep the backing `smart_alert` rule's tier destinations in sync with SmartAlertsSettings. */
export const syncSmartAlertRuleDestinations = (
	db: MapleDb,
	orgId: OrgId,
	userId: UserId,
	nowMs: number,
	destinations: {
		readonly pageDestinationIds: ReadonlyArray<AlertDestinationId>
		readonly warningDestinationIds: ReadonlyArray<AlertDestinationId>
	},
) =>
	Effect.gen(function* () {
		const rule = yield* ensureSmartAlertRule(db, orgId, nowMs, destinations)
		const thresholds = smartAlertThresholds(
			destinations.pageDestinationIds,
			destinations.warningDestinationIds,
		)
		const legacy = alertThresholdLegacyFields(thresholds)
		yield* db.run(
			PG.update(AlertRules)
				.set({
					severity: legacy.severity,
					threshold: legacy.threshold,
					thresholdUpper: legacy.thresholdUpper,
					thresholdsJson: thresholds,
					destinationIdsJson: [...legacy.destinationIds],
					updatedAt: nowMs,
					updatedBy: userId,
				})
				.where(($) => [$.orgId.eq(orgId), $.id.eq(rule.id)]),
		)
	})

export interface SyncReportEvent {
	/** Start of the minute, epoch seconds. */
	readonly minute: number
	readonly decision: SmartAlertsShadowDecisionKind
	readonly service: string
	readonly reason: string
	readonly evidence?: SmartAlertsEvidence | null
}

const eventKindRank = (decision: SmartAlertsShadowDecisionKind): number =>
	decision === "page" ? 0 : decision === "update" ? 1 : 2

const chronologicalEvents = Arr.sortBy(
	Order.mapInput(Order.Number, (event: SyncReportEvent) => event.minute),
	Order.mapInput(Order.Number, (event: SyncReportEvent) => eventKindRank(event.decision)),
)

const findOpenServiceIncident = (db: MapleDb, orgId: OrgId, ruleId: AlertRuleId, service: string) =>
	db
		.run(
			PG.from(AlertIncidents)
				.select()
				.where(($) => [
					$.orgId.eq(orgId),
					$.ruleId.eq(ruleId),
					$.groupKey.eq(service),
					$.status.eq("open"),
					$.flowId.isNull(),
				])
				.limit(1),
		)
		.pipe(Effect.map((rows) => rows[0] ?? null))

/**
 * Sync notifying report decisions (`page`, `update`, `warn`) into real `alert_incidents` rows and
 * auto-resolve open Maple AI Alerts incidents whose services have stayed quiet past the quiet window.
 */
export const syncReportIncidents = (
	db: MapleDb,
	orgId: OrgId,
	throughSeconds: number,
	events: ReadonlyArray<SyncReportEvent>,
	nowMs: number,
) =>
	Effect.gen(function* () {
		const notifying = chronologicalEvents(Arr.filter(events, (event) => isNotifyingKind(event.decision)))
		const processedThroughMs = Num.multiply(throughSeconds, 1000)

		const rule =
			notifying.length > 0
				? yield* ensureSmartAlertRule(db, orgId, nowMs)
				: yield* findSmartAlertRule(db, orgId)

		if (rule === null) return

		for (const event of notifying) {
			const service = sanitizeServiceText(event.service)
			const reason = Str.trim(sanitizeServiceText(event.reason))
			const labels: Record<string, string> = reason === "" ? { service } : { service, reason }
			const eventMinuteMs = Num.multiply(event.minute, 1000)
			const sampleCount = event.evidence?.sampleCount ?? null
			const isCritical = event.decision === "page" || event.decision === "update"
			const open = yield* findOpenServiceIncident(db, orgId, rule.id, service)

			if (open !== null) {
				const shouldEscalate = isCritical && open.severity !== "critical"
				const nextSeverity = shouldEscalate ? "critical" : open.severity
				const nextPeak =
					shouldEscalate || open.peakSeverity === "critical" ? "critical" : nextSeverity
				const nextThreshold = nextSeverity === "critical" ? 2 : 1
				const nextObserved = nextSeverity === "critical" ? 2 : 1
				yield* db.run(
					PG.update(AlertIncidents)
						.set({
							severity: nextSeverity,
							peakSeverity: nextPeak,
							threshold: nextThreshold,
							lastObservedValue: nextObserved,
							lastSampleCount: sampleCount ?? open.lastSampleCount,
							...(reason !== "" ? { labelsJson: labels } : undefined),
							lastTriggeredAt: Num.max(open.lastTriggeredAt, eventMinuteMs),
							lastEvaluatedAt: Num.max(open.lastEvaluatedAt ?? 0, eventMinuteMs),
							// Escalation from warning -> page clears acknowledgement so responders hear it.
							...(shouldEscalate
								? {
										acknowledgedAt: null,
										acknowledgedByUserId: null,
										acknowledgedByName: null,
										acknowledgedVia: null,
									}
								: undefined),
							updatedAt: nowMs,
						})
						.where(($) => [$.orgId.eq(orgId), $.id.eq(open.id), $.status.eq("open")]),
				)
			} else {
				const severity = isCritical ? "critical" : "warning"
				const severityCode = isCritical ? 2 : 1
				const dedupeKind = isCritical ? "page" : "warn"
				yield* db.run(
					PG.insertInto(AlertIncidents)
						.values({
							id: AlertIncidentId.make(randomUUID()),
							orgId,
							ruleId: rule.id,
							// Deterministic per (org, service, minute) so retried reports never re-open a resolved incident.
							incidentKey: `smart:${orgId}:${digest(service)}:${eventMinuteMs}`,
							ruleName: rule.name,
							groupKey: service,
							groupLabel: service,
							labelsJson: labels,
							signalType: "smart_alert",
							severity,
							peakSeverity: severity,
							status: "open",
							comparator: "gte",
							threshold: severityCode,
							thresholdUpper: null,
							firstTriggeredAt: eventMinuteMs,
							lastTriggeredAt: eventMinuteMs,
							resolvedAt: null,
							lastObservedValue: severityCode,
							lastSampleCount: sampleCount,
							lastEvaluatedAt: eventMinuteMs,
							dedupeKey: `smart:${orgId}:${dedupeKind}:${eventMinuteMs}:${digest(service)}`,
							lastDeliveredEventType: null,
							lastNotifiedAt: null,
							holdReason: null,
							heldSince: null,
							acknowledgedAt: null,
							acknowledgedByUserId: null,
							acknowledgedByName: null,
							acknowledgedVia: null,
							firstAcknowledgedAt: null,
							quietSince: null,
							errorIssueId: null,
							anomalyIncidentId: null,
							silenceId: null,
							silencedAt: null,
							flowId: null,
							flowRunId: null,
							createdAt: nowMs,
							updatedAt: nowMs,
						})
						.onConflictDoNothing(),
				)
			}
		}

		// Auto-resolve open Maple AI Alerts incidents whose services have been quiet for an hour of scoring.
		const quietCutoff = Num.subtract(processedThroughMs, SMART_ALERT_AUTO_RESOLVE_QUIET_MS)
		yield* db.run(
			PG.update(AlertIncidents)
				.set({
					status: "resolved",
					resolvedAt: processedThroughMs,
					acknowledgedAt: null,
					acknowledgedByUserId: null,
					acknowledgedByName: null,
					acknowledgedVia: null,
					updatedAt: nowMs,
				})
				.where(($) => [
					$.orgId.eq(orgId),
					$.ruleId.eq(rule.id),
					$.status.eq("open"),
					$.flowId.isNull(),
					$.lastTriggeredAt.lte(quietCutoff),
				]),
		)
	})

/**
 * Find the Maple AI Alerts incident associated with a service decision: prefers an open incident,
 * else the most recent incident covering `minuteMs`.
 */
export const findSmartAlertIncidentForDecision = (
	db: MapleDb,
	orgId: OrgId,
	service: string,
	minuteMs: number,
): Effect.Effect<AlertIncidentRow | null, unknown> =>
	Effect.gen(function* () {
		const rows = yield* db.run(
			PG.from(AlertIncidents)
				.select()
				.where(($) => [
					$.orgId.eq(orgId),
					$.signalType.eq("smart_alert"),
					$.groupKey.eq(service),
					$.flowId.isNull(),
				])
				.orderBy(["lastTriggeredAt", "desc"])
				.limit(5),
		)
		const open = Arr.findFirst(rows, (row) => row.status === "open")
		if (Option.isSome(open)) return open.value
		const matching = Arr.findFirst(
			rows,
			(row) =>
				row.firstTriggeredAt <= minuteMs && (row.resolvedAt === null || row.resolvedAt >= minuteMs),
		)
		return Option.getOrElse(matching, () => rows[0] ?? null)
	})

/** Record a completed or silenced Smart Alerts delivery in `alert_delivery_events` for the delivery log & timeline. */
export const recordSmartAlertDeliveryEvent = (
	db: MapleDb,
	input: {
		readonly orgId: OrgId
		readonly incidentId: AlertIncidentId | null
		readonly ruleId: AlertRuleId
		readonly destinationId: AlertDestinationId
		readonly eventType: AlertEventType
		readonly deliveryKey: string
		readonly status: "success" | "failed" | "silenced"
		readonly silenceId?: AlertSilenceId | null
		readonly errorMessage?: string | null
		readonly payload: Record<string, unknown>
		readonly nowMs: number
	},
) =>
	db.run(
		PG.insertInto(AlertDeliveryEvents)
			.values({
				...queuedDeliveryEventRow({
					id: AlertDeliveryEventId.make(randomUUID()),
					orgId: input.orgId,
					incidentId: input.incidentId,
					ruleId: input.ruleId,
					destinationId: input.destinationId,
					eventType: input.eventType,
					payload: input.payload,
					scheduledAt: input.nowMs,
					deliveryKey: `${input.deliveryKey}:${input.destinationId}`,
					attemptNumber: 1,
					status: input.status === "silenced" ? "silenced" : "queued",
					silenceId: input.silenceId ?? null,
				}),
				status: input.status,
				attemptedAt: input.status === "silenced" ? null : input.nowMs,
				errorMessage: input.errorMessage ?? null,
			})
			.onConflictDoNothing(),
	)
