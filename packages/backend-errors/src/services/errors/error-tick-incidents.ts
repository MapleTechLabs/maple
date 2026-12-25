import { randomUUID } from "node:crypto"
import * as Orm from "@maple-dev/effect-orm/database"
import * as PG from "@maple-dev/effect-orm/postgres"
import {
	ErrorIncidents,
	ErrorIssues,
	ErrorIssueStates,
	type ErrorIncidentRow,
	type ErrorIssueRow,
	type ErrorNotificationPolicyRow,
} from "@maple/db/tables"
import type { MapleDb, MapleDbError } from "@maple/db/client"
import { msToSqlTimestamp } from "@maple/backend-platform/time"
import type { ErrorIncidentId, ErrorIncidentReason, ErrorIssueId, IssueSeverity } from "@maple/domain/http"
import { snoozeHolds, SYSTEM_WORKFLOW_MOVES } from "@maple/domain/error-issue-lifecycle"
import { regressedColumns } from "./issue-reopen"
import {
	type ErrorEnvironmentObservation,
	type PlannedErrorNotification,
	EMPTY_ERROR_NOTIFICATION_SCOPE,
	extractTriggeringScopes,
	filterRegressingEnvironments,
	hasAnyPolicyDestinations,
	mergeEnvironmentObservations,
	mergeTriggeringScopes,
	planOpenErrorNotifications,
	planResolveErrorNotifications,
} from "./error-notification-routing"
import {
	chunks,
	inChunks,
	type ErrorTickScanRow,
	type ErrorTickTransaction,
	type PendingErrorTriage,
	type PersistErrorTickWindowInput,
} from "./error-tick-types"
import { Array as Arr, Effect, Number as Num, Order } from "effect"

/**
 * How long after an issue is resolved before an occurrence counts as a
 * regression. Covers the rollout window: a fix marked done is not live
 * everywhere the same second, and stragglers from the pre-fix build would
 * otherwise reopen the issue immediately.
 */
const REGRESSION_GRACE_MS = Num.multiply(Num.multiply(60, 60), 1000)

interface NotificationPayload {
	readonly kind: "open" | "resolve"
	readonly issueId: string
	readonly incidentId: string
	readonly serviceName: string
	readonly exceptionType: string
	readonly deploymentEnv?: string | null | undefined
	readonly severity: "warning" | "critical"
	readonly threshold: number
	readonly count: number
}

export interface ObservedIssue {
	readonly issueId: ErrorIssueId
	readonly row: ErrorTickScanRow
	readonly isNewIssue: boolean
	readonly wasRegression: boolean
	readonly priorSeverity: IssueSeverity | null
	readonly priorResolvedVersions: ReadonlyArray<string>
}

/**
 * Whether an occurrence on a resolved issue is a genuine regression.
 *
 * Two guards, and the second is the one that matters for shipped clients.
 * `maple-cli` runs on other people's machines: after a fix ships, every old
 * binary in the wild keeps emitting the bug forever. Under the previous rule —
 * any occurrence on a `done` issue reopens it — those issues could never stay
 * fixed, which is why agents kept re-fixing the same bug.
 *
 * Version comparison is set MEMBERSHIP, never ordering: `maple-cli` reports
 * semver ("0.0.18") while the Workers report git SHAs, so "newer than the fix"
 * is not a question these strings can answer. A build already running when the
 * issue was resolved is an old client; a build we had not seen then is a real
 * regression, which is exactly the signal wanted.
 *
 * The rule only engages for services that actually report `service.version`.
 * Where it is absent the guard degrades to the old behaviour — any occurrence
 * reopens — which is the safe direction but silent, so the binding matters:
 * `COMMIT_SHA` is bound for the api/alerting/electric-sync Workers and reaches
 * `service.version` via `resolveResourceFromEnv`, the web build stamps
 * `VITE_COMMIT_SHA`, and `maple-cli` reports `MAPLE_VERSION`.
 */
