import { randomUUID } from "node:crypto"
import type { MapleDb } from "@maple/db/client"
import {
	ErrorNotificationDeliveries,
	ErrorNotificationPolicies,
	type ErrorIncidentRow,
	type ErrorIssueRow,
} from "@maple/db/tables"
import type { OrgId } from "@maple/domain/http"
import * as PG from "@maple-dev/effect-orm/postgres"
import { Array as Arr, Duration, Effect, Number as Num, Record as Rec, String as Str } from "effect"
import { notificationPolicyRouting } from "./ErrorPolicyService"
import {
	deliveryKeyForErrorNotification,
	planResolveErrorNotifications,
	type PlannedErrorNotification,
} from "./error-notification-routing"
import {
	inChunks,
	NOTIFICATION_DELIVERY_RETENTION_DAYS,
	type PersistErrorTickWindowInput,
} from "./error-tick-types"

const DELIVERY_RETENTION_MS = Duration.toMillis(Duration.days(NOTIFICATION_DELIVERY_RETENTION_DAYS))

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

type ResolvePlanInput = Pick<
	PersistErrorTickWindowInput,
	"orgId" | "windowEndMs" | "policy" | "destinationIds" | "environmentRoutes" | "notificationScope"
>

interface ClosedIncident {
	readonly incident: ErrorIncidentRow
	readonly issue: Pick<ErrorIssueRow, "serviceName" | "exceptionType">
}

/** The resolve notifications a closed incident owes under the org's policy. */
const planIncidentResolve = (
	input: ResolvePlanInput,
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

/** The page keys an incident may have opened under, one per environment it fired in. */
const openPagesOf = (orgId: OrgId, incident: ErrorIncidentRow) => {
	const pages = Arr.map(
		[
			"",
			...incident.deploymentEnvsJson,
			...Arr.map(incident.triggeringScopesJson, (triggering) => triggering.deploymentEnv),
		],
		(env) => {
			const deploymentEnv = Str.trim(env) === "" ? null : env
			return {
				deploymentEnv,
				openKey: deliveryKeyForErrorNotification(orgId, incident.id, "open", deploymentEnv),
			}
		},
	)
	return Arr.dedupeWith(
		pages,
		(a: (typeof pages)[number], b: (typeof pages)[number]) => a.openKey === b.openKey,
	)
}

/**
 * A resolve to every destination each incident's page was sent to, whatever the policy routes to
 * now. An open still waiting in the outbox is cancelled instead of sent late. An incident with no
 * recorded page follows the current routing when `routesUnrecorded` says so.
 */
export const planResolves = (
	db: MapleDb,
	input: ResolvePlanInput,
	closed: ReadonlyArray<ClosedIncident>,
	routesUnrecorded: (incident: ErrorIncidentRow) => boolean,
) =>
	Effect.gen(function* () {
		const { orgId, policy, windowEndMs } = input
		if (closed.length === 0 || !policy.enabled || !policy.notifyOnResolve) return []
		const paged = Arr.map(closed, (entry) => ({ ...entry, pages: openPagesOf(orgId, entry.incident) }))
		const openKeys = Arr.flatMap(paged, ({ pages }) => Arr.map(pages, (page) => page.openKey))
		// Before the read: a drain that claims one of these first is then seen as sent.
		yield* inChunks(openKeys, (chunk) =>
			db.run(
				PG.update(ErrorNotificationDeliveries)
					.set({
						status: "silenced",
						errorMessage: "The issue was closed before this was sent",
						updatedAt: windowEndMs,
					})
					.where(($) => [$.orgId.eq(orgId), $.deliveryKey.in_(...chunk), $.status.eq("queued")])
					.returning("id"),
			),
		)
		const openRows = yield* inChunks(openKeys, (chunk) =>
			db.run(
				PG.from(ErrorNotificationDeliveries)
					.select("deliveryKey", "destinationId", "attemptCount")
					.where(($) => [$.orgId.eq(orgId), $.deliveryKey.in_(...chunk)]),
			),
		)
		const opens = Arr.groupBy(openRows, (open) => open.deliveryKey)
		return Arr.flatMap(paged, ({ incident, issue, pages }) => {
			const isRecorded = Arr.some(pages, (page) => Rec.has(opens, page.openKey))
			if (!isRecorded && routesUnrecorded(incident)) return planIncidentResolve(input, incident, issue)
			return buildPlannedNotificationRows(
				input,
				Arr.map(pages, ({ deploymentEnv, openKey }) => ({
					deploymentEnv,
					deliveryKey: deliveryKeyForErrorNotification(
						orgId,
						incident.id,
						"resolve",
						deploymentEnv,
					),
					destinationIds: Arr.map(
						Arr.filter(opens[openKey] ?? [], (open) => open.attemptCount > 0),
						(open) => open.destinationId,
					),
					count: incident.occurrenceCount,
				})),
				{
					kind: "resolve",
					issueId: incident.issueId,
					incidentId: incident.id,
					serviceName: issue.serviceName,
					exceptionType: issue.exceptionType,
					severity: policy.severity,
					threshold: policy.minOccurrenceCount,
				},
			)
		})
	})

/** Queues the resolves an issue closed by hand owes (see `planResolves`). */
export const queueResolves = (
	db: MapleDb,
	orgId: OrgId,
	issue: ErrorIssueRow,
	closed: ReadonlyArray<ErrorIncidentRow>,
	timestamp: number,
) =>
	Effect.gen(function* () {
		if (closed.length === 0) return
		const [policy] = yield* db.run(
			PG.from(ErrorNotificationPolicies)
				.select()
				.where(($) => [$.orgId.eq(orgId)]),
		)
		if (policy === undefined) return
		const { destinationIds, environmentRoutes, scope } = notificationPolicyRouting(policy)
		const deliveries = yield* planResolves(
			db,
			{
				orgId,
				windowEndMs: timestamp,
				policy,
				destinationIds,
				environmentRoutes,
				notificationScope: scope,
			},
			Arr.map(closed, (incident) => ({ incident, issue })),
			// Its deliveries may be pruned by now, so the current routing is the best guess left.
			(incident) => incident.firstTriggeredAt < Num.subtract(timestamp, DELIVERY_RETENTION_MS),
		)
		if (deliveries.length === 0) return
		yield* db.run(
			PG.insertInto(ErrorNotificationDeliveries)
				.values(deliveries)
				.onConflictDoNothing({ target: ["deliveryKey", "destinationId"] }),
		)
	})
