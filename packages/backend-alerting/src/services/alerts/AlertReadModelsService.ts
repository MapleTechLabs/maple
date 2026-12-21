import * as CH from "@maple/query-engine/ch"
import {
	AlertCheckDocument,
	AlertChecksListResponse,
	AlertComparator as AlertComparatorSchema,
	AlertDeliveryEventDocument,
	AlertDeliveryEventsListResponse,
	AlertDeliveryStatus,
	AlertDestinationDocument,
	AlertDestinationType as AlertDestinationTypeSchema,
	AlertEventType as AlertEventTypeSchema,
	AlertIncidentDocument,
	AlertIncidentEscalationDocument,
	AlertIncidentsListResponse,
	AlertIncidentAckSource,
	AlertIncidentHoldReason,
	AlertIncidentStatus,
	AlertIncidentTransition as AlertIncidentTransitionSchema,
	AlertIncidentNotFoundError,
	AlertRuleNotFoundError,
	AlertPersistenceError,
	AlertRuleDocument,
	AlertSeverity as AlertSeveritySchema,
	AlertSignalType as AlertSignalTypeSchema,
	AlertCheckStatus as AlertCheckStatusSchema,
	AlertSkipReason,
	AlertValidationError,
	OrgId,
	type AlertIncidentId,
	type AlertRuleId,
	type ManagedWarehouseError,
} from "@maple/domain/http"
import * as PG from "@maple-dev/effect-orm/postgres"
import {
	AlertDeliveryEvents,
	AlertDestinations,
	AlertEscalationRuns,
	AlertIncidents,
	AlertMemberNotifications,
	AlertRules,
	type AlertIncidentRow,
} from "@maple/db/tables"
import type { UserId } from "@maple/primitives"
import {
	Number as Num,
	Array as Arr,
	Context,
	DateTime,
	Duration,
	Effect,
	Layer,
	Option,
	Schema,
} from "effect"
import { Database } from "@maple/backend-platform/DatabaseLive"
import { makeDbExecute } from "@maple/backend-platform/db-execute"
import { makePersistenceError } from "@maple/backend-notifications/alert-persistence"
import { ALERTING_SYSTEM_USER_ID, systemTenant } from "@maple/backend-core/auth/system-tenant"
import { WarehouseQueryService } from "@maple/backend-core/warehouse/WarehouseQueryService"
import { parseUtc } from "@maple/query-engine"

export interface AlertChecksSummaryPoint {
	readonly bucket: DateTime.Utc
	readonly groupKey: string
	readonly totalCount: number
	readonly breachedCount: number
	readonly healthyCount: number
	readonly skippedCount: number
	readonly errorCount: number
	readonly transitionCount: number
	readonly observedValue: number | null
	readonly threshold: number
}

export interface AlertChecksSummary {
	readonly bucketSeconds: number
	readonly topGroupKeys: ReadonlyArray<string>
	readonly points: ReadonlyArray<AlertChecksSummaryPoint>
	readonly totals: {
		readonly total: number
		readonly breached: number
		readonly healthy: number
		readonly skipped: number
		readonly error: number
		readonly transitions: number
	}
}

export interface ListAlertIncidentsOptions {
	readonly status?: AlertIncidentStatus
	readonly ruleId?: AlertRuleId
	/** Open incidents only, split by whether someone has acknowledged them. */
	readonly acknowledged?: boolean
	/** Only incidents an escalation step paged this person for, on any channel. */
	readonly pagedUserId?: UserId
	readonly limit?: number
	readonly offset?: number
}

export interface ListAlertDeliveryEventsOptions {
	readonly limit?: number
	readonly offset?: number
	readonly incidentId?: AlertIncidentId
	readonly ruleId?: AlertRuleId
	/** Leave out the internal PagerDuty `acknowledge` syncs, which the public API does not report. */
	readonly notificationsOnly?: boolean
}