export const isRegression = (
	prior: Pick<ErrorIssueRow, "workflowState" | "resolvedAt" | "resolvedVersionsJson">,
	row: Pick<ErrorTickScanRow, "lastSeenMs" | "serviceVersions">,
): boolean => {
	if (!Arr.contains(SYSTEM_WORKFLOW_MOVES.regress.from, prior.workflowState)) return false

	const resolvedAtMs = prior.resolvedAt
	if (resolvedAtMs !== null && row.lastSeenMs < Num.sum(resolvedAtMs, REGRESSION_GRACE_MS)) return false

	// A window can carry several builds. It is a regression if ANY of them was
	// not already running when the issue was resolved — one new build firing is
	// the signal, and it must not be masked by old clients in the same window.
	// A window with no build information at all cannot be ruled out either.
	if (row.serviceVersions.length === 0) return true
	return Arr.some(row.serviceVersions, (version) => !prior.resolvedVersionsJson.includes(version))
}

/**
 * Why a newly claimed incident opened when an issue has no open incident:
 * - `regression`: a resolved (`done`) issue actually reopened via `applyRegressions`.
 * - `first_seen`: the issue itself was created in this window (`prior === undefined`).
 * - `reopened`: an existing unresolved issue flared up again after a prior incident resolved.
 */
export const incidentReasonFor = (entry: {
	readonly isNewIssue: boolean
	readonly wasRegression: boolean
}): ErrorIncidentReason => (entry.wasRegression ? "regression" : entry.isNewIssue ? "first_seen" : "reopened")

const openNotificationsEnabled = (
	policy: ErrorNotificationPolicyRow,
	reason: ErrorIncidentReason,
	count: number,
): boolean =>
	policy.enabled &&
	count >= policy.minOccurrenceCount &&
	((reason === "first_seen" && policy.notifyOnFirstSeen) ||
		(reason === "regression" && policy.notifyOnRegression))

const newestIncidentOrder = Order.combineAll<{
	readonly id: ErrorIncidentId
	readonly createdAt: number
	readonly firstTriggeredAt: number
}>([
	Order.mapInput(Order.flip(Order.Number), (row) => row.createdAt),
	Order.mapInput(Order.flip(Order.Number), (row) => row.firstTriggeredAt),
	Order.mapInput(Order.flip(Order.String), (row) => row.id),
])

/**
 * Walks an issue's incidents from newest to oldest to find whether the current
 * unalerted incident chain carries a deferred `first_seen` or `regression` open
 * notification. Stops as soon as any incident already dispatched (or a manual
 * incident is reached), so issues that already alerted never re-alert.
 */
const deferredNotificationReason = (
	incidentsNewestFirst: ReadonlyArray<{
		readonly reason: ErrorIncidentReason
		readonly notificationDispatched: boolean
	}>,
): "first_seen" | "regression" | undefined => {
	for (const incident of incidentsNewestFirst) {
		if (incident.notificationDispatched) return undefined
		if (incident.reason === "first_seen" || incident.reason === "regression") {
			return incident.reason
		}
		if (incident.reason !== "reopened") return undefined
	}
	return undefined
}

/**
 * When a `reopened` incident carries a deferred `regression` notification, only
 * occurrences from a build not already running at resolution (or unversioned
 * telemetry) may trigger that regression alert. Pre-fix builds stay silent and
 * keep `notificationDispatched = false` so the regression alert waits for a
 * genuinely regressing build.
 */
const hasNewBuildForDeferredRegression = (
	row: ErrorTickScanRow,
	observations: ReadonlyArray<ErrorEnvironmentObservation>,
	resolvedVersions: ReadonlyArray<string>,
): boolean => {
	if (resolvedVersions.length === 0) return true
	if (observations.length > 0) {
		return Arr.some(
			observations,
			(obs) =>
				obs.serviceVersions.length === 0 ||
				Arr.some(obs.serviceVersions, (version) => !resolvedVersions.includes(version)),
		)
	}
	return (
		row.serviceVersions.length === 0 ||
		Arr.some(row.serviceVersions, (version) => !resolvedVersions.includes(version))
	)
}

