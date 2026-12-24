import type { MapleDb } from "@maple/db/client"
import {
	ErrorNotificationDeliveries,
	ErrorNotificationPolicies,
	type ErrorIncidentRow,
	type ErrorIssueRow,
} from "@maple/db/tables"
import type { OrgId } from "@maple/domain/http"
import * as PG from "@maple-dev/effect-orm/postgres"
import { Array as Arr, Duration, Effect, Number as Num, String as Str } from "effect"
import { notificationPolicyRouting } from "./ErrorPolicyService"
import { deliveryKeyForErrorNotification } from "./error-notification-routing"
import { buildPlannedNotificationRows, planIncidentResolve } from "./error-tick-incidents"
import { inChunks, NOTIFICATION_DELIVERY_RETENTION_DAYS } from "./error-tick-types"

const DELIVERY_RETENTION_MS = Duration.toMillis(Duration.days(NOTIFICATION_DELIVERY_RETENTION_DAYS))

/**
 * Queue a resolve to every destination the incident's page was sent to, whatever the policy
 * routes to now. An open still waiting in the outbox is cancelled instead of sent late.
 */
export const queueResolves = (
	db: MapleDb,
	orgId: OrgId,
	row: ErrorIssueRow,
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
		if (policy === undefined || !policy.enabled || !policy.notifyOnResolve) return
		const pages = Arr.flatMap(closed, (incident) =>
			Arr.map(
				Arr.dedupe([
					"",
					...incident.deploymentEnvsJson,
					...Arr.map(incident.triggeringScopesJson, (triggering) => triggering.deploymentEnv),
				]),
				(env) => {
					const deploymentEnv = Str.trim(env) === "" ? null : env
					return {
						incident,
						deploymentEnv,
						openKey: deliveryKeyForErrorNotification(orgId, incident.id, "open", deploymentEnv),
					}
				},
			),
		)
		const openKeys = Arr.dedupe(Arr.map(pages, (page) => page.openKey))
		// Before the read: a drain that claims one of these first is then seen as sent.
		yield* inChunks(openKeys, (chunk) =>
			db.run(
				PG.update(ErrorNotificationDeliveries)
					.set({
						status: "silenced",
						errorMessage: "The issue was closed before this was sent",
						updatedAt: timestamp,
					})
					.where(($) => [$.orgId.eq(orgId), $.deliveryKey.in_(...chunk), $.status.eq("queued")])
					.returning("id"),
			),
		)
		const opens = yield* inChunks(openKeys, (chunk) =>
			db.run(
				PG.from(ErrorNotificationDeliveries)
					.select("deliveryKey", "destinationId", "attemptCount")
					.where(($) => [$.orgId.eq(orgId), $.deliveryKey.in_(...chunk)]),
			),
		)
		const { destinationIds, environmentRoutes, scope } = notificationPolicyRouting(policy)
		const input = {
			orgId,
			windowEndMs: timestamp,
			policy,
			destinationIds,
			environmentRoutes,
			notificationScope: scope,
		}
		const deliveries = Arr.flatMap(closed, (incident) => {
			const own = Arr.dedupeWith(
				Arr.filter(pages, (page) => page.incident.id === incident.id),
				(a: (typeof pages)[number], b: (typeof pages)[number]) => a.openKey === b.openKey,
			)
			const recorded = Arr.some(opens, (open) =>
				Arr.some(own, (page) => page.openKey === open.deliveryKey),
			)
			// Its deliveries may be pruned by now, so the current routing is the best guess left.
			if (!recorded && incident.firstTriggeredAt < Num.subtract(timestamp, DELIVERY_RETENTION_MS))
				return planIncidentResolve(input, incident, row)
			return buildPlannedNotificationRows(
				input,
				Arr.map(own, (page) => ({
					deploymentEnv: page.deploymentEnv,
					deliveryKey: deliveryKeyForErrorNotification(
						orgId,
						incident.id,
						"resolve",
						page.deploymentEnv,
					),
					destinationIds: Arr.map(
						Arr.filter(
							opens,
							(open) => open.deliveryKey === page.openKey && open.attemptCount > 0,
						),
						(open) => open.destinationId,
					),
					count: incident.occurrenceCount,
				})),
				{
					kind: "resolve",
					issueId: incident.issueId,
					incidentId: incident.id,
					serviceName: row.serviceName,
					exceptionType: row.exceptionType,
					severity: policy.severity,
					threshold: policy.minOccurrenceCount,
				},
			)
		})
		if (deliveries.length === 0) return
		yield* db.run(
			PG.insertInto(ErrorNotificationDeliveries)
				.values(deliveries)
				.onConflictDoNothing({ target: ["deliveryKey", "destinationId"] }),
		)
	})
