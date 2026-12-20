import { makeAlertDeliveryKey } from "@maple/alerting-core"
import {
	type AlertDestinationId,
	type AlertEventType as AlertEventTypeValue,
	type AlertIncidentId,
	type AlertIncidentLabels,
	type AlertRuleId,
	type AlertSeverity,
	type AlertSilenceId,
	type OrgId,
	UNGROUPED_GROUP_KEY,
	alertSilenceGroupBy,
} from "@maple/domain/http"
import * as PG from "@maple-dev/effect-orm/postgres"
import { AlertDeliveryEvents, AlertDestinations, type AlertIncidentRow } from "@maple/db/tables"
import type { MapleDb } from "@maple/db/client"
import { Number as Num, Array as Arr, Cause, Effect, Metric, Option, Redacted } from "effect"
import * as AlertingMetrics from "@maple/backend-platform/observability/AlertingMetrics"
import type { DatabaseApi } from "@maple/backend-platform/DatabaseLive"
import { makeDbExecute } from "@maple/backend-platform/db-execute"
import { summarizeCause } from "@maple/backend-platform/describe-cause"
import type { EnvApi } from "@maple/backend-platform/Env"
import { ALERTING_SYSTEM_USER_ID, systemTenant } from "@maple/backend-core/auth/system-tenant"
import type {
	MobilePushServiceApi,
	ResolvedAfterHold,
} from "@maple/backend-notifications/push/MobilePushService"
import type { WarehouseQueryServiceApi } from "@maple/backend-core/warehouse/WarehouseQueryService"
import { chartImageUrl, chartWindow, loadChartSeries } from "./alert-chart-series"
import { queuedDeliveryEventRow } from "@maple/backend-notifications/alert-delivery-rows"
import { loadEscalationChain } from "./alert-escalation-runs"
import { signalCarriesDetail } from "@maple/backend-notifications/alert-formatting"
import { makePersistenceError } from "@maple/backend-notifications/alert-persistence"
import type { IncidentPushBudget } from "./alert-push-budget"
import { mapSignalUnit, resolveSignalDisplay } from "@maple/backend-notifications/alert-signal-display"
import {
	firstMatchingSilence,
	selectActiveSilences,
	type MatchedSilence,
	type StoredSilenceRow,
} from "./alert-silence-store"
import { ruleAtSeverity, tierRoutedUpTo, type EscalationChainTier } from "./alert-thresholds"
import type { AlertNotificationPayload } from "@maple/backend-notifications/AlertNotificationPayload"
import type { AlertReadModelsServiceApi } from "./AlertReadModelsService"
import { makeAlertValidationError as makeValidationError, type NormalizedRule } from "./AlertRuleModel"
import type { AlertRuntimeApi } from "@maple/backend-notifications/AlertRuntime"
import {
	decodeAlertIncidentStatusSync,
	decodeAlertSeveritySync,
	isStandingWarning,
	resolveServiceLinkName,
	type EvaluatedRule,
	type PreparedIncidentDelivery,
} from "./alert-service-shared"

/**
 * Checks read for the Lock Screen sparkline. Rules evaluate about once a
 * minute, so this is the last ~half hour — enough to show the climb that opened
 * the incident, before the server downsamples it to twelve points.
 */
const LIVE_ACTIVITY_CHECK_HISTORY = 30

/** Rows per delivery insert: about 22 bound values each, well under the 65,535 limit. */
const DELIVERY_INSERT_CHUNK = 500

/** Longest an uptime incident's status-page write may delay the alert tick. */
const STATUS_PAGE_SYNC_TIMEOUT = "3 seconds"

interface DestinationState {
	readonly id: AlertDestinationId
	readonly enabled: boolean
}

interface PriorDelivery {
	readonly destinationId: AlertDestinationId
	readonly status: string
	readonly eventType: string
}

/** Reads a batch of all-clears shares: earlier deliveries by incident, and destination states. */
export interface NotificationPreread {
	readonly priorDeliveries: Partial<Readonly<Record<string, ReadonlyArray<PriorDelivery>>>>
	readonly destinations: ReadonlyMap<AlertDestinationId, DestinationState>
}

/**
 * Prepares, silences, queues, and pushes incident notifications (plus status-page sync and
 * escalation-start payload preparation) shared across evaluation, incident resolution, delivery
 * retries, escalation advancement, and alert flows.
 */