export const buildPlannedNotificationRows = (
	input: Pick<PersistErrorTickWindowInput, "orgId" | "windowEndMs">,
	planned: ReadonlyArray<PlannedErrorNotification>,
	basePayload: Omit<NotificationPayload, "deploymentEnv" | "count">,
) =>
	Arr.flatMap(planned, (entry) => {
		const payload: NotificationPayload = {
			...basePayload,
			...(entry.deploymentEnv !== null ? { deploymentEnv: entry.deploymentEnv } : undefined),
			count: entry.count,
		}
		return Arr.map(entry.destinationIds, (destinationId) => ({
			id: randomUUID(),
			orgId: input.orgId,
			destinationId,
			deliveryKey: entry.deliveryKey,
			payloadJson: payload,
			status: "queued" as const,
			attemptCount: 0,
			scheduledAt: input.windowEndMs,
			claimedAt: null,
			claimExpiresAt: null,
			claimedBy: null,
			attemptedAt: null,
			errorMessage: null,
			createdAt: input.windowEndMs,
			updatedAt: input.windowEndMs,
		}))
	})

export type PlannedNotificationRow = ReturnType<typeof buildPlannedNotificationRows>[number]

/** The resolve notifications a closed incident owes under the org's policy. */
export const planIncidentResolve = (
	input: Pick<
		PersistErrorTickWindowInput,
		"orgId" | "windowEndMs" | "policy" | "destinationIds" | "environmentRoutes" | "notificationScope"
	>,
	incident: ErrorIncidentRow,
	issue: Pick<ErrorIssueRow, "serviceName" | "exceptionType">,
): ReadonlyArray<PlannedNotificationRow> => {
	if (!input.policy.enabled || !input.policy.notifyOnResolve) return []
	// Held below the minimum count, its open was never announced.
	if (!incident.notificationDispatched) return []
	const planned = planResolveErrorNotifications({
		orgId: input.orgId,
		incidentId: incident.id,
		serviceName: issue.serviceName,
		totalCount: incident.occurrenceCount,
		deploymentEnvs: incident.deploymentEnvsJson,
		triggeringScopes: incident.triggeringScopesJson,
		defaultDestinationIds: input.destinationIds,
		environmentRoutes: input.environmentRoutes ?? [],
		scope: input.notificationScope,
	})
	return buildPlannedNotificationRows(input, planned, {
		kind: "resolve",
		issueId: incident.issueId,
		incidentId: incident.id,
		serviceName: issue.serviceName,
		exceptionType: issue.exceptionType,
		severity: input.policy.severity,
		threshold: input.policy.minOccurrenceCount,
	})
}

/**
 * Reopen fixed issues as `regressed`, guarded on `done`: the scan read the state with a plain
 * SELECT, so a human transition committed since then (a re-triage, a `cancelled`) wins and the
 * row is left alone. Returns the ids that actually reopened, plus the lost ones whose current
 * state still suppresses them (closed again, or a `wontfix` under an active snooze), so the
 * tick keeps them out of the incident path instead of trusting the scan's stale read.
 */
export const applyRegressions = (
	tx: MapleDb,
	input: Pick<PersistErrorTickWindowInput, "orgId" | "windowEndMs">,
	issueIds: ReadonlyArray<ErrorIssueId>,
): Effect.Effect<
	{ readonly reopened: ReadonlySet<ErrorIssueId>; readonly stillSuppressed: ReadonlySet<ErrorIssueId> },
	MapleDbError
