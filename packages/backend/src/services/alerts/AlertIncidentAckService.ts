/**
 * Acknowledging an open alert incident ("someone is on it"). The incident row carries the
 * current acknowledgement, which the scheduler reads to hold reminders; `alert_incident_events`
 * carries the history, which the timeline shows and on-call escalation reads.
 */
import {
	AlertIncidentAckSource,
	AlertIncidentEventDocument,
	AlertIncidentEventId,
	AlertIncidentEventType,
	AlertIncidentNotFoundError,
	AlertIncidentResolvedError,
	type AlertIncidentDocument,
	type AlertIncidentId,
	AlertPersistenceError,
	type OrgId,
	type UserId,
} from "@maple/domain/http"
import * as PG from "@maple-dev/effect-orm/postgres"
import {
	AlertDeliveryEvents,
	AlertDestinations,
	AlertIncidentEvents,
	AlertIncidents,
	type AlertIncidentRow,
} from "@maple/db/tables"
import type { MapleDb } from "@maple/db/client"
import { Number as Num, DateTime, Context, Effect, Exit, Layer, Option, Schema, Array as Arr } from "effect"
import { Database } from "@maple/backend/platform/DatabaseLive"
import { AlertingClusterWake } from "@maple/backend/platform/cluster-wake"
import { makeDbExecute } from "@maple/backend/platform/db-execute"
import { makePersistenceError } from "./alert-persistence"
import { acknowledgeDeliveryEventRow } from "./alert-delivery-rows"
import { AlertRuntime } from "./AlertRuntime"
import { rowToIncidentDocument } from "./AlertReadModelsService"
import { IncidentAcknowledgedDeferred } from "./alert-flow-workflow"
import { completeFlowDeferred } from "./pg-workflow-engine"

/** Who acknowledged, and from where. A click from an unlinked chat account has a name and no user. */
export interface AlertIncidentActor {
	readonly userId: UserId | null
	readonly name: string | null
	readonly source: AlertIncidentAckSource
}

export interface AlertIncidentAckResult {
	readonly incident: AlertIncidentDocument
	/** False when the incident was already in the requested state: nothing was written. */
	readonly changed: boolean
}

type AckError = AlertIncidentNotFoundError | AlertIncidentResolvedError | AlertPersistenceError

export interface AlertIncidentAckServiceApi {
	readonly acknowledge: (
		orgId: OrgId,
		incidentId: AlertIncidentId,
		actor: AlertIncidentActor,
	) => Effect.Effect<AlertIncidentAckResult, AckError>
	readonly unacknowledge: (
		orgId: OrgId,
		incidentId: AlertIncidentId,
		actor: AlertIncidentActor,
	) => Effect.Effect<AlertIncidentAckResult, AckError>
	/** The incident's activity, oldest first. */
	readonly listEvents: (
		orgId: OrgId,
		incidentId: AlertIncidentId,
	) => Effect.Effect<
		ReadonlyArray<AlertIncidentEventDocument>,
		AlertIncidentNotFoundError | AlertPersistenceError
	>
}

const decodeEventId = Schema.decodeUnknownSync(AlertIncidentEventId)
const decodeEventType = Schema.decodeUnknownOption(AlertIncidentEventType)
const decodeSource = Schema.decodeUnknownOption(AlertIncidentAckSource)
const decodeIso = Schema.decodeUnknownSync(AlertIncidentEventDocument.fields.createdAt)

export class AlertIncidentAckService extends Context.Service<
	AlertIncidentAckService,
	AlertIncidentAckServiceApi