export interface AlertReadModelsServiceApi {
	readonly listIncidents: (
		orgId: OrgId,
		options?: ListAlertIncidentsOptions,
	) => Effect.Effect<AlertIncidentsListResponse, AlertPersistenceError>
	readonly getIncident: (
		orgId: OrgId,
		incidentId: AlertIncidentId,
	) => Effect.Effect<AlertIncidentDocument, AlertPersistenceError | AlertIncidentNotFoundError>
	/** Each incident's latest escalation run, in one query for the whole set; incidents without one are absent. */
	readonly listIncidentEscalations: (
		orgId: OrgId,
		incidentIds: ReadonlyArray<AlertIncidentId>,
	) => Effect.Effect<ReadonlyArray<AlertIncidentEscalationDocument>, AlertPersistenceError>
	readonly listRuleChecks: (
		orgId: OrgId,
		ruleId: AlertRuleId,
		options: {
			readonly groupKey?: string
			readonly status?: AlertCheckDocument["status"]
			readonly since?: string
			readonly until?: string
			readonly limit?: number
			readonly beforeTimestamp?: string
			readonly beforeGroupKey?: string
			/** The public API: an audit detection's rule is not there, and neither are its checks. */
			readonly publicApi?: boolean
		},
	) => Effect.Effect<
		AlertChecksListResponse,
		AlertPersistenceError | AlertRuleNotFoundError | ManagedWarehouseError
	>
	readonly summarizeRuleChecks: (
		orgId: OrgId,
		ruleId: AlertRuleId,
		options: {
			readonly since: string
			readonly until: string
			readonly publicApi?: boolean
		},
	) => Effect.Effect<
		AlertChecksSummary,
		AlertPersistenceError | AlertRuleNotFoundError | AlertValidationError | ManagedWarehouseError
	>
	readonly listDeliveryEvents: (
		orgId: OrgId,
		options?: ListAlertDeliveryEventsOptions,
	) => Effect.Effect<AlertDeliveryEventsListResponse, AlertPersistenceError>
}

/**
 * An audit detection's rule is absent from the public rule API, so its checks are too: they are
 * a minute-by-minute count of audit activity. Uptime and SLO checks have always been served, and
 * a cost budget's are too: they say no more than its incidents, which the public API lists.
 */
const hiddenFromPublicApi = (
	rule: { readonly signalType: string },
	options: { readonly publicApi?: boolean },
): boolean => options.publicApi === true && rule.signalType === "audit"

const decodeAlertIncidentIdSync = Schema.decodeUnknownSync(AlertIncidentDocument.fields.id)
const decodeAlertRuleIdSync = Schema.decodeUnknownSync(AlertRuleDocument.fields.id)
const decodeAlertDeliveryEventIdSync = Schema.decodeUnknownSync(AlertDeliveryEventDocument.fields.id)
const decodeAlertDestinationIdSync = Schema.decodeUnknownSync(AlertDestinationDocument.fields.id)
const decodeIsoDateTimeStringSync = Schema.decodeUnknownSync(AlertDestinationDocument.fields.createdAt)
const decodeAlertDestinationTypeSync = Schema.decodeUnknownSync(AlertDestinationTypeSchema)
const decodeAlertSeveritySync = Schema.decodeUnknownSync(AlertSeveritySchema)
const decodeAlertSignalTypeSync = Schema.decodeUnknownSync(AlertSignalTypeSchema)
const decodeAlertComparatorSync = Schema.decodeUnknownSync(AlertComparatorSchema)
const decodeAlertCheckStatusSync = Schema.decodeUnknownSync(AlertCheckStatusSchema)
// A reason this build does not know (a newer writer, or a rollback) reads as none rather than failing the page.
const decodeAlertSkipReason = Schema.decodeUnknownOption(AlertSkipReason)
const decodeAlertIncidentTransitionSync = Schema.decodeUnknownSync(AlertIncidentTransitionSchema)
const decodeAlertIncidentStatusSync = Schema.decodeUnknownSync(AlertIncidentStatus)
const decodeAlertIncidentHoldReasonSync = Schema.decodeUnknownSync(AlertIncidentHoldReason)
const decodeAlertEventTypeSync = Schema.decodeUnknownSync(AlertEventTypeSchema)
const decodeErrorIssueIdSync = Schema.decodeUnknownSync(AlertIncidentDocument.fields.errorIssueId)
const decodeAlertDeliveryStatusSync = Schema.decodeUnknownSync(AlertDeliveryStatus)
// An unknown source (a newer writer) reads as none rather than failing the page.
const decodeAlertIncidentAckSource = Schema.decodeUnknownOption(AlertIncidentAckSource)