> =>
	Effect.gen(function* () {
		const reopened = yield* inChunks(issueIds, (chunk) =>
			tx.run(
				PG.update(ErrorIssues)
					.set(($) => regressedColumns($.regressionCount.add(1), input.windowEndMs))
					.where(($) => [
						$.orgId.eq(input.orgId),
						$.id.in_(...chunk),
						$.workflowState.in_(...SYSTEM_WORKFLOW_MOVES.regress.from),
					])
					.returning("id"),
			),
		)
		const lost = Num.subtract(issueIds.length, reopened.length)
		if (lost > 0) {
			yield* Effect.annotateCurrentSpan({ "maple.error_tick.regressions_lost": lost })
			yield* Effect.logInfo("Regression lost to a concurrent transition").pipe(
				Effect.annotateLogs({ orgId: input.orgId, lost }),
			)
		}
		const reopenedIds = new Set(Arr.map(reopened, (row) => row.id))
		const lostIds = Arr.filter(issueIds, (id) => !reopenedIds.has(id))
		const current = yield* inChunks(lostIds, (chunk) =>
			tx.run(
				PG.from(ErrorIssues)
					.select("id", "workflowState", "snoozeUntil")
					.where(($) => [$.orgId.eq(input.orgId), $.id.in_(...chunk)]),
			),
		)
		const stillSuppressed = Arr.filter(
			current,
			(row) => row.workflowState === "done" || snoozeHolds(row, input.windowEndMs),
		)
		return { reopened: reopenedIds, stillSuppressed: new Set(Arr.map(stillSuppressed, (row) => row.id)) }
	})

/**
 * Refresh already-open incidents (including deferred in-scope notifications) and claim new
 * open incidents for observed issues that do not currently have one.
 */
export const syncOpenIncidents = (
	tx: ErrorTickTransaction,
	input: PersistErrorTickWindowInput,
	observed: ReadonlyArray<ObservedIssue>,
	windowEndSql: string,
): Effect.Effect<
	{
		readonly incidentsOpened: number
		readonly pendingTriages: ReadonlyArray<PendingErrorTriage>
		readonly notifications: ReadonlyArray<PlannedNotificationRow>
	},
	MapleDbError
