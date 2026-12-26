import { makeRuleReads } from "./AlertSetupReads"
import {
	AlertForbiddenError,
	AlertRuleDestinationNotFoundError,
	AlertRuleNotFoundError,
	AlertRuleStoredConfigInvalidError,
	AlertPersistenceError,
	AlertRuleDeleteResponse,
	AlertRuleDocument,
	type AlertRulesListResponse,
	AlertValidationError,
	type AlertDestinationId,
	type AlertRuleId,
	type AlertRuleUpsertRequest,
	type OrgId,
	type UserId,
	isManagedSignalType,
	MANAGED_SIGNAL_TYPES,
} from "@maple/domain/http"
import * as PG from "@maple-dev/effect-orm/postgres"
import {
	AlertDeliveryEvents,
	AlertIncidents,
	AlertRuleClaims,
	AlertRules,
	AlertRuleStates,
	EscalationChains,
} from "@maple/db/tables"
import { Array as Arr, Clock, Context, Effect, Layer, Number as Num, Option, Result, Schema } from "effect"
import type { MapleDb } from "@maple/db/client"
import { Database, type DatabaseApi } from "@maple/backend-platform/DatabaseLive"
import { makeDbExecute } from "@maple/backend-platform/db-execute"
import { currentTxid, readTxid } from "@maple/backend-platform/electric-txid"
import { missingDestination } from "./managed-rule-write"
import {
	type NormalizedRule,
	makeAlertRuleNormalizer,
	makeAlertValidationError,
	normalizedRuleToDocument,
	normalizeOptionalString,
	rowToRuleDocument,
	selectStoredAlertRules,
	storedAlertRuleColumns,
	storedRuleCondition,
	managedRuleMessage,
} from "./AlertRuleModel"
import { tierConditionChanged } from "./alert-thresholds"
import { lockOrgAlertRules, makePersistenceError } from "@maple/backend-notifications/alert-persistence"
import type { AlertIncidentNotifications } from "./alert-incident-notifications"
import { retireAlertGroups, type RetiredIncidents } from "./alert-stale-groups"
import { computeStaleGroupKeys, ruleStartsFresh } from "./alert-service-shared"
import {
	DELETED_RULE_RESOLVE_INSERT_CHUNK,
	deletedRuleResolveRows,
	relinkedToAlertsList,
} from "@maple/backend-notifications/delivery/deleted-rule-resolve"
import { AlertRuntime, type AlertRuntimeApi } from "@maple/backend-notifications/AlertRuntime"
import {
	DEFAULT_ANOMALY_RULE_SCOPE_MESSAGE,
	DEFAULT_ANOMALY_RULE_SYSTEM_MESSAGE,
	DEFAULT_ANOMALY_RULE_PROTECTED_MESSAGE,
	isDefaultAnomalyScope,
	storedAnomalyScope,
} from "./anomaly/anomaly-rule"
import * as Policy from "@maple/domain/policy"

const MAX_ACTIVE_ALERT_RULES_PER_ORG = 100

export interface AlertRulesServiceApi {
	readonly listRules: (
		orgId: OrgId,
	) => Effect.Effect<AlertRulesListResponse, AlertPersistenceError | AlertRuleStoredConfigInvalidError>
	readonly createRule: (
		orgId: OrgId,
		userId: UserId,
		permissions: Policy.Grants,
		request: AlertRuleUpsertRequest,
	) => Effect.Effect<
		AlertRuleDocument,
		AlertForbiddenError | AlertValidationError | AlertPersistenceError | AlertRuleDestinationNotFoundError
	>
	readonly deleteRule: (
		orgId: OrgId,
		permissions: Policy.Grants,
		ruleId: AlertRuleDocument["id"],
	) => Effect.Effect<
		AlertRuleDeleteResponse,
		AlertForbiddenError | AlertPersistenceError | AlertRuleNotFoundError | AlertValidationError
	>
}