export const makeAlertIncidentNotifications = (options: {
	readonly database: DatabaseApi
	readonly env: EnvApi
	readonly runtime: AlertRuntimeApi
	readonly warehouse: WarehouseQueryServiceApi
	readonly readModels: AlertReadModelsServiceApi
	readonly mobilePush: MobilePushServiceApi
	readonly destinationDelivery: Pick<AlertNotificationPayload, "composeLinkUrl" | "buildPayload">
}) => {
	const { database, env, runtime, warehouse, readModels, mobilePush, destinationDelivery } = options
	const { composeLinkUrl, buildPayload } = destinationDelivery
	const makeUuid = () => runtime.makeUuid()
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

	/** `pagedDestinationsQuery` for several incidents in one read. */
	const pagedDestinationsByIncidentQuery = (
		orgId: OrgId,
		incidentIds: Arr.NonEmptyReadonlyArray<AlertIncidentId>,
	) =>
		PG.from(AlertDeliveryEvents)
			.select("incidentId", "destinationId")
			.where(($) => [
				$.orgId.eq(orgId),
				$.incidentId.in_(...incidentIds),
				$.eventType.in_("trigger", "renotify"),
				$.status.in_("processing", "success"),
			])

	const destinationStatesQuery = (orgId: OrgId, destinationIds: ReadonlyArray<AlertDestinationId>) =>
		PG.from(AlertDestinations)
			.select("id", "enabled")
			.where(($) => [$.orgId.eq(orgId), $.id.in_(...destinationIds)])

	const toDestinationStates = (rows: ReadonlyArray<DestinationState>) =>
		new Map(Arr.map(rows, (row) => [row.id, row]))

	const toDestinationSet = (rows: ReadonlyArray<{ readonly destinationId: AlertDestinationId }>) =>
		new Set(Arr.map(rows, (row) => row.destinationId))

	const incidentPagedDestinations = (orgId: OrgId, incidentId: AlertIncidentRow["id"]) =>
		dbExecute((db) => db.run(pagedDestinationsQuery(orgId, incidentId))).pipe(
			Effect.map(toDestinationSet),
		)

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
					openForMs: Num.ReducerMax.combine(
						0,
						Num.subtract(scheduledAt, incident.firstTriggeredAt),
					),
					// Read from the incident BEFORE the tick advanced
					// `lastNotifiedAt` — this is the previous notification, which
					// is the other end of the interval the ladder measures.
					previousNotifiedOpenForMs:
						incident.lastNotifiedAt === null
							? null
							: Num.ReducerMax.combine(
									0,
									Num.subtract(incident.lastNotifiedAt, incident.firstTriggeredAt),
								),
					resolvedAfterHold,
					resolutionNote: evaluation.resolutionNote ?? null,
					linkUrl,
					// Unevaluated: the Lock Screen sparkline is the only
					// consumer, so this warehouse read happens for a critical
					// incident on a phone that can show one, and nowhere else.
					recentValues: readModels
						.listRuleChecks(orgId, rule.id, {
							...(incident.groupKey === null ? undefined : { groupKey: incident.groupKey }),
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
						Cause.hasInterruptsOnly(cause)
							? Effect.interrupt
							: Effect.logWarning("Incident mobile push failed").pipe(
									Effect.annotateLogs({
										orgId,
										ruleId: rule.id,
										incidentId: incident.id,
										eventType,
										cause: summarizeCause(cause),
									}),
								),
					),
				)
		} else {
			yield* Effect.logInfo(
				"Mobile push: over this rule's per-tick share, folding the incident into the digest",
			).pipe(Effect.annotateLogs({ orgId, ruleId: rule.id, incidentId: incident.id }))
		}
	})

	/**
	 * An incident event's delivery rows and the payload they carry. `withPayload` builds the
	 * payload even for a rule with no destinations, for an escalation chain to resend.
	 */
	/** Where an event goes: the rule's destinations plus every one the incident already notified. */
	const deliveryTargets = (
		rule: NormalizedRule,
		priorDeliveries: ReadonlyArray<PriorDelivery>,
		silenceId: AlertSilenceId | null,
	) => {
		const destinationIds = Arr.dedupe([
			...rule.destinationIds,
			...Arr.map(priorDeliveries, (row) => row.destinationId),
		])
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
		const anySent = Arr.some(destinationIds, (destinationId) => silenceFor(destinationId) === null)
		return { destinationIds, silenceFor, anySent }
	}

	/** One row per enabled target destination, all carrying `payload`. */
	const buildIncidentDeliveries = (
		orgId: OrgId,
		rule: NormalizedRule,
		incidentId: AlertIncidentId,
		eventType: AlertEventTypeValue,
		scheduledAt: number,
		silenceId: AlertSilenceId | null,
		payload: PreparedIncidentDelivery["payload"],
		priorDeliveries: ReadonlyArray<PriorDelivery>,
		destinations: ReadonlyMap<AlertDestinationId, DestinationState>,
	): ReadonlyArray<PreparedIncidentDelivery> => {
		const { destinationIds, silenceFor } = deliveryTargets(rule, priorDeliveries, silenceId)
		return Arr.flatMap(destinationIds, (destinationId): ReadonlyArray<PreparedIncidentDelivery> => {
			const destination = destinations.get(destinationId)
			if (!destination || !destination.enabled) return []
			return [
				{
					orgId,
					incidentId,
					ruleId: rule.id,
					destinationId,
					eventType,
					payload,
					scheduledAt,
					silenceId: silenceFor(destinationId),
				},
			]
		})
	}

	const prepareIncidentNotification = Effect.fn("AlertsService.prepareIncidentNotification")(function* (
		orgId: OrgId,
		rule: NormalizedRule,
		incident: AlertIncidentRow,
		evaluation: EvaluatedRule,
		eventType: AlertEventTypeValue,
		scheduledAt: number,
		silenceId: AlertSilenceId | null,
		withPayload: boolean,
		preread?: NotificationPreread,
		// False where no warehouse read may run, such as inside a transaction holding locks.
		withChart = true,
	) {
		// A resolve also reaches every destination this incident already
		// notified, so a rule edit that drops one cannot orphan its alert.
		const priorDeliveries =
			eventType !== "resolve"
				? []
				: preread !== undefined
					? (preread.priorDeliveries[incident.id] ?? [])
					: yield* dbExecute((db) =>
							db.run(
								PG.from(AlertDeliveryEvents)
									.select("destinationId", "status", "eventType")
									.where(($) => [$.orgId.eq(orgId), $.incidentId.eq(incident.id)]),
							),
						)
		const { destinationIds, anySent } = deliveryTargets(rule, priorDeliveries, silenceId)
		if (destinationIds.length === 0 && !withPayload) return { deliveries: [], payload: null }

		const destinations: ReadonlyMap<AlertDestinationId, DestinationState> =
			preread !== undefined
				? preread.destinations
				: destinationIds.length === 0
					? new Map()
					: yield* dbExecute((db) => db.run(destinationStatesQuery(orgId, destinationIds))).pipe(
							Effect.map(toDestinationStates),
						)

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
			!withChart ||
			(!anySent && !withPayload)
				? null
				: yield* loadChartSeries(warehouse, systemTenant(orgId, ALERTING_SYSTEM_USER_ID), {
						orgId,
						ruleId: rule.id,
						groupKey: incident.groupKey,
						comparator: rule.comparator,
						threshold: rule.threshold,
						...window,
					})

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
						title: displayGroup ? `${display.label} · ${displayGroup}` : display.label,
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
					incident.groupLabel ?? evaluation.anomaly?.groupLabel ?? evaluation.groupLabel ?? null,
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

		const deliveries = buildIncidentDeliveries(
			orgId,
			rule,
			incident.id,
			eventType,
			scheduledAt,
			silenceId,
			payload,
			priorDeliveries,
			destinations,
		)
		return { deliveries, payload }
	})

	const prepareIncidentDeliveries = (
		orgId: OrgId,
		rule: NormalizedRule,
		incident: AlertIncidentRow,
		evaluation: EvaluatedRule,
		eventType: AlertEventTypeValue,
		scheduledAt: number,
		silenceId: AlertSilenceId | null,
		preread?: NotificationPreread,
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
			preread,
		).pipe(Effect.map((notification) => notification.deliveries))

	/**
	 * What the all-clears of `incidentIds` read, in two statements instead of two per incident:
	 * their earlier deliveries, and every destination they or `destinationIds` name. Run inside
	 * the resolve's transaction, so a page committed before the resolve gets its all-clear.
	 */
	const readResolvePreread = (
		db: MapleDb,
		orgId: OrgId,
		incidentIds: Arr.NonEmptyReadonlyArray<AlertIncidentId>,
		destinationIds: ReadonlyArray<AlertDestinationId>,
	) =>
		Effect.gen(function* () {
			const priors = yield* db.run(
				PG.from(AlertDeliveryEvents)
					.select("incidentId", "destinationId", "status", "eventType")
					.where(($) => [$.orgId.eq(orgId), $.incidentId.in_(...incidentIds)]),
			)
			const allDestinationIds = Arr.dedupe([
				...destinationIds,
				...Arr.map(priors, (row) => row.destinationId),
			])
			const destinations = Arr.isReadonlyArrayNonEmpty(allDestinationIds)
				? yield* db
						.run(destinationStatesQuery(orgId, allDestinationIds))
						.pipe(Effect.map(toDestinationStates))
				: new Map<AlertDestinationId, DestinationState>()
			const preread: NotificationPreread = {
				priorDeliveries: Arr.groupBy(priors, (row) => row.incidentId ?? ""),
				destinations,
			}
			return preread
		})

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

	/** The org's silences in force at `atMs`, read once for a batch that matches each group in memory. */
	const activeSilences = (orgId: OrgId, atMs: number) =>
		dbExecute((db) => selectActiveSilences(db, orgId, atMs))

	const matchSilence = (
		rows: ReadonlyArray<StoredSilenceRow>,
		rule: NormalizedRule,
		groupKey: string | null,
		labels: AlertIncidentLabels | null,
	) =>
		firstMatchingSilence(rows, {
			ruleId: rule.id,
			tags: rule.tags,
			serviceNames: rule.serviceNames,
			environments: rule.environments,
			groupBy: alertSilenceGroupBy(rule),
			groupKey,
			labels,
		})

	/** The silence in force over this rule's group at `atMs`, if any. */
	const findActiveSilence = Effect.fn("AlertsService.findActiveSilence")(function* (
		orgId: OrgId,
		rule: NormalizedRule,
		groupKey: string | null,
		labels: AlertIncidentLabels | null,
		atMs: number,
	) {
		const rows = yield* activeSilences(orgId, atMs)
		const match = matchSilence(rows, rule, groupKey, labels)
		yield* Effect.annotateCurrentSpan({
			"maple.alert.rule_id": rule.id,
			"maple.alert_silence.active_count": rows.length,
			...(match === null ? undefined : { "maple.alert_silence.id": match.id }),
		})
		return match
	})

	/**
	 * The rows in statements of at most DELIVERY_INSERT_CHUNK, which keeps a large batch under
	 * the bind-parameter limit; a key already queued is skipped, as one row at a time would.
	 */
	const insertIncidentDeliveries = (db: MapleDb, deliveries: ReadonlyArray<PreparedIncidentDelivery>) =>
		Effect.forEach(
			Arr.chunksOf(deliveries, DELIVERY_INSERT_CHUNK),
			(chunk) =>
				db.run(
					PG.insertInto(AlertDeliveryEvents)
						.values(
							Arr.map(chunk, (delivery) => {
								const key = buildDeliveryKey(
									delivery.incidentId,
									delivery.destinationId,
									delivery.eventType,
									delivery.scheduledAt,
								)
								return queuedDeliveryEventRow({
									id: makeUuid(),
									orgId: delivery.orgId,
									incidentId: delivery.incidentId,
									ruleId: delivery.ruleId,
									destinationId: delivery.destinationId,
									eventType: delivery.eventType,
									payload: delivery.payload,
									scheduledAt: delivery.scheduledAt,
									deliveryKey:
										delivery.keySuffix === undefined
											? key
											: `${key}:${delivery.keySuffix}`,
									attemptNumber: 1,
									status: delivery.silenceId === null ? "queued" : "silenced",
									silenceId: delivery.silenceId,
								})
							}),
						)
						.onConflictDoNothing(),
				),
			{ discard: true },
		)

	/** Queue an incident event's deliveries, then push it to phones. */
	const queueIncidentNotifications = Effect.fn("AlertsService.queueIncidentNotifications")(function* (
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
		if (deliveries.length > 0) yield* dbExecute((db) => insertIncidentDeliveries(db, deliveries))
		yield* pushQueuedNotification(
			orgId,
			rule,
			incident,
			evaluation,
			eventType,
			scheduledAt,
			pushBudget,
			silenceId,
			deliveries,
			resolvedAfterHold,
		)
	})

	/** What follows an event's rows once they are written: the silence record, then the phone push. */
	const pushQueuedNotification = Effect.fnUntraced(function* (
		orgId: OrgId,
		rule: NormalizedRule,
		incident: AlertIncidentRow,
		evaluation: EvaluatedRule,
		eventType: AlertEventTypeValue,
		scheduledAt: number,
		pushBudget: IncidentPushBudget | null,
		silenceId: AlertSilenceId | null,
		deliveries: ReadonlyArray<PreparedIncidentDelivery>,
		resolvedAfterHold: ResolvedAfterHold | null,
	) {
		if (silenceId !== null) {
			// The phone hears the all-clear of a page it already got. Only an incident that
			// opened under a silence (its owed mark set when it opened) never pushed one.
			const isPushHeld =
				eventType !== "resolve" ||
				(incident.silencedAt !== null && incident.silencedAt === incident.firstTriggeredAt)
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
	})

	return {
		syncStatusPages,
		insertDeliveryEventRecord,
		resolveNotificationLinkUrl,
		pagedDestinationsQuery,
		pagedDestinationsByIncidentQuery,
		toDestinationSet,
		incidentPagedDestinations,
		pushIncidentNotification,
		prepareIncidentNotification,
		prepareIncidentDeliveries,
		readResolvePreread,
		buildIncidentDeliveries,
		prepareEscalationStart,
		matchSilence,
		findActiveSilence,
		insertIncidentDeliveries,
		queueIncidentNotifications,
		pushQueuedNotification,
	} as const
}

export type AlertIncidentNotifications = ReturnType<typeof makeAlertIncidentNotifications>