> =>
	Effect.gen(function* () {
		const windowEnd = input.windowEndMs
		const notifications: Array<PlannedNotificationRow> = []
		const observedIssueIds = Arr.map(observed, (entry) => entry.issueId)
		const states = yield* inChunks(observedIssueIds, (chunk) =>
			tx.run(
				PG.from(ErrorIssueStates)
					.select()
					.where(($) => [$.orgId.eq(input.orgId), $.issueId.in_(...chunk)]),
			),
		)
		const stateByIssue = new Map(Arr.map(states, (row) => [row.issueId, row]))

		const refreshing: Array<{
			readonly incidentId: ErrorIncidentId
			readonly issueId: ErrorIssueId
			readonly row: ErrorTickScanRow
			readonly priorResolvedVersions: ReadonlyArray<string>
		}> = []
		const claiming: Array<{
			readonly incidentId: ErrorIncidentId
			readonly reason: ErrorIncidentReason
			readonly entry: ObservedIssue
		}> = []
		for (const entry of observed) {
			const openIncidentId = stateByIssue.get(entry.issueId)?.openIncidentId
			if (openIncidentId) {
				refreshing.push({
					incidentId: openIncidentId,
					issueId: entry.issueId,
					row: entry.row,
					priorResolvedVersions: entry.priorResolvedVersions,
				})
			} else {
				claiming.push({
					incidentId: input.makeIncidentId(),
					reason: incidentReasonFor(entry),
					entry,
				})
			}
		}

		yield* Effect.forEach(
			chunks(refreshing),
			(chunk) =>
				Effect.gen(function* () {
					const incidentValues = Orm.sql.join(
						Arr.map(
							chunk,
							(item) =>
								Orm.sql`(${item.incidentId}::text, ${msToSqlTimestamp(item.row.lastSeenMs)}::timestamptz, ${item.row.count}::integer)`,
						),
					)
					yield* tx.execute(Orm.sql`
				update error_incidents as t
				set last_triggered_at = greatest(t.last_triggered_at, v.last_seen),
				    occurrence_count = t.occurrence_count + v.cnt,
				    updated_at = ${windowEndSql}::timestamptz
				from (values ${incidentValues}) as v(incident_id, last_seen, cnt)
				where t.id = v.incident_id
			`)

					const stateValues = Orm.sql.join(
						Arr.map(
							chunk,
							(item) =>
								Orm.sql`(${item.issueId}::text, ${msToSqlTimestamp(item.row.lastSeenMs)}::timestamptz)`,
						),
					)
					yield* tx.execute(Orm.sql`
				update error_issue_states as t
				set last_observed_occurrence_at = greatest(t.last_observed_occurrence_at, v.last_seen),
				    last_evaluated_at = ${windowEndSql}::timestamptz,
				    updated_at = ${windowEndSql}::timestamptz
				from (values ${stateValues}) as v(issue_id, last_seen)
				where t.org_id = ${input.orgId} and t.issue_id = v.issue_id
			`)
				}),
			{ discard: true },
		)

		const notificationScope = input.notificationScope ?? EMPTY_ERROR_NOTIFICATION_SCOPE
		const environmentRoutes = input.environmentRoutes ?? []
		const hasDestinations = hasAnyPolicyDestinations(input.destinationIds, environmentRoutes)

		const loadDeferredReasons = (issueIds: ReadonlyArray<ErrorIssueId>) =>
			issueIds.length === 0 ||
			!input.policy.enabled ||
			(!input.policy.notifyOnFirstSeen && !input.policy.notifyOnRegression) ||
			!hasDestinations
				? Effect.succeed(new Map<ErrorIssueId, "first_seen" | "regression">())
				: inChunks(issueIds, (chunk) =>
						tx.run(
							PG.from(ErrorIncidents)
								.select(
									"id",
									"issueId",
									"reason",
									"notificationDispatched",
									"createdAt",
									"firstTriggeredAt",
								)
								.where(($) => [$.orgId.eq(input.orgId), $.issueId.in_(...chunk)]),
						),
					).pipe(
						Effect.map((rows) => {
							const byIssue = new Map<
								ErrorIssueId,
								Array<{
									readonly id: ErrorIncidentId
									readonly reason: ErrorIncidentReason
									readonly notificationDispatched: boolean
									readonly createdAt: number
									readonly firstTriggeredAt: number
								}>
							>()
							for (const row of rows) {
								const list = byIssue.get(row.issueId)
								if (list === undefined) {
									byIssue.set(row.issueId, [row])
								} else {
									list.push(row)
								}
							}
							const out = new Map<ErrorIssueId, "first_seen" | "regression">()
							for (const [issueId, list] of byIssue) {
								const trigger = deferredNotificationReason(
									Arr.sort(list, newestIncidentOrder),
								)
								if (trigger !== undefined) out.set(issueId, trigger)
							}
							return out
						}),
					)

		// An incident whose open notification was deferred (e.g. opened outside the policy's
		// environment/service scope or below `min_occurrence_count`) stays eligible to send
		// its first notification if a qualifying occurrence arrives while the incident is open.
		if (refreshing.length > 0 && input.policy.enabled && hasDestinations) {
			const pendingOpenIncidents = yield* inChunks(
				Arr.dedupe(Arr.map(refreshing, (item) => item.incidentId)),
				(chunk) =>
					tx.run(
						PG.from(ErrorIncidents)
							.select()
							.where(($) => [
								$.orgId.eq(input.orgId),
								$.id.in_(...chunk),
								$.status.eq("open"),
								$.notificationDispatched.eq(false),
							]),
					),
			)
			if (pendingOpenIncidents.length > 0) {
				const pendingById = new Map(
					Arr.map(pendingOpenIncidents, (incident) => [incident.id, incident]),
				)
				const pendingReopenedIssueIds = Arr.dedupe(
					Arr.flatMap(pendingOpenIncidents, (incident) =>
						incident.reason === "reopened" ? [incident.issueId] : [],
					),
				)
				const deferredRefreshReasonByIssue = yield* loadDeferredReasons(pendingReopenedIssueIds)
				const dispatchedUpdates: Array<{
					readonly id: ErrorIncidentId
					readonly deploymentEnvsJson: ReadonlyArray<string>
					readonly triggeringScopesJson: ReadonlyArray<{
						readonly serviceName: string
						readonly deploymentEnv: string
					}>
				}> = []
				for (const item of refreshing) {
					const incident = pendingById.get(item.incidentId)
					if (incident === undefined) continue
					const effectiveReason =
						incident.reason === "reopened"
							? (deferredRefreshReasonByIssue.get(item.issueId) ?? incident.reason)
							: incident.reason
					if (!openNotificationsEnabled(input.policy, effectiveReason, item.row.count)) continue
					const rawObservations = item.row.environmentObservations ?? []
					const mergedObservations = mergeEnvironmentObservations(rawObservations, [])
					if (
						incident.reason === "reopened" &&
						effectiveReason === "regression" &&
						!hasNewBuildForDeferredRegression(
							item.row,
							mergedObservations,
							item.priorResolvedVersions,
						)
					)
						continue
					const triggeringObservations =
						effectiveReason === "regression"
							? filterRegressingEnvironments(mergedObservations, item.priorResolvedVersions)
							: mergedObservations
					const planned = planOpenErrorNotifications({
						orgId: input.orgId,
						incidentId: incident.id,
						serviceName: item.row.serviceName,
						totalCount: item.row.count,
						observations: triggeringObservations,
						defaultDestinationIds: input.destinationIds,
						environmentRoutes,
						scope: notificationScope,
					})
					if (planned.length === 0) continue
					notifications.push(
						...buildPlannedNotificationRows(input, planned, {
							kind: "open",
							issueId: item.issueId,
							incidentId: incident.id,
							serviceName: item.row.serviceName,
							exceptionType: item.row.exceptionType,
							severity: input.policy.severity,
							threshold: input.policy.minOccurrenceCount,
						}),
					)
					dispatchedUpdates.push({
						id: incident.id,
						deploymentEnvsJson: Arr.dedupe([
							...incident.deploymentEnvsJson,
							...Arr.filter(
								Arr.map(triggeringObservations, (obs) => obs.deploymentEnv),
								(env) => env !== "",
							),
						]),
						triggeringScopesJson: mergeTriggeringScopes(
							incident.triggeringScopesJson,
							extractTriggeringScopes(triggeringObservations, item.row.serviceName),
						),
					})
				}
				yield* Effect.forEach(
					dispatchedUpdates,
					(update) =>
						tx.run(
							PG.update(ErrorIncidents)
								.set({
									deploymentEnvsJson: update.deploymentEnvsJson,
									triggeringScopesJson: update.triggeringScopesJson,
									notificationDispatched: true,
									updatedAt: windowEnd,
								})
								.where(($) => [$.orgId.eq(input.orgId), $.id.eq(update.id)]),
						),
					{ discard: true },
				)
			}
		}

		const pendingTriages: PendingErrorTriage[] = []
		let incidentsOpened = 0

		if (claiming.length > 0) {
			// The conditional upsert is the single-open-incident guard: a row whose
			// `open_incident_id` is already set fails the `setWhere` and is therefore
			// absent from RETURNING, so the claimed set is exactly what came back.
			const claimed = yield* inChunks(claiming, (chunk) =>
				tx.run(
					PG.insertInto(ErrorIssueStates)
						.values(
							Arr.map(chunk, (item) => ({
								orgId: input.orgId,
								issueId: item.entry.issueId,
								lastObservedOccurrenceAt: item.entry.row.lastSeenMs,
								lastEvaluatedAt: windowEnd,
								openIncidentId: item.incidentId,
								updatedAt: windowEnd,
							})),
						)
						.onConflictDoUpdate({
							target: ["orgId", "issueId"],
							set: (_, excluded) => ({
								lastObservedOccurrenceAt: excluded.lastObservedOccurrenceAt,
								lastEvaluatedAt: excluded.lastEvaluatedAt,
								openIncidentId: excluded.openIncidentId,
								updatedAt: excluded.updatedAt,
							}),
							where: ($) => $.openIncidentId.isNull(),
						})
						.returning("issueId", "openIncidentId"),
				),
			)

			const claimedIncidentByIssue = new Map(
				Arr.map(claimed, (row) => [row.issueId, row.openIncidentId]),
			)
			const opened = Arr.filter(
				claiming,
				(item) => claimedIncidentByIssue.get(item.entry.issueId) === item.incidentId,
			)

			if (opened.length > 0) {
				// If an issue's prior `first_seen` or `regression` incident was deferred (below
				// `min_occurrence_count` or outside notification scope) and auto-resolved
				// without ever notifying, let its first qualifying `reopened` flare-up
				// deliver that deferred alert once under the originating policy toggle.
				// Existing issues whose latest chain already notified never re-alert.
				const reopenedIssueIds = Arr.dedupe(
					Arr.flatMap(opened, (item) => (item.reason === "reopened" ? [item.entry.issueId] : [])),
				)
				const deferredOpenReasonByIssue = yield* loadDeferredReasons(reopenedIssueIds)

				const openedWithPlans = Arr.map(opened, (item) => {
					const effectiveReason =
						item.reason === "reopened"
							? (deferredOpenReasonByIssue.get(item.entry.issueId) ?? item.reason)
							: item.reason
					const rawObservations = item.entry.row.environmentObservations ?? []
					const mergedObservations = mergeEnvironmentObservations(rawObservations, [])
					const deferredRegressionMatchesBuild =
						item.reason !== "reopened" ||
						effectiveReason !== "regression" ||
						hasNewBuildForDeferredRegression(
							item.entry.row,
							mergedObservations,
							item.entry.priorResolvedVersions,
						)
					const triggeringObservations =
						effectiveReason === "regression"
							? filterRegressingEnvironments(
									mergedObservations,
									item.entry.priorResolvedVersions,
								)
							: mergedObservations
					const openEventEnabled =
						input.policy.enabled &&
						((effectiveReason === "first_seen" && input.policy.notifyOnFirstSeen) ||
							(effectiveReason === "regression" && input.policy.notifyOnRegression))
					const inScopePlanned =
						openEventEnabled && hasDestinations && deferredRegressionMatchesBuild
							? planOpenErrorNotifications({
									orgId: input.orgId,
									incidentId: item.incidentId,
									serviceName: item.entry.row.serviceName,
									totalCount: item.entry.row.count,
									observations: triggeringObservations,
									defaultDestinationIds: input.destinationIds,
									environmentRoutes,
									scope: notificationScope,
								})
							: []
					const planned =
						item.entry.row.count >= input.policy.minOccurrenceCount ? inScopePlanned : []
					const deferredNotification = openEventEnabled && hasDestinations && planned.length === 0
					return {
						item,
						triggeringObservations,
						planned,
						notificationDispatched: !deferredNotification,
					}
				})

				yield* Effect.forEach(
					chunks(openedWithPlans),
					(chunk) =>
						tx.run(
							PG.insertInto(ErrorIncidents).values(
								Arr.map(
									chunk,
									({ item, triggeringObservations, notificationDispatched }) => ({
										id: item.incidentId,
										orgId: input.orgId,
										issueId: item.entry.issueId,
										status: "open" as const,
										reason: item.reason,
										firstTriggeredAt: item.entry.row.firstSeenMs,
										lastTriggeredAt: item.entry.row.lastSeenMs,
										resolvedAt: null,
										occurrenceCount: item.entry.row.count,
										deploymentEnvsJson: Arr.dedupe(
											Arr.filter(
												Arr.map(triggeringObservations, (obs) => obs.deploymentEnv),
												(env) => env !== "",
											),
										),
										triggeringScopesJson: extractTriggeringScopes(
											triggeringObservations,
											item.entry.row.serviceName,
										),
										notificationDispatched,
										createdAt: windowEnd,
										updatedAt: windowEnd,
									}),
								),
							),
						),
					{ discard: true },
				)
				incidentsOpened = opened.length

				for (const { item, planned } of openedWithPlans) {
					if (planned.length > 0) {
						notifications.push(
							...buildPlannedNotificationRows(input, planned, {
								kind: "open",
								issueId: item.entry.issueId,
								incidentId: item.incidentId,
								serviceName: item.entry.row.serviceName,
								exceptionType: item.entry.row.exceptionType,
								severity: input.policy.severity,
								threshold: input.policy.minOccurrenceCount,
							}),
						)
					}
					pendingTriages.push({
						issueId: item.entry.issueId,
						incidentId: item.incidentId,
						reason: item.reason,
						severity: item.entry.priorSeverity,
						row: item.entry.row,
					})
				}
			}
		}

		return { incidentsOpened, pendingTriages, notifications }
	})