/** The org's default anomaly rule (anomaly, no scope), if it has one. */
const findDefaultAnomalyRule = (db: MapleDb, orgId: OrgId) =>
	db
		.run(
			PG.from(AlertRules)
				.select("id", "serviceNamesJson", "environmentsJson", "anomalySignalsJson")
				.where(($) => [$.orgId.eq(orgId), $.signalType.eq("anomaly")]),
		)
		.pipe(
			Effect.map((rows) =>
				Arr.findFirst(rows, (row) => isDefaultAnomalyScope(storedAnomalyScope(row))),
			),
		)

/**
 * Deletes a rule with its deliveries, incidents, states and claim. Run it inside a
 * transaction; the uptime monitor delete reuses it for the monitor's backing rule.
 * Destinations an open incident paged are left one queued `resolve`, so no page outlives the rule.
 */
export const deleteRuleRows = (db: MapleDb, orgId: OrgId, ruleId: AlertRuleId) =>
	Effect.gen(function* () {
		const nowMs = yield* Clock.currentTimeMillis
		// Pages that never left go first. One the dispatcher claims meanwhile survives this delete
		// as in flight, so the read below answers it with an all-clear.
		yield* db.run(
			PG.deleteFrom(AlertDeliveryEvents).where(($) => [
				$.orgId.eq(orgId),
				$.ruleId.eq(ruleId),
				$.eventType.neq("resolve"),
				$.status.in_("queued", "silenced"),
			]),
		)
		const resolves = yield* deletedRuleResolveRows(db, orgId, ruleId, nowMs)
		// An all-clear still on its way out stays: the page it closes is already with the pager.
		yield* db.run(
			PG.deleteFrom(AlertDeliveryEvents).where(($) => [
				$.orgId.eq(orgId),
				$.ruleId.eq(ruleId),
				PG.or($.eventType.neq("resolve"), $.status.in_("success", "failed", "silenced")),
			]),
		)
		// A kept all-clear that never left has its links moved to the alerts list, as the rebuilt
		// ones' do. One on its way out, or a retry, keeps its body: a resend under the same
		// idempotency key must carry the bytes the receiver may already hold.
		const kept = yield* db.run(
			PG.from(AlertDeliveryEvents)
				.select("id", "payloadJson")
				.where(($) => [
					$.orgId.eq(orgId),
					$.ruleId.eq(ruleId),
					$.eventType.eq("resolve"),
					$.status.eq("queued"),
					$.attemptNumber.eq(1),
				]),
		)
		yield* Effect.forEach(
			kept,
			(row) =>
				Option.match(relinkedToAlertsList(row.payloadJson), {
					onNone: () => Effect.void,
					onSome: (payloadJson) =>
						db
							.run(
								PG.update(AlertDeliveryEvents)
									.set({ payloadJson })
									.where(($) => [
										$.orgId.eq(orgId),
										$.id.eq(row.id),
										$.status.eq("queued"),
									]),
							)
							.pipe(Effect.asVoid),
				}),
			{ discard: true },
		)
		yield* db.run(PG.deleteFrom(AlertIncidents).where(($) => [$.orgId.eq(orgId), $.ruleId.eq(ruleId)]))
		yield* db.run(PG.deleteFrom(AlertRuleStates).where(($) => [$.orgId.eq(orgId), $.ruleId.eq(ruleId)]))
		yield* db.run(PG.deleteFrom(AlertRuleClaims).where(($) => [$.ruleId.eq(ruleId)]))
		yield* Effect.forEach(
			Arr.chunksOf(resolves, DELETED_RULE_RESOLVE_INSERT_CHUNK),
			(chunk) => db.run(PG.insertInto(AlertDeliveryEvents).values(chunk)),
			{ discard: true },
		)
		return yield* db.run(
			PG.deleteFrom(AlertRules)
				.where(($) => [$.orgId.eq(orgId), $.id.eq(ruleId)])
				.returning(() => ({ txid: currentTxid })),
		)
	})