type IsoDateTimeValue = typeof AlertDestinationDocument.fields.createdAt.Type

const toIso = (value: number | null | undefined): IsoDateTimeValue | null =>
	value == null ? null : decodeIsoDateTimeStringSync(DateTime.formatIso(DateTime.makeUnsafe(value)))

const makeValidationError = (message: string) => new AlertValidationError({ message, details: [] })

export const rowToIncidentDocument = (row: AlertIncidentRow) =>
	new AlertIncidentDocument({
		id: decodeAlertIncidentIdSync(row.id),
		ruleId: decodeAlertRuleIdSync(row.ruleId),
		ruleName: row.ruleName,
		groupKey: row.groupKey,
		signalType: decodeAlertSignalTypeSync(row.signalType),
		severity: decodeAlertSeveritySync(row.severity),
		peakSeverity: row.peakSeverity === null ? null : decodeAlertSeveritySync(row.peakSeverity),
		status: decodeAlertIncidentStatusSync(row.status),
		comparator: decodeAlertComparatorSync(row.comparator),
		threshold: row.threshold,
		thresholdUpper: row.thresholdUpper,
		firstTriggeredAt: decodeIsoDateTimeStringSync(
			DateTime.formatIso(DateTime.makeUnsafe(row.firstTriggeredAt)),
		),
		lastTriggeredAt: decodeIsoDateTimeStringSync(
			DateTime.formatIso(DateTime.makeUnsafe(row.lastTriggeredAt)),
		),
		resolvedAt: toIso(row.resolvedAt),
		lastObservedValue: row.lastObservedValue,
		lastSampleCount: row.lastSampleCount,
		dedupeKey: row.dedupeKey,
		lastDeliveredEventType:
			row.lastDeliveredEventType != null ? decodeAlertEventTypeSync(row.lastDeliveredEventType) : null,
		lastNotifiedAt: toIso(row.lastNotifiedAt),
		holdReason: row.holdReason != null ? decodeAlertIncidentHoldReasonSync(row.holdReason) : null,
		heldSince: toIso(row.heldSince),
		acknowledgedAt: toIso(row.acknowledgedAt),
		firstAcknowledgedAt: toIso(row.firstAcknowledgedAt),
		acknowledgedByUserId: row.acknowledgedByUserId,
		acknowledgedByName: row.acknowledgedByName,
		acknowledgedVia:
			row.acknowledgedVia === null
				? null
				: Option.getOrNull(decodeAlertIncidentAckSource(row.acknowledgedVia)),
		errorIssueId: row.errorIssueId != null ? decodeErrorIssueIdSync(row.errorIssueId) : null,
		...(row.signalType === "anomaly" ? { anomalyIncidentId: row.anomalyIncidentId } : undefined),
		...(row.groupLabel === null ? undefined : { groupLabel: row.groupLabel }),
		...(row.labelsJson === null ? undefined : { labels: row.labelsJson }),
		silenceId: row.silenceId,
		silencedAt: toIso(row.silencedAt),
	})

/**
 * How far back an unbounded page of a rule's check history reads, widened in turn
 * until the page fills or reaches the rule's creation. `alert_checks` sorts GroupKey
 * before Timestamp, so an unbounded read would scan the rule's whole year.
 */
