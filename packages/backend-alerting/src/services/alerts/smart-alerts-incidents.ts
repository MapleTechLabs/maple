import { createHash, randomUUID } from "node:crypto"
import * as PG from "@maple-dev/effect-orm/postgres"
import {
	AlertDeliveryEvents,
	AlertDestinations,
	AlertIncidentEvents,
	AlertIncidents,
	AlertRules,
	SmartAlertsSettings,
	SmartAlertsShadowState,
	type AlertIncidentRow,
} from "@maple/db/tables"
import type { MapleDb } from "@maple/db/client"
import {
	AlertDeliveryEventId,
	AlertIncidentEventId,
	AlertIncidentId,
	AlertRuleId,
	type AlertDestinationId,
	type AlertSilenceId,
	type OrgId,
	type UserId,
} from "@maple/primitives"
import { alertThresholdLegacyFields, type AlertEventType, type AlertThresholds } from "@maple/domain/http"
import {
	SMART_ALERTS_SHADOW_WARMUP_MINUTES,
	type SmartAlertsEvidence,
	type SmartAlertsShadowDecisionKind,
} from "@maple/domain/smart-alerts-shadow"
import { makeAlertDeliveryKey, projectAlertLifecycleEvent } from "@maple/alerting-core"
import {
	Array as Arr,
	DateTime,
	Duration,
	Effect,
	HashSet,
	Number as Num,
	Option,
	Order,
	Result,
	Schema,
	String as Str,
} from "effect"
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
 * Caller must already hold `lockOrgAlertRules(db, orgId)` inside a transaction.
 */
const ensureSmartAlertRuleLocked = (
	db: MapleDb,
	orgId: OrgId,
	nowMs: number,
	destinations?: {
		readonly pageDestinationIds: ReadonlyArray<AlertDestinationId>
		readonly warningDestinationIds: ReadonlyArray<AlertDestinationId>
	},
) =>
	Effect.gen(function* () {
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
	})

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
				return yield* ensureSmartAlertRuleLocked(db, orgId, nowMs, destinations)
			}),
		)
	})

/**
 * Keep the backing `smart_alert` rule's tier destinations in sync with SmartAlertsSettings.
 * Caller must already hold `lockOrgAlertRules(db, orgId)` inside a transaction.
 */