export const makeAlertRulePersistence = (options: {
	readonly notifications?: AlertIncidentNotifications
	readonly database: DatabaseApi
	readonly runtime: AlertRuntimeApi
}) => {
	const { database, runtime } = options
	const { listRules, loadEvaluationStates } = makeRuleReads(database)
	const { normalizeRule, normalizeRuleRow } = makeAlertRuleNormalizer(runtime)

	const dbExecute = makeDbExecute(database, "AlertRulesService", makePersistenceError)

	const requireAlertsPermission = Effect.fn("AlertRulesService.requireAlertsPermission")(function* (
		permissions: Policy.Grants,
	) {
		return yield* Policy.check(
			permissions,
			"alerts:manage",
			(denial) =>
				new AlertForbiddenError({
					message: denial.message,
				}),
		)
	})

	/** Writing or running a rule: a raw-SQL one runs its author's ClickHouse every check, so it takes `query:sql` too. */
	const requireRulePermissions = Effect.fn("AlertRulesService.requireRulePermissions")(function* (
		permissions: Policy.Grants,
		signalType: string,
	) {
		yield* requireAlertsPermission(permissions)
		if (signalType !== "raw_query") return
		yield* Policy.check(
			permissions,
			"query:sql",
			(denial) => new AlertForbiddenError({ message: denial.message }),
		)
	})

	const findRuleRow = Effect.fn("AlertRulesService.findRuleRow")(function* (
		orgId: OrgId,
		ruleId: AlertRuleDocument["id"],
	) {
		const rows = yield* dbExecute((db) =>
			db.run(
				selectStoredAlertRules()
					.where(($) => [$.orgId.eq(orgId), $.id.eq(ruleId)])
					.limit(1),
			),
		)
		return rows[0]
	})

	const requireRuleRow = Effect.fn("AlertRulesService.requireRuleRow")(function* (
		orgId: OrgId,
		ruleId: AlertRuleDocument["id"],
	) {
		const row = yield* findRuleRow(orgId, ruleId)
		if (row !== undefined) return row
		return yield* new AlertRuleNotFoundError({
			message: "Alert rule not found",
			ruleId,
		})
	})

	const unknownDestination = (destinationId: AlertDestinationId) =>
		new AlertRuleDestinationNotFoundError({
			message: "Alert rule references an unknown destination",
			destinationId,
		})

	const requireDestinationIds = Effect.fn("AlertRulesService.requireDestinationIds")(function* (
		orgId: OrgId,
		destinationIds: ReadonlyArray<AlertDestinationId>,
	) {
		const missing = yield* dbExecute((db) => missingDestination(db, orgId, destinationIds))
		if (Option.isSome(missing)) return yield* unknownDestination(missing.value)
	})

	const writeRuleRow = Effect.fn("AlertRulesService.writeRuleRow")(function* (
		orgId: OrgId,
		userId: UserId,
		existingId: AlertRuleId | null,
		request: AlertRuleUpsertRequest,
	) {
		const normalized = yield* normalizeRule(orgId, request)
		const ruleId = existingId ?? normalized.id
		const groupByJson =
			normalized.groupBy != null
				? yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))(normalized.groupBy).pipe(
						Effect.mapError(
							() =>
								new AlertPersistenceError({
									message: "Alert rule group-by could not be encoded",
								}),
						),
					)
				: null
		const ruleFields = {
			name: normalized.name,
			notes: normalizeOptionalString(request.notes),
			notificationTemplateJson: normalized.notificationTemplate ?? null,
			enabled: normalized.enabled,
			severity: normalized.severity,
			serviceNamesJson: normalized.serviceNames.length > 0 ? normalized.serviceNames : null,
			excludeServiceNamesJson:
				normalized.excludeServiceNames.length > 0 ? normalized.excludeServiceNames : null,
			environmentsJson: normalized.environments.length > 0 ? normalized.environments : null,
			anomalySignalsJson: normalized.anomalySignals.length > 0 ? normalized.anomalySignals : null,
			tagsJson: normalized.tags.length > 0 ? normalized.tags : null,
			groupBy: groupByJson,
			signalType: normalized.signalType,
			comparator: normalized.comparator,
			threshold: normalized.threshold,
			thresholdUpper: normalized.thresholdUpper,
			thresholdsJson: normalized.thresholds,
			windowMinutes: normalized.windowMinutes,
			evaluationIntervalMinutes: normalized.evaluationIntervalMinutes,
			slowedIntervalMinutes: null,
			slowedAt: null,
			minimumSampleCount: normalized.minimumSampleCount,
			consecutiveBreachesRequired: normalized.consecutiveBreachesRequired,
			breachesOutOf: normalized.breachesOutOf,
			consecutiveHealthyRequired: normalized.consecutiveHealthyRequired,
			renotifyIntervalMinutes: normalized.renotifyIntervalMinutes,
			apdexThresholdMs: normalized.apdexThresholdMs,
			queryBuilderDraftJson: normalized.queryBuilderDraft ?? null,
			rawQuerySql: normalized.rawQuerySql,
			destinationIdsJson: normalized.destinationIds,
			querySpecJson: normalized.compiledPlan.query ?? null,
			reducer: normalized.compiledPlan.reducer,
			sampleCountStrategy: normalized.compiledPlan.sampleCountStrategy,
			noDataBehavior: normalized.compiledPlan.noDataBehavior,
			updatedBy: userId,
		} as const

		const written = yield* dbExecute((db) =>
			db.transaction(
				Effect.gen(function* () {
					yield* lockOrgAlertRules(db, orgId)
					// Destination existence is checked INSIDE the lock: destination
					// deletion takes the same per-org advisory lock around its reference
					// scan, so a rule can no longer commit a reference to a destination
					// whose deletion validated "unreferenced" concurrently.
					const missing = yield* missingDestination(db, orgId, normalized.destinationIds)
					if (Option.isSome(missing)) return yield* unknownDestination(missing.value)
					const sameName = yield* db.run(
						PG.from(AlertRules)
							.select("id")
							.where(($) => [$.orgId.eq(orgId), $.name.eq(normalized.name), $.id.neq(ruleId)]),
					)
					if (sameName.length > 0) {
						return yield* makeAlertValidationError(
							`There is already an alert rule named "${normalized.name}". Choose another name.`,
						)
					}
					// Chains likewise: their deletion scans rules for references under this lock.
					const chainIds = Arr.dedupe(
						Arr.filterMap(normalized.thresholds, (tier) =>
							tier.escalationChainId == null
								? Result.failVoid
								: Result.succeed(tier.escalationChainId),
						),
					)
					if (chainIds.length > 0) {
						const chainRows = yield* db.run(
							PG.from(EscalationChains)
								.select("id")
								.where(($) => [$.orgId.eq(orgId), $.id.in_(...chainIds)]),
						)
						if (chainRows.length < chainIds.length) {
							return yield* makeAlertValidationError(
								"Alert rule references an unknown escalation chain",
							)
						}
					}
					// One default anomaly rule per org, kept enabled and unscoped while it exists. Read
					// under the lock for every write, so a concurrent edit cannot turn this row into it unseen.
					const defaultAnomalyRule = yield* findDefaultAnomalyRule(db, orgId)
					// Only the backfill creates the default; it stays an enabled, unscoped anomaly rule.
					const isTheDefault = Option.exists(defaultAnomalyRule, (rule) => rule.id === existingId)
					if (isTheDefault) {
						if (!normalized.enabled || normalized.signalType !== "anomaly") {
							return yield* makeAlertValidationError(DEFAULT_ANOMALY_RULE_PROTECTED_MESSAGE)
						}
						if (!isDefaultAnomalyScope(normalized)) {
							return yield* makeAlertValidationError(DEFAULT_ANOMALY_RULE_SCOPE_MESSAGE)
						}
					} else if (normalized.signalType === "anomaly" && isDefaultAnomalyScope(normalized)) {
						return yield* makeAlertValidationError(DEFAULT_ANOMALY_RULE_SYSTEM_MESSAGE)
					}
					if (normalized.enabled) {
						const activeRows = yield* db.run(
							PG.from(AlertRules)
								.select(
									"id",
									"signalType",
									"serviceNamesJson",
									"environmentsJson",
									"anomalySignalsJson",
								)
								// Managed rules (monitors, SLOs) are not counted against the rule cap.
								.where(($) => [
									$.orgId.eq(orgId),
									$.enabled.eq(true),
									$.signalType.notIn(...MANAGED_SIGNAL_TYPES),
								]),
						)
						const alreadyActive =
							existingId != null && Arr.some(activeRows, (row) => row.id === existingId)
						// The system creates the default anomaly rule, so it takes no slot from the cap.
						const counted = Arr.filter(
							activeRows,
							(row) =>
								!(
									row.signalType === "anomaly" &&
									isDefaultAnomalyScope(storedAnomalyScope(row))
								),
						).length
						if (!alreadyActive && counted >= MAX_ACTIVE_ALERT_RULES_PER_ORG) {
							return yield* makeAlertValidationError(
								`Organizations may have at most ${MAX_ACTIVE_ALERT_RULES_PER_ORG} active alert rules`,
							)
						}
					}

					const [previousRow] =
						existingId == null
							? []
							: yield* db.run(
									selectStoredAlertRules().where(($) => [
										$.orgId.eq(orgId),
										$.id.eq(existingId),
									]),
								)
					if (existingId != null && previousRow === undefined) {
						return yield* new AlertRuleNotFoundError({
							message: "Alert rule not found",
							ruleId: existingId,
						})
					}
					const previous =
						previousRow === undefined ? Option.none() : yield* storedRuleCondition(previousRow)
					const conditionChanged = Option.match(previous, {
						onNone: () => true,
						onSome: (condition) => tierConditionChanged(condition, normalized),
					})
					// Judged against the row read under the lock, so the retry of an edit that
					// failed here judges it again instead of finding nothing changed.
					const staleKeys =
						previousRow === undefined
							? []
							: yield* normalizeRuleRow(previousRow).pipe(
									Effect.map((stored) =>
										ruleStartsFresh(stored, normalized)
											? ("all" as const)
											: Arr.fromIterable(computeStaleGroupKeys(stored, normalized)),
									),
									Effect.catchTag(
										"@maple/http/errors/AlertRuleStoredConfigInvalidError",
										() => Effect.succeed("all" as const),
									),
								)

					const nowMs = yield* runtime.now
					const timestamp =
						previousRow === undefined
							? nowMs
							: Num.ReducerMax.combine(nowMs, Num.increment(previousRow.updatedAt))
					const rows = yield* existingId == null
						? db.run(
								PG.insertInto(AlertRules)
									.values({
										id: ruleId,
										orgId,
										...ruleFields,
										updatedAt: timestamp,
										createdAt: timestamp,
										createdBy: userId,
									})
									.returning(($) => ({ ...storedAlertRuleColumns($), txid: currentTxid })),
							)
						: Effect.andThen(
								// Ends any tick's claim on the old config: its next fenced write
								// fails with AlertRuleClaimLostError instead of paging on it.
								db.run(
									PG.deleteFrom(AlertRuleClaims).where(($) => [$.ruleId.eq(existingId)]),
								),
								db
									.run(
										PG.update(AlertRules)
											.set({ ...ruleFields, updatedAt: timestamp })
											.where(($) => [$.orgId.eq(orgId), $.id.eq(existingId)])
											.returning(($) => ({
												...storedAlertRuleColumns($),
												txid: currentTxid,
											})),
									)
									.pipe(
										// Ticks judged against the old condition must not count toward the new one.
										// Read under the lock, so a concurrent edit cannot restore it unnoticed.
										Effect.tap(() =>
											conditionChanged && staleKeys !== "all"
												? db.run(
														PG.update(AlertRuleStates)
															.set({
																historyJson: [],
																consecutiveBreaches: 0,
																consecutiveHealthy: 0,
																updatedAt: timestamp,
															})
															.where(($) => [
																$.orgId.eq(orgId),
																$.ruleId.eq(existingId),
															]),
													)
												: Effect.void,
										),
									),
							)
					const retirement =
						existingId === null
							? { retired: [], timestamp }
							: yield* retireAlertGroups(
									db,
									orgId,
									{ ...normalized, id: ruleId },
									staleKeys,
									runtime.now,
									options.notifications,
								)
					if (staleKeys === "all") {
						yield* db.run(
							PG.update(AlertIncidents)
								.set({ quietSince: null })
								.where(($) => [
									$.orgId.eq(orgId),
									$.ruleId.eq(ruleId),
									$.quietSince.isNotNull(),
								]),
						)
					}
					return { rows, ...retirement }
				}),
			),
		)
		return {
			normalized,
			ruleId,
			timestamp: written.timestamp,
			retired: written.retired,
			txid: readTxid(written.rows),
			row: written.rows[0],
		}
	})

	const upsertRuleRow = Effect.fn("AlertRulesService.upsertRuleRow")(function* (
		orgId: OrgId,
		userId: UserId,
		existingId: AlertRuleId,
		request: AlertRuleUpsertRequest,
		afterCommit?: (
			rule: NormalizedRule,
			retired: RetiredIncidents,
			timestamp: number,
		) => Effect.Effect<void>,
	) {
		const { ruleId, txid, retired, timestamp, normalized, row } = yield* writeRuleRow(
			orgId,
			userId,
			existingId,
			request,
		)
		// Announce before decoding. A later edit must not change the document paired with this txid.
		if (afterCommit) yield* afterCommit({ ...normalized, id: ruleId }, retired, timestamp)
		if (row === undefined) {
			return yield* new AlertPersistenceError({
				message: "Alert rule row was not readable after it was saved",
			})
		}
		const stateByRule = yield* loadEvaluationStates(orgId, ruleId)
		const document = yield* rowToRuleDocument(row, stateByRule.get(ruleId))
		return {
			document: txid === undefined ? document : new AlertRuleDocument({ ...document, txid }),
		}
	})

	const createRule = Effect.fn("AlertRulesService.createRule")(function* (
		orgId: OrgId,
		userId: UserId,
		permissions: Policy.Grants,
		request: AlertRuleUpsertRequest,
	) {
		yield* requireRulePermissions(permissions, request.signalType)
		const { normalized, timestamp, txid } = yield* writeRuleRow(orgId, userId, null, request).pipe(
			Effect.catchTag("@maple/http/errors/AlertRuleNotFoundError", (error) =>
				Effect.fail(new AlertPersistenceError({ message: error.message })),
			),
		)
		return normalizedRuleToDocument(normalized, {
			notes: normalizeOptionalString(request.notes),
			userId,
			timestamp,
			...(!(txid === undefined) ? { txid } : undefined),
		})
	})

	const deleteRule = Effect.fn("AlertRulesService.deleteRule")(function* (
		orgId: OrgId,
		permissions: Policy.Grants,
		ruleId: AlertRuleDocument["id"],
	) {
		yield* requireAlertsPermission(permissions)
		const row = yield* requireRuleRow(orgId, ruleId)
		// Hidden from the generic rule APIs: a managed rule is deleted with its owner.
		if (isManagedSignalType(row.signalType)) {
			return yield* new AlertRuleNotFoundError({ message: managedRuleMessage(row.signalType), ruleId })
		}
		const deleted = yield* dbExecute((db) =>
			db.transaction(
				Effect.gen(function* () {
					yield* lockOrgAlertRules(db, orgId)
					const defaultAnomalyRule = yield* findDefaultAnomalyRule(db, orgId)
					if (Option.isSome(defaultAnomalyRule) && defaultAnomalyRule.value.id === ruleId) {
						return yield* makeAlertValidationError(DEFAULT_ANOMALY_RULE_PROTECTED_MESSAGE)
					}
					return yield* deleteRuleRows(db, orgId, ruleId)
				}),
			),
		)
		const txid = readTxid(deleted)
		return new AlertRuleDeleteResponse({
			id: ruleId,
			...Option.match(Option.fromUndefinedOr(txid), {
				onNone: () => undefined,
				onSome: (txid) => ({ txid }),
			}),
		})
	})

	return {
		listRules,
		createRule,
		deleteRule,
		requireRulePermissions,
		normalizeRule,
		normalizeRuleRow,
		requireRuleRow,
		requireDestinationIds,
		upsertRuleRow,
	}
}

export class AlertRulesService extends Context.Service<AlertRulesService, AlertRulesServiceApi>()(
	"@maple/backend/services/alerts/AlertRulesService",
	{
		make: Effect.gen(function* () {
			const database = yield* Database
			const runtime = yield* AlertRuntime
			const persistence = makeAlertRulePersistence({ database, runtime })
			return {
				listRules: persistence.listRules,
				createRule: persistence.createRule,
				deleteRule: persistence.deleteRule,
			} satisfies AlertRulesServiceApi
		}),
	},
) {
	static readonly layer = Layer.effect(this, this.make)
}