const CHECK_HISTORY_WINDOWS = [{ days: 7 }, { days: 30 }, { days: 365 }] as const

/** The first read, in order, that fills `limit` rows; else the widest one. */
const firstFullPage = <A, E, R>(
	sinces: ReadonlyArray<DateTime.Utc>,
	limit: number,
	read: (since: DateTime.Utc) => Effect.Effect<ReadonlyArray<A>, E, R>,
): Effect.Effect<ReadonlyArray<A>, E, R> => {
	const [since, ...wider] = sinces
	if (since === undefined) return Effect.succeed([])
	return read(since).pipe(
		Effect.filterOrElse(
			(rows) => rows.length >= limit || wider.length === 0,
			() => firstFullPage(wider, limit, read),
		),
	)
}

/** An optional request bound, or `null` when it does not parse (the filter is then skipped). */
const optionalInstant = (input: string | undefined): DateTime.Utc | null =>
	input == null ? null : Option.getOrNull(parseUtc(input))

/** A warehouse row timestamp as the ISO string the HTTP document carries. */
const isoOf = (value: DateTime.Utc) => decodeIsoDateTimeStringSync(DateTime.formatIso(value))

export class AlertReadModelsService extends Context.Service<
	AlertReadModelsService,
	AlertReadModelsServiceApi