/**
 * Resolve open incidents that have not triggered within `autoResolveMinutes`, clear their
 * `ErrorIssueStates.openIncidentId`, and return any queued resolve notifications.
 */
export const resolveStaleIncidents = (
	tx: ErrorTickTransaction,
	input: PersistErrorTickWindowInput,
): Effect.Effect<
	{
		readonly incidentsResolved: number
		readonly notifications: ReadonlyArray<PlannedNotificationRow>
	},
	MapleDbError
> =>
	Effect.gen(function* () {
		const windowEnd = input.windowEndMs
		const notifications: Array<PlannedNotificationRow> = []
		const staleBefore = Num.subtract(input.windowEndMs, Num.multiply(input.autoResolveMinutes, 60_000))
		const staleIncidents = yield* tx.run(
			PG.from(ErrorIncidents)
				.select()
				.where(($) => [
					$.orgId.eq(input.orgId),
					$.status.eq("open"),
					$.lastTriggeredAt.lt(staleBefore),
				]),
		)

		let incidentsResolved = 0
		if (staleIncidents.length > 0) {
			// `status = 'open'` in the predicate keeps the flip idempotent, and
			// RETURNING reports exactly which rows this transaction resolved.
			const flipped = yield* inChunks(staleIncidents, (chunk) =>
				tx.run(
					PG.update(ErrorIncidents)
						.set({ status: "resolved", resolvedAt: windowEnd, updatedAt: windowEnd })
						.where(($) => [
							$.orgId.eq(input.orgId),
							$.id.in_(...Arr.map(chunk, (incident) => incident.id)),
							$.status.eq("open"),
						])
						.returning("id"),
				),
			)
			const flippedIds = new Set(Arr.map(flipped, (row) => row.id))
			incidentsResolved = flippedIds.size

			if (flippedIds.size > 0) {
				const resolvedIncidents = Arr.filter(staleIncidents, (incident) =>
					flippedIds.has(incident.id),
				)
				// Match on `open_incident_id` too: a state pointing at some other
				// incident must not be cleared by this one resolving. An incident and
				// its issue share a chunk, so chunking leaves the pairing intact.
				yield* Effect.forEach(
					chunks(resolvedIncidents),
					(chunk) =>
						tx.run(
							PG.update(ErrorIssueStates)
								.set({ openIncidentId: null, updatedAt: windowEnd })
								.where(($) => [
									$.orgId.eq(input.orgId),
									$.issueId.in_(...Arr.map(chunk, (incident) => incident.issueId)),
									$.openIncidentId.in_(...Arr.map(chunk, (incident) => incident.id)),
								]),
						),
					{ discard: true },
				)

				if (input.policy.enabled && input.policy.notifyOnResolve) {
					const staleIssueIds = [
						...new Set(Arr.map(resolvedIncidents, (incident) => incident.issueId)),
					]
					const staleIssues = yield* inChunks(staleIssueIds, (chunk) =>
						tx.run(
							PG.from(ErrorIssues)
								.select()
								.where(($) => [$.orgId.eq(input.orgId), $.id.in_(...chunk)]),
						),
					)
					const staleIssueById = new Map(Arr.map(staleIssues, (issue) => [issue.id, issue]))
					for (const incident of resolvedIncidents) {
						const issue = staleIssueById.get(incident.issueId)
						if (issue) notifications.push(...planIncidentResolve(input, incident, issue))
					}
				}
			}
		}

		return { incidentsResolved, notifications }
	})