export const syncSmartAlertRuleDestinationsLocked = (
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
		const rule = yield* ensureSmartAlertRuleLocked(db, orgId, nowMs, destinations)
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
	db.transaction(
		Effect.gen(function* () {
			yield* lockOrgAlertRules(db, orgId)
			yield* syncSmartAlertRuleDestinationsLocked(db, orgId, userId, nowMs, destinations)
		}),
	)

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

const eventOrder: Order.Order<SyncReportEvent> = Order.combine(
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

const findLatestResolvedServiceIncident = (db: MapleDb, orgId: OrgId, ruleId: AlertRuleId, service: string) =>
	db
		.run(
			PG.from(AlertIncidents)
				.select()
				.where(($) => [
					$.orgId.eq(orgId),
					$.ruleId.eq(ruleId),
					$.groupKey.eq(service),
					$.status.eq("resolved"),
					$.flowId.isNull(),
				])
				.orderBy(["lastTriggeredAt", "desc"])
				.limit(1),
		)
		.pipe(Effect.map((rows) => rows[0] ?? null))

const AUTO_RESOLVE_DETAIL = "Auto-resolved after 60 minutes of quiet scoring."
/** For an org no longer scored: its service was not seen to recover. */
export const UNSCORED_RESOLVE_DETAIL = "Closed because Maple AI Alerts no longer checks this service."

const buildSmartAlertResolvePayload = (
	orgId: OrgId,
	incident: AlertIncidentRow,
	nowMs: number,
	detail: string,
): Record<string, unknown> => {
	const severity = incident.severity === "critical" ? "critical" : "warning"
	const event = Result.getSuccess(
		projectAlertLifecycleEvent({
			tenantId: orgId,
			ruleId: incident.ruleId,
			ruleName: incident.ruleName,
			incidentId: incident.id,
			eventType: "resolve",
			incidentStatus: "resolved",
			groupKey: incident.groupKey,
			signalType: "smart_alert",
			severity,
			comparator: "gte",
			threshold: incident.threshold,
			thresholdUpper: null,
			windowMinutes: 1,
			value: null,
			sampleCount: null,
			occurredAtMs: nowMs,
		}),
	)
	return {
		...Option.match(event, {
			onNone: () => undefined,
			onSome: (value) => ({ event: value }),
		}),
		eventType: "resolve",
		incidentId: incident.id,
		incidentStatus: "resolved",
		dedupeKey: incident.dedupeKey,
		peakSeverity: incident.peakSeverity,
		rule: {
			id: incident.ruleId,
			name: incident.ruleName,
			signalType: "smart_alert",
			severity,
			groupKey: incident.groupKey,
			comparator: "gte",
			threshold: incident.threshold,
			thresholdUpper: null,
			windowMinutes: 1,
		},
		observed: { value: null, sampleCount: null, detail },
		chart: null,
		sentAt: DateTime.formatIso(DateTime.makeUnsafe(nowMs)),
	}
}

/**
 * Sync notifying report decisions (`page`, `update`, `warn`) into real `alert_incidents` rows and
 * auto-resolve open Maple AI Alerts incidents whose services have stayed quiet past the quiet window,
 * queuing all-clear deliveries for any destination that was paged.
 *
 * Returns the deduplicated destination IDs that have queued resolve deliveries to wake.
 */
export const syncReportIncidents = (
	db: MapleDb,
	orgId: OrgId,
	throughSeconds: number,
	events: ReadonlyArray<SyncReportEvent>,
	nowMs: number,
	resolveDetail: string = AUTO_RESOLVE_DETAIL,
) =>
	db.transaction(
		Effect.gen(function* () {
			const notifying: ReadonlyArray<SyncReportEvent> = Arr.sort(
				Arr.filter(events, (event): event is SyncReportEvent => isNotifyingKind(event.decision)),
				eventOrder,
			)
			const processedThroughMs = Num.multiply(throughSeconds, 1000)

			yield* lockOrgAlertRules(db, orgId)
			const rule =
				notifying.length > 0
					? yield* ensureSmartAlertRuleLocked(db, orgId, nowMs)
					: yield* findSmartAlertRule(db, orgId)

			if (rule === null) return [] as ReadonlyArray<AlertDestinationId>

			const touchedIncidentIds = new Set<AlertIncidentId>()

			yield* Effect.forEach(
				notifying,
				(event) =>
					Effect.gen(function* () {
						const service = sanitizeServiceText(event.service)
						const reason = Str.trim(sanitizeServiceText(event.reason))
						const labels: Record<string, string> =
							reason === "" ? { service } : { service, reason }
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
							touchedIncidentIds.add(open.id)
							return
						}

						// Check the most recent resolved incident for this service so replays of an already-covered
						// minute and scorer updates after a manual resolution do not reopen the same episode.
						const latestResolved = yield* findLatestResolvedServiceIncident(
							db,
							orgId,
							rule.id,
							service,
						)
						if (latestResolved !== null) {
							const coveredThrough = Num.max(
								latestResolved.lastTriggeredAt,
								latestResolved.resolvedAt ?? 0,
							)
							if (eventMinuteMs <= coveredThrough) return
							if (event.decision === "update" && latestResolved.quietSince !== null) return
						}

						const severity = isCritical ? "critical" : "warning"
						const severityCode = isCritical ? 2 : 1
						const dedupeKind = isCritical ? "page" : "warn"
						const inserted = yield* db.run(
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
								.onConflictDoNothing()
								.returning("id"),
						)
						if (inserted[0] !== undefined) touchedIncidentIds.add(inserted[0].id)
					}),
				{ discard: true },
			)

			// Auto-resolve open Maple AI Alerts incidents whose services have been quiet for an hour of scoring,
			// excluding any incident created or refreshed in this same report call.
			const quietCutoff = Num.subtract(processedThroughMs, SMART_ALERT_AUTO_RESOLVE_QUIET_MS)
			const quietOpen = yield* db.run(
				PG.from(AlertIncidents)
					.select()
					.where(($) => [
						$.orgId.eq(orgId),
						$.ruleId.eq(rule.id),
						$.status.eq("open"),
						$.flowId.isNull(),
						$.lastTriggeredAt.lte(quietCutoff),
					]),
			)
			const toResolve = Arr.filter(quietOpen, (row) => !touchedIncidentIds.has(row.id))
			if (!Arr.isReadonlyArrayNonEmpty(toResolve)) return [] as ReadonlyArray<AlertDestinationId>

			const wakeDestinations = new Set<AlertDestinationId>()
			yield* Effect.forEach(
				toResolve,
				(incident) =>
					Effect.gen(function* () {
						const resolvedAt = Num.max(processedThroughMs, incident.firstTriggeredAt)
						const closed = yield* db.run(
							PG.update(AlertIncidents)
								.set({
									status: "resolved",
									resolvedAt,
									acknowledgedAt: null,
									acknowledgedByUserId: null,
									acknowledgedByName: null,
									acknowledgedVia: null,
									silencedAt: null,
									updatedAt: nowMs,
								})
								.where(($) => [$.orgId.eq(orgId), $.id.eq(incident.id), $.status.eq("open")])
								.returning(),
						)
						const resolvedRow = closed[0]
						if (resolvedRow === undefined) return

						yield* db.run(
							PG.insertInto(AlertIncidentEvents).values({
								id: AlertIncidentEventId.make(randomUUID()),
								orgId,
								incidentId: resolvedRow.id,
								type: "resolved",
								actorUserId: null,
								actorName: null,
								source: null,
								detail: resolveDetail,
								createdAt: nowMs,
							}),
						)

						// Queue durable all-clear deliveries for every destination that received a page/warning
						// so PagerDuty, incident.io, Slack, and Linear close the alert when Maple resolves it.
						const paged = yield* db.run(
							PG.from(AlertDeliveryEvents)
								.select("destinationId")
								.where(($) => [
									$.orgId.eq(orgId),
									$.incidentId.eq(resolvedRow.id),
									$.eventType.in_("trigger", "renotify"),
									$.status.in_("processing", "success"),
								]),
						)
						const destinationIds = Arr.dedupe(Arr.map(paged, (row) => row.destinationId))
						if (!Arr.isReadonlyArrayNonEmpty(destinationIds)) return

						const payload = buildSmartAlertResolvePayload(
							orgId,
							resolvedRow,
							nowMs,
							resolveDetail,
						)
						yield* db.run(
							PG.insertInto(AlertDeliveryEvents)
								.values(
									Arr.map(destinationIds, (destinationId) =>
										queuedDeliveryEventRow({
											id: AlertDeliveryEventId.make(randomUUID()),
											orgId,
											incidentId: resolvedRow.id,
											ruleId: resolvedRow.ruleId,
											destinationId,
											eventType: "resolve",
											payload,
											scheduledAt: nowMs,
											deliveryKey: makeAlertDeliveryKey(
												resolvedRow.id,
												destinationId,
												"resolve",
												nowMs,
											),
											attemptNumber: 1,
										}),
									),
								)
								.onConflictDoNothing(),
						)
						for (const destinationId of destinationIds) wakeDestinations.add(destinationId)
					}),
				{ discard: true },
			)
			return [...wakeDestinations] as ReadonlyArray<AlertDestinationId>
		}),
	)

/**
 * Find the Maple AI Alerts incident associated with a service decision: prefers an incident whose
 * active window covers `minuteMs`, falling back to an open incident or the most recent one.
 */
export const findSmartAlertIncidentForDecision = (
	db: MapleDb,
	orgId: OrgId,
	service: string,
	minuteMs: number,
) =>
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
		const covering = Arr.findFirst(
			rows,
			(row) =>
				row.firstTriggeredAt <= minuteMs &&
				(row.status === "open" || (row.resolvedAt !== null && row.resolvedAt >= minuteMs)),
		)
		if (Option.isSome(covering)) return covering.value
		const open = Arr.findFirst(rows, (row) => row.status === "open")
		if (Option.isSome(open)) return open.value
		return rows[0] ?? null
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
		/** The provider's message id, by which a chat card is found again to redraw it. */
		readonly providerReference?: string | null
		readonly payload: Record<string, unknown>
		readonly nowMs: number
	},
) =>
	Effect.gen(function* () {
		const key = `${input.deliveryKey}:${input.destinationId}`
		if (input.status === "silenced") {
			yield* db.run(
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
							deliveryKey: key,
							attemptNumber: 1,
							status: "silenced",
							silenceId: input.silenceId ?? null,
						}),
						status: "silenced",
						attemptedAt: null,
						errorMessage: input.errorMessage ?? null,
					})
					.onConflictDoNothing(),
			)
			return
		}
		// Retry on a concurrent (deliveryKey, attemptNumber) race so a success row is never
		// silently dropped and missed by resolve fan-out. Every attempt keeps the conflict guard.
		const MAX_INSERT_ATTEMPTS = 16
		let done = false
		let attempt = 0
		yield* Effect.whileLoop({
			while: () => !done && attempt < MAX_INSERT_ATTEMPTS,
			body: () =>
				Effect.gen(function* () {
					attempt = Num.increment(attempt)
					const existing = yield* db.run(
						PG.from(AlertDeliveryEvents)
							.select("attemptNumber", "status")
							.where(($) => [$.orgId.eq(input.orgId), $.deliveryKey.eq(key)]),
					)
					if (input.status === "success" && Arr.some(existing, (row) => row.status === "success"))
						return true
					const maxAttempt = Arr.reduce(existing, 0, (max, row) => Num.max(max, row.attemptNumber))
					const inserted = yield* db.run(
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
									deliveryKey: key,
									attemptNumber: Num.increment(maxAttempt),
									status: "queued",
									silenceId: input.silenceId ?? null,
								}),
								status: input.status,
								attemptedAt: input.nowMs,
								providerReference: input.providerReference ?? null,
								errorMessage: input.errorMessage ?? null,
							})
							.onConflictDoNothing()
							.returning("id"),
					)
					return inserted.length > 0
				}),
			step: (succeeded) => {
				if (succeeded) done = true
			},
		})
	})