>()("@maple/backend/services/alerts/AlertIncidentAckService", {
	make: Effect.gen(function* () {
		const database = yield* Database
		const dbExecute = makeDbExecute(database, "AlertIncidentAckService", makePersistenceError)

		const findIncident = (orgId: OrgId, incidentId: AlertIncidentId) =>
			dbExecute((db) =>
				db.run(
					PG.from(AlertIncidents)
						.select()
						.where(($) => [$.orgId.eq(orgId), $.id.eq(incidentId)])
						.limit(1),
				),
			).pipe(
				Effect.flatMap((rows) =>
					Effect.fromOption(Arr.head(rows)).pipe(
						Effect.mapError(
							() =>
								new AlertIncidentNotFoundError({
									message: `No such alert incident: '${incidentId}'`,
									incidentId,
								}),
						),
					),
				),
			)

		/**
		 * Queue a PagerDuty `acknowledge` for each enabled PagerDuty destination this incident already
		 * paged, so it never reaches a pager that was not notified or lands before the page itself.
		 * Written in the ack's transaction; the alerting dispatcher sends it.
		 */
		const queuePagerDutyAcknowledge = (
			db: MapleDb,
			incident: AlertIncidentRow,
			now: number,
			makeUuid: () => string,
		) =>
			Effect.gen(function* () {
				const paged = yield* db.run(
					PG.from(AlertDeliveryEvents)
						.select("destinationId")
						.where(($) => [
							$.orgId.eq(incident.orgId),
							$.incidentId.eq(incident.id),
							$.status.eq("success"),
							$.eventType.in_("trigger", "renotify"),
						]),
				)
				const candidateIds = Arr.dedupe(Arr.map(paged, (row) => row.destinationId))
				if (candidateIds.length === 0) return 0
				const destinations = yield* db.run(
					PG.from(AlertDestinations)
						.select("id")
						.where(($) => [
							$.orgId.eq(incident.orgId),
							$.id.in_(...candidateIds),
							$.type.eq("pagerduty"),
							$.enabled.eq(true),
						]),
				)
				yield* Effect.forEach(
					destinations,
					(destination) =>
						db.run(
							PG.insertInto(AlertDeliveryEvents)
								.values(
									acknowledgeDeliveryEventRow(incident, destination.id, now, makeUuid()),
								)
								.onConflictDoNothing(),
						),
					{ discard: true },
				)
				return destinations.length
			})

		/**
		 * Serialize decisions on the incident. Even a no-op returns the snapshot on which
		 * it was decided, before another caller can reverse the acknowledgement.
		 */
		const setAcknowledged = (acknowledged: boolean) =>
			Effect.fn(
				acknowledged
					? "AlertIncidentAckService.acknowledge"
					: "AlertIncidentAckService.unacknowledge",
			)(function* (orgId: OrgId, incidentId: AlertIncidentId, actor: AlertIncidentActor) {
				yield* Effect.annotateCurrentSpan({
					orgId,
					"maple.alert.incident_id": incidentId,
					"maple.alert.ack_source": actor.source,
				})
				const runtime = yield* AlertRuntime
				const { row, changed } = yield* dbExecute((db) =>
					db.transaction(
						Effect.gen(function* () {
							const [current] = yield* db.run(
								PG.from(AlertIncidents)
									.select()
									.where(($) => [$.orgId.eq(orgId), $.id.eq(incidentId)])
									.forUpdate(),
							)
							if (current === undefined) {
								return yield* new AlertIncidentNotFoundError({
									message: `No such alert incident: '${incidentId}'`,
									incidentId,
								})
							}
							if (current.status !== "open") {
								return yield* new AlertIncidentResolvedError({
									message: `This alert incident is resolved; only an open incident can be ${acknowledged ? "acknowledged" : "unacknowledged"}.`,
									incidentId,
								})
							}
							if ((current.acknowledgedAt !== null) === acknowledged) {
								return { row: current, changed: false }
							}

							// listEvents orders by milliseconds then UUID. Give successive changes
							// distinct times even on a clock tie or a backwards step.
							const [last] = yield* db.run(
								PG.from(AlertIncidentEvents)
									.select("createdAt")
									.where(($) => [$.orgId.eq(orgId), $.incidentId.eq(incidentId)])
									.orderBy(["createdAt", "desc"])
									.limit(1),
							)
							const clock = yield* runtime.now
							const now =
								last === undefined
									? clock
									: Num.ReducerMax.combine(clock, Num.increment(last.createdAt))
							const [updated] = yield* db.run(
								PG.update(AlertIncidents)
									.set(
										acknowledged
											? {
													acknowledgedAt: now,
													firstAcknowledgedAt: current.firstAcknowledgedAt ?? now,
													acknowledgedByUserId: actor.userId,
													acknowledgedByName: actor.name,
													acknowledgedVia: actor.source,
													updatedAt: now,
												}
											: {
													acknowledgedAt: null,
													acknowledgedByUserId: null,
													acknowledgedByName: null,
													acknowledgedVia: null,
													updatedAt: now,
												},
									)
									.where(($) => [$.orgId.eq(orgId), $.id.eq(incidentId)])
									.returning(),
							)
							if (updated === undefined) {
								return yield* new AlertPersistenceError({
									message: "Locked alert incident could not be updated",
								})
							}
							if (acknowledged) {
								const queued = yield* queuePagerDutyAcknowledge(db, updated, now, () =>
									runtime.makeUuid(),
								)
								yield* Effect.annotateCurrentSpan("maple.alert.pagerduty_acks_queued", queued)
							}
							yield* db.run(
								PG.insertInto(AlertIncidentEvents).values({
									id: decodeEventId(runtime.makeUuid()),
									orgId,
									incidentId,
									type: acknowledged ? "acknowledged" : "unacknowledged",
									actorUserId: actor.userId,
									actorName: actor.name,
									source: actor.source,
									createdAt: now,
								}),
							)
							if (acknowledged && updated.flowRunId !== null) {
								yield* completeFlowDeferred(db, {
									orgId,
									runId: updated.flowRunId,
									deferred: IncidentAcknowledgedDeferred,
									exit: Exit.succeed({ acknowledgedAtMs: now }),
									nowMs: now,
								})
							}
							return { row: updated, changed: true }
						}),
					),
				)
				if (changed && acknowledged && row.flowRunId !== null) {
					const alertingCluster = yield* Effect.serviceOption(AlertingClusterWake)
					if (Option.isSome(alertingCluster)) {
						yield* alertingCluster.value
							.trigger({
								_tag: "AlertFlowRun",
								orgId,
								runId: row.flowRunId,
								immediate: true,
							})
							.pipe(
								Effect.ignore({
									log: "Warn",
									message:
										"Failed to wake AlertFlowRunEntity after incident acknowledgement",
								}),
							)
					}
				}
				yield* Effect.annotateCurrentSpan("maple.alert.ack_changed", changed)
				return { incident: rowToIncidentDocument(row), changed }
			})

		const listEvents = Effect.fn("AlertIncidentAckService.listEvents")(function* (
			orgId: OrgId,
			incidentId: AlertIncidentId,
		) {
			yield* Effect.annotateCurrentSpan({ orgId, "maple.alert.incident_id": incidentId })
			yield* findIncident(orgId, incidentId)
			const rows = yield* dbExecute((db) =>
				db.run(
					PG.from(AlertIncidentEvents)
						.select()
						.where(($) => [$.orgId.eq(orgId), $.incidentId.eq(incidentId)])
						// The newest 500, put back in order below.
						.orderBy(["createdAt", "desc"], ["id", "desc"])
						.limit(500),
				),
			)
			// A type this build does not know (a newer writer) is skipped rather than failing the page.
			return Arr.getSomes(
				Arr.map(Arr.reverse(rows), (row) =>
					Option.map(
						decodeEventType(row.type),
						(type) =>
							new AlertIncidentEventDocument({
								id: row.id,
								incidentId: row.incidentId,
								type,
								actorUserId: row.actorUserId,
								actorName: row.actorName,
								source:
									row.source === null ? null : Option.getOrNull(decodeSource(row.source)),
								...(row.detail === null ? undefined : { detail: row.detail }),
								createdAt: decodeIso(DateTime.formatIso(DateTime.makeUnsafe(row.createdAt))),
							}),
					),
				),
			)
		})

		return {
			acknowledge: setAcknowledged(true),
			unacknowledge: setAcknowledged(false),
			listEvents,
		} satisfies AlertIncidentAckServiceApi
	}),
}) {
	static readonly layer = Layer.effect(this, this.make)
}