>()("@maple/backend/services/alerts/AlertReadModelsService", {
	make: Effect.gen(function* () {
		const database = yield* Database
		const warehouse = yield* WarehouseQueryService

		const dbExecute = makeDbExecute(database, "AlertReadModelsService", makePersistenceError)

		const listIncidents = Effect.fn("AlertReadModelsService.listIncidents")(function* (
			orgId: OrgId,
			options: ListAlertIncidentsOptions = {},
		) {
			yield* Effect.annotateCurrentSpan({
				orgId,
				...Option.match(Option.fromUndefinedOr(options.status), {
					onNone: () => undefined,
					onSome: (status) => ({ status }),
				}),
				...Option.match(Option.fromUndefinedOr(options.ruleId), {
					onNone: () => undefined,
					onSome: (ruleId) => ({ ruleId }),
				}),
				...Option.match(Option.fromUndefinedOr(options.acknowledged), {
					onNone: () => undefined,
					onSome: (acknowledged) => ({ acknowledged }),
				}),
				"maple.alert.paged_filter": options.pagedUserId !== undefined,
			})
			const { status, ruleId, acknowledged, pagedUserId } = options
			const pagedIncidents = Option.getOrUndefined(
				Option.map(Option.fromUndefinedOr(pagedUserId), (pagedUserId) =>
					PG.from(AlertMemberNotifications)
						.select(($) => ({ incidentId: $.incidentId }))
						// A page that was skipped or never got through did not page anyone.
						.where(($) => [$.orgId.eq(orgId), $.userId.eq(pagedUserId), $.status.eq("sent")]),
				),
			)
			const rows = yield* dbExecute((db) =>
				db.run(
					PG.from(AlertIncidents)
						.select()
						.where(($) => [
							$.orgId.eq(orgId),
							status ? $.status.eq(status) : undefined,
							ruleId ? $.ruleId.eq(ruleId) : undefined,
							acknowledged === undefined ? undefined : $.status.eq("open"),
							Option.getOrUndefined(
								Option.map(Option.fromUndefinedOr(acknowledged), (acknowledged) =>
									acknowledged ? $.acknowledgedAt.isNotNull() : $.acknowledgedAt.isNull(),
								),
							),
							Option.getOrUndefined(
								Option.map(Option.fromUndefinedOr(pagedIncidents), (pagedIncidents) =>
									PG.inSubquery($.id, pagedIncidents),
								),
							),
						])
						.orderBy(["lastTriggeredAt", "desc"], ["id", "desc"])
						.limit(options.limit ?? 100)
						.offset(options.offset ?? 0),
				),
			)
			yield* Effect.annotateCurrentSpan("result.rowCount", rows.length)
			return new AlertIncidentsListResponse({
				incidents: Arr.map(rows, rowToIncidentDocument),
			})
		})

		const getIncident = Effect.fn("AlertReadModelsService.getIncident")(function* (
			orgId: OrgId,
			incidentId: AlertIncidentId,
		) {
			yield* Effect.annotateCurrentSpan({ orgId, "maple.alert.incident_id": incidentId })
			const rows = yield* dbExecute((db) =>
				db.run(
					PG.from(AlertIncidents)
						.select()
						.where(($) => [$.orgId.eq(orgId), $.id.eq(incidentId)])
						.limit(1),
				),
			)
			const incident = rows[0]
			if (incident === undefined) {
				return yield* new AlertIncidentNotFoundError({
					message: `No such alert incident: '${incidentId}'`,
					incidentId,
				})
			}
			return rowToIncidentDocument(incident)
		})

		const listIncidentEscalations = Effect.fn("AlertReadModelsService.listIncidentEscalations")(
			function* (orgId: OrgId, incidentIds: ReadonlyArray<AlertIncidentId>) {
				yield* Effect.annotateCurrentSpan({ orgId, "maple.alert.incident_count": incidentIds.length })
				if (incidentIds.length === 0) return []
				const rows = yield* dbExecute((db) =>
					db.run(
						PG.from(AlertEscalationRuns)
							.select(($) => ({
								incidentId: $.incidentId,
								chainId: $.chainId,
								chainName: $.chainName,
								status: $.status,
								stepIndex: $.stepIndex,
								passIndex: $.passIndex,
								// Counted in SQL, so the list never loads the steps themselves.
								stepCount: PG.sql(PG.int4)`jsonb_array_length(${$.stepsJson})::int`,
								repeatCount: $.repeatCount,
								stepsSent: $.stepsSent,
								nextStepAt: $.nextStepAt,
							}))
							// One row per incident: its latest run (severity changes leave older ones behind).
							.distinctOn("incidentId")
							.where(($) => [$.orgId.eq(orgId), $.incidentId.in_(...incidentIds)])
							.orderBy(($) => [
								[$.incidentId, "asc"],
								[$.createdAt, "desc"],
								[$.id, "desc"],
							]),
					),
				)
				return Arr.map(
					rows,
					(row) =>
						new AlertIncidentEscalationDocument({
							incidentId: row.incidentId,
							chainId: row.chainId,
							chainName: row.chainName,
							status: row.status,
							stepIndex: row.stepIndex,
							passIndex: row.passIndex,
							stepCount: row.stepCount,
							repeatCount: row.repeatCount,
							stepsSent: row.stepsSent,
							nextStepAt: row.status === "active" ? toIso(row.nextStepAt) : null,
						}),
				)
			},
		)

		const listRuleChecks = Effect.fn("AlertReadModelsService.listRuleChecks")(function* (
			orgId: OrgId,
			ruleId: AlertRuleId,
			options: {
				readonly groupKey?: string
				readonly status?: AlertCheckDocument["status"]
				readonly since?: string
				readonly until?: string
				readonly limit?: number
				readonly beforeTimestamp?: string
				readonly beforeGroupKey?: string
				readonly publicApi?: boolean
			},
		) {
			yield* Effect.annotateCurrentSpan({ orgId, "maple.alert.rule_id": ruleId })
			// Verify the rule exists and belongs to this org before querying Tinybird.
			const ruleRow = yield* dbExecute((db) =>
				db.run(
					PG.from(AlertRules)
						.select("id", "createdAt", "signalType")
						.where(($) => [$.orgId.eq(orgId), $.id.eq(ruleId)])
						.limit(1),
				),
			)
			const [rule] = ruleRow
			if (rule === undefined || hiddenFromPublicApi(rule, options)) {
				return yield* new AlertRuleNotFoundError({
					message: "Alert rule not found",
					ruleId,
				})
			}

			const clamp = (n: number | undefined, min: number, max: number, fallback: number) => {
				if (n == null || Number.isNaN(n)) return fallback
				return Num.ReducerMin.combine(max, Num.ReducerMax.combine(min, Math.trunc(n)))
			}
			const limit = clamp(options.limit, 1, 2000, 500)

			const until = optionalInstant(options.until)
			const beforeTimestamp = optionalInstant(options.beforeTimestamp)
			const hasGroupKey = options.groupKey != null && options.groupKey !== ""
			const readSince = (since: DateTime.Utc) =>
				warehouse.compiledQuery(
					systemTenant(orgId, ALERTING_SYSTEM_USER_ID),
					CH.compile(
						CH.listRuleChecksQuery({
							limit,
							...(hasGroupKey && options.groupKey != null
								? { groupKey: options.groupKey }
								: undefined),
							...Option.match(Option.fromUndefinedOr(options.status), {
								onNone: () => undefined,
								onSome: (status) => ({ status }),
							}),
							since,
							...(until == null ? undefined : { until }),
							...(beforeTimestamp == null
								? undefined
								: { beforeTimestamp, beforeGroupKey: options.beforeGroupKey ?? "" }),
						}),
						{
							orgId,
							ruleId,
							...(hasGroupKey ? { groupKey: options.groupKey } : undefined),
							...(options.status != null ? { status: options.status } : undefined),
							since,
							...(until != null ? { until } : undefined),
							...(beforeTimestamp != null
								? {
										beforeTimestamp,
										beforeGroupKey: options.beforeGroupKey ?? "",
									}
								: undefined),
						},
					),
					// listRuleChecksQuery declares .route("ingest"): alert_checks only
					// exists in the managed Tinybird pipeline.
					{ profile: "list", context: "listAlertChecks" },
				)

			// No `since`: read back from the cursor in widening windows, never before the rule existed.
			const explicitSince = optionalInstant(options.since)
			const anchor = beforeTimestamp ?? until ?? (yield* DateTime.now)
			const createdAt = DateTime.makeUnsafe(rule.createdAt)
			const windows = Arr.map(CHECK_HISTORY_WINDOWS, (window) =>
				DateTime.max(DateTime.subtract(anchor, window), createdAt),
			)
			const reachesCreation = Arr.findFirstIndex(
				windows,
				(since) => !DateTime.isGreaterThan(since, createdAt),
			)
			const sinces =
				explicitSince !== null
					? [explicitSince]
					: Option.match(reachesCreation, {
							onNone: () => windows,
							onSome: (index) => Arr.take(windows, Num.increment(index)),
						})
			const rows = yield* firstFullPage(sinces, limit, readSince)

			const checks = yield* Effect.try({
				try: () =>
					Arr.map(rows, (r) => {
						const rawTransition =
							r.incidentTransition == null || r.incidentTransition === ""
								? "none"
								: r.incidentTransition
						return new AlertCheckDocument({
							timestamp: isoOf(r.timestamp),
							groupKey: r.groupKey,
							status: decodeAlertCheckStatusSync(r.status),
							skipReason: Option.getOrNull(decodeAlertSkipReason(r.skipReason)),
							signalType: decodeAlertSignalTypeSync(r.signalType),
							comparator: decodeAlertComparatorSync(r.comparator),
							threshold: r.threshold,
							// thresholdUpper not yet recorded in the Tinybird alert_checks
							// datasource — schema column will be backfilled with the
							// datasource update; for now always null in the audit log.
							thresholdUpper: null,
							observedValue: r.observedValue == null ? null : r.observedValue,
							sampleCount: r.sampleCount,
							windowMinutes: r.windowMinutes,
							windowStart: isoOf(r.windowStart),
							windowEnd: isoOf(r.windowEnd),
							consecutiveBreaches: r.consecutiveBreaches,
							consecutiveHealthy: r.consecutiveHealthy,
							incidentId:
								r.incidentId == null || r.incidentId === ""
									? null
									: decodeAlertIncidentIdSync(r.incidentId),
							incidentTransition: decodeAlertIncidentTransitionSync(rawTransition),
							level: r.level === "" ? null : decodeAlertSeveritySync(r.level),
							evaluationDurationMs: r.evaluationDurationMs,
							errorMessage:
								r.errorMessage == null || r.errorMessage === "" ? null : r.errorMessage,
							errorCategory:
								r.errorCategory == null || r.errorCategory === "" ? null : r.errorCategory,
						})
					}),
				catch: (error) =>
					new AlertPersistenceError({
						message: `Failed to decode alert check row: ${error instanceof Error ? error.message : String(error)}`,
					}),
			})

			return new AlertChecksListResponse({ checks })
		})

		const summarizeRuleChecks = Effect.fn("AlertReadModelsService.summarizeRuleChecks")(function* (
			orgId: OrgId,
			ruleId: AlertRuleId,
			options: { readonly since: string; readonly until: string; readonly publicApi?: boolean },
		) {
			yield* Effect.annotateCurrentSpan({ orgId, "maple.alert.rule_id": ruleId })
			const ruleRow = yield* dbExecute((db) =>
				db.run(
					PG.from(AlertRules)
						.select("id", "signalType")
						.where(($) => [$.orgId.eq(orgId), $.id.eq(ruleId)])
						.limit(1),
				),
			)
			const [summarized] = ruleRow
			if (summarized === undefined || hiddenFromPublicApi(summarized, options)) {
				return yield* new AlertRuleNotFoundError({
					message: "Alert rule not found",
					ruleId,
				})
			}

			const since = optionalInstant(options.since)
			const until = optionalInstant(options.until)
			const maxRangeMs = Num.multiply(Num.multiply(Num.multiply(Num.multiply(365, 24), 60), 60), 1000)
			const rangeMs =
				since != null && until != null
					? Duration.toMillis(DateTime.distance(since, until))
					: Number.NaN
			if (!(rangeMs > 0 && rangeMs <= maxRangeMs) || since == null || until == null) {
				return yield* makeValidationError(
					"Alert check summaries require a valid range of at most 365 days",
				)
			}

			// At most 720 time buckets; minute alignment keeps the boundaries
			// stable across refreshes and matches alert evaluation granularity.
			const bucketSeconds = Num.multiply(
				Num.ReducerMax.combine(
					1,
					Math.ceil(Num.divideUnsafe(Num.divideUnsafe(Num.divideUnsafe(rangeMs, 1000), 720), 60)),
				),
				60,
			)
			const tenant = systemTenant(orgId, ALERTING_SYSTEM_USER_ID)
			const groupRows = yield* warehouse.compiledQuery(
				tenant,
				CH.compile(CH.alertCheckGroupTotalsQuery({ since, until, limit: 20 }), {
					orgId,
					ruleId,
					since,
					until,
				}),
				{ profile: "aggregation", context: "alertCheckSummaryGroups" },
			)
			const topGroupKeys = Arr.map(groupRows, (row) => row.groupKey)
			const rows = yield* warehouse.compiledQuery(
				tenant,
				CH.compile(CH.alertChecksSummaryQuery({ topGroupKeys }), {
					orgId,
					ruleId,
					since,
					until,
					bucketSeconds,
				}),
				{ profile: "aggregation", context: "alertCheckSummary" },
			)

			const points: AlertChecksSummaryPoint[] = Arr.map(rows, (row) => ({
				bucket: row.bucket,
				groupKey: row.groupKey,
				totalCount: row.totalCount,
				breachedCount: row.breachedCount,
				healthyCount: row.healthyCount,
				skippedCount: row.skippedCount,
				errorCount: row.errorCount,
				transitionCount: row.transitionCount,
				observedValue: row.observedValue == null ? null : row.observedValue,
				threshold: row.threshold ?? 0,
			}))
			const totals = Arr.reduce(
				points,
				{ total: 0, breached: 0, healthy: 0, skipped: 0, error: 0, transitions: 0 },
				(acc, point) => ({
					total: Num.sum(acc.total, point.totalCount),
					breached: Num.sum(acc.breached, point.breachedCount),
					healthy: Num.sum(acc.healthy, point.healthyCount),
					skipped: Num.sum(acc.skipped, point.skippedCount),
					error: Num.sum(acc.error, point.errorCount),
					transitions: Num.sum(acc.transitions, point.transitionCount),
				}),
			)
			return { bucketSeconds, topGroupKeys, points, totals } satisfies AlertChecksSummary
		})

		const listDeliveryEvents = Effect.fn("AlertReadModelsService.listDeliveryEvents")(function* (
			orgId: OrgId,
			options: ListAlertDeliveryEventsOptions = {},
		) {
			yield* Effect.annotateCurrentSpan("orgId", orgId)
			const { incidentId, ruleId, notificationsOnly } = options
			const rows = yield* dbExecute((db) =>
				db.run(
					PG.from(AlertDeliveryEvents)
						.select()
						.where(($) => [
							$.orgId.eq(orgId),
							Option.getOrUndefined(
								Option.map(Option.fromUndefinedOr(incidentId), (incidentId) =>
									$.incidentId.eq(incidentId),
								),
							),
							Option.getOrUndefined(
								Option.map(Option.fromUndefinedOr(ruleId), (ruleId) => $.ruleId.eq(ruleId)),
							),
							notificationsOnly === true ? $.eventType.neq("acknowledge") : undefined,
						])
						.orderBy(["createdAt", "desc"], ["id", "desc"])
						.limit(options.limit ?? 100)
						.offset(options.offset ?? 0),
				),
			)

			const destinationRows = yield* dbExecute((db) =>
				db.run(
					PG.from(AlertDestinations)
						.select("id", "name", "type")
						.where(($) => [$.orgId.eq(orgId)]),
				),
			)
			const destinationMap = new Map(Arr.map(destinationRows, (row) => [row.id, row]))

			const events = Arr.map(rows, (row) => {
				const destination = destinationMap.get(row.destinationId)
				return new AlertDeliveryEventDocument({
					id: decodeAlertDeliveryEventIdSync(row.id),
					incidentId: row.incidentId ? decodeAlertIncidentIdSync(row.incidentId) : null,
					ruleId: decodeAlertRuleIdSync(row.ruleId),
					destinationId: decodeAlertDestinationIdSync(row.destinationId),
					destinationName: destination?.name ?? "Deleted destination",
					destinationType:
						destination?.type != null
							? decodeAlertDestinationTypeSync(destination.type)
							: decodeAlertDestinationTypeSync("webhook"),
					deliveryKey: row.deliveryKey,
					eventType: decodeAlertEventTypeSync(row.eventType),
					attemptNumber: row.attemptNumber,
					status: decodeAlertDeliveryStatusSync(row.status),
					scheduledAt: decodeIsoDateTimeStringSync(
						DateTime.formatIso(DateTime.makeUnsafe(row.scheduledAt)),
					),
					attemptedAt: toIso(row.attemptedAt),
					providerMessage: row.providerMessage,
					providerReference: row.providerReference,
					responseCode: row.responseCode,
					errorMessage: row.errorMessage,
				})
			})

			return new AlertDeliveryEventsListResponse({ events })
		})

		return {
			listIncidents,
			getIncident,
			listIncidentEscalations,
			listRuleChecks,
			summarizeRuleChecks,
			listDeliveryEvents,
		} satisfies AlertReadModelsServiceApi
	}),
}) {
	static readonly layer = Layer.effect(this, this.make).pipe(Layer.provide(WarehouseQueryService.layer))
}