const SMART_ALERT_ACTIVE_WINDOW_MS = Duration.toMillis(Duration.minutes(15))

/**
 * Orgs where Maple AI Alerts is live and actively replacing legacy statistical anomaly detection:
 * recently scored (within 15m), past warmup, and with at least one existing, enabled destination
 * saved in `smart_alerts_settings`. Pass `orgId` to check a single org.
 */
export const listActiveSmartAlertOrgs = (db: MapleDb, nowMs: number, orgId?: OrgId) =>
	Effect.gen(function* () {
		const activeCutoff = Num.subtract(nowMs, SMART_ALERT_ACTIVE_WINDOW_MS)
		const [recentStates, settingsRows] = yield* Effect.all([
			db.run(
				PG.from(SmartAlertsShadowState)
					.select("orgId")
					.where(($) => [
						$.reportedAt.gte(activeCutoff),
						$.warmupMinutes.gte(SMART_ALERTS_SHADOW_WARMUP_MINUTES),
						...(orgId === undefined ? [] : [$.orgId.eq(orgId)]),
					]),
			),
			db.run(
				PG.from(SmartAlertsSettings)
					.select("orgId", "pageDestinationIdsJson", "warningDestinationIdsJson")
					.where(($) => (orgId === undefined ? [] : [$.orgId.eq(orgId)])),
			),
		])
		const recentOrgs = HashSet.fromIterable(Arr.map(recentStates, (row) => row.orgId))
		const recentSettings = Arr.filter(settingsRows, (row) => HashSet.has(recentOrgs, row.orgId))
		const referencedDestIds = Arr.dedupe(
			Arr.flatMap(recentSettings, (row) => [
				...row.pageDestinationIdsJson,
				...row.warningDestinationIdsJson,
			]),
		)
		if (!Arr.isReadonlyArrayNonEmpty(referencedDestIds)) return HashSet.empty<OrgId>()
		const liveDestinations = yield* db.run(
			PG.from(AlertDestinations)
				.select("orgId", "id")
				.where(($) => [$.id.in_(...referencedDestIds), $.enabled.eq(true)]),
		)
		const liveDestKeys = new Set(Arr.map(liveDestinations, (dest) => `${dest.orgId}:${dest.id}`))
		return HashSet.fromIterable(
			Arr.filterMap(recentSettings, (row) =>
				Arr.some([...row.pageDestinationIdsJson, ...row.warningDestinationIdsJson], (destId) =>
					liveDestKeys.has(`${row.orgId}:${destId}`),
				)
					? Result.succeed(row.orgId)
					: Result.failVoid,
			),
		)
	})
