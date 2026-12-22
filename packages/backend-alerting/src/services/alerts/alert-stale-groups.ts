import { AlertPersistenceError, type OrgId } from "@maple/domain/http"
import * as PG from "@maple-dev/effect-orm/postgres"
import type { MapleDb } from "@maple/db/client"
import { AlertIncidents, AlertRuleStates, type AlertIncidentRow } from "@maple/db/tables"
import { Array as Arr, Effect, Number as Num } from "effect"
import { RULE_CHANGED_RESOLVE_DETAIL } from "@maple/backend-notifications/delivery/resolution-notes"
import { closeSignalEpisodes } from "./alert-flow-routing"
import {
	clearedAcknowledgement,
	ruleForResolve,
	toldNobody,
	makeSyntheticResolveEvaluation,
	type PreparedIncidentDelivery,
	type EvaluatedRule,
} from "./alert-service-shared"
import type { NormalizedRule } from "./AlertRuleModel"
import type { AlertIncidentNotifications, NotificationPreread } from "./alert-incident-notifications"
import { selectActiveSilences } from "./alert-silence-store"

type Item = {
	readonly heldForMs: number
	readonly payload?: PreparedIncidentDelivery["payload"] | null
	readonly incident: AlertIncidentRow
	readonly resolvedIncident: AlertIncidentRow
	readonly evaluation: EvaluatedRule
	readonly resolveRule: NormalizedRule
}

/** Refresh routing under the incident lock for every resolution path. */
export const makeResolveRouting = (
	notifications: AlertIncidentNotifications,
	orgId: OrgId,
	timestamp: number,
) => {
	const {
		readResolvePreread,
		pagedDestinationsByIncidentQuery,
		matchSilence,
		toDestinationSet,
		buildIncidentDeliveries,
		prepareIncidentNotification,
	} = notifications
	const readRouting = (db: MapleDb, batch: Arr.NonEmptyReadonlyArray<Item>) =>
		Effect.gen(function* () {
			const preread = yield* readResolvePreread(
				db,
				orgId,
				Arr.map(batch, (item) => item.incident.id),
				Arr.flatMap(batch, (item) => item.resolveRule.destinationIds),
			)
			const flapIds = Arr.map(
				Arr.filter(batch, (item) => toldNobody(item.incident)),
				(item) => item.incident.id,
			)
			const pagedRows = Arr.isReadonlyArrayNonEmpty(flapIds)
				? yield* db.run(pagedDestinationsByIncidentQuery(orgId, flapIds))
				: []
			const silences = yield* selectActiveSilences(db, orgId, timestamp)
			return {
				preread,
				pagedByIncident: Arr.groupBy(pagedRows, (row) => row.incidentId ?? ""),
				silences,
			}
		})
	type Routing = Effect.Success<ReturnType<typeof readRouting>>
	// A flap-suppressed incident owes its all-clear only where a page reached.
	const route = (item: Item, routing: Routing, payload: PreparedIncidentDelivery["payload"]) => {
		const silence = matchSilence(
			routing.silences,
			item.resolveRule,
			item.incident.groupKey,
			item.incident.labelsJson,
		)
		// A resolve of an incident whose page a silence still owes tells nobody new.
		const silenceId = silence?.id ?? (item.incident.silencedAt !== null ? item.incident.silenceId : null)
		const flapPaged = toldNobody(item.incident)
			? toDestinationSet(routing.pagedByIncident[item.incident.id] ?? [])
			: undefined
		const deliveries = buildIncidentDeliveries(
			orgId,
			item.resolveRule,
			item.incident.id,
			"resolve",
			timestamp,
			silenceId,
			payload,
			routing.preread.priorDeliveries[item.incident.id] ?? [],
			routing.preread.destinations,
		)
		const owed =
			flapPaged === undefined
				? deliveries
				: Arr.filter(deliveries, (delivery) => flapPaged.has(delivery.destinationId))
		return { silenceId, flapPaged, owed }
	}
	const noPreread: NotificationPreread = { priorDeliveries: {}, destinations: new Map() }
	const allClearPayload = (item: Item, withChart: boolean) =>
		prepareIncidentNotification(
			orgId,
			item.resolveRule,
			item.resolvedIncident,
			item.evaluation,
			"resolve",
			timestamp,
			null,
			true,
			noPreread,
			withChart,
		).pipe(Effect.map((notification) => notification.payload))

	// Render the optional chart before taking locks. The transaction below reads
	// routing again, including destinations paged while preparation was running.
	const prepare = (item: Item, routing: Routing) =>
		Effect.map(
			route(item, routing, {}).owed.length > 0 ? allClearPayload(item, true) : Effect.succeed(null),
			(payload) => ({ ...item, payload }),
		)

	const queue = Effect.fnUntraced(function* (db: MapleDb, items: Arr.NonEmptyReadonlyArray<Item>) {
		const routing = yield* readRouting(db, items)
		const outcomes = yield* Effect.forEach(items, (item) =>
			Effect.gen(function* () {
				const probe = route(item, routing, item.payload ?? {})
				if (item.payload != null || probe.owed.length === 0) return { ...item, ...probe }
				// A page can land during preparation. Build its all-clear without a
				// warehouse read while holding the incident lock.
				const payload = yield* allClearPayload(item, false).pipe(
					Effect.mapError(
						(cause) =>
							new AlertPersistenceError({
								message: "Unable to prepare an all-clear",
								cause: cause.message,
							}),
					),
				)
				if (payload === null)
					return yield* new AlertPersistenceError({ message: "Missing all-clear payload" })
				return { ...item, ...route(item, routing, payload) }
			}),
		)
		yield* notifications.insertIncidentDeliveries(
			db,
			Arr.flatMap(outcomes, (o) => o.owed),
		)
		return outcomes
	})
	return { readRouting, prepare, queue }
}

const resolveAndQueue = Effect.fnUntraced(function* (
	db: MapleDb,
	orgId: OrgId,
	normalized: NormalizedRule,
	incidents: ReadonlyArray<AlertIncidentRow>,
	timestamp: number,
	notifications: AlertIncidentNotifications | undefined,
) {
	if (!Arr.isReadonlyArrayNonEmpty(incidents)) return []
	if (!notifications)
		return yield* new AlertPersistenceError({
			message: "Retiring alert incidents requires delivery routing",
		})
	// A backwards clock must not produce a negative duration. Keep the actual
	// clock for silence matching and scheduling so the all-clear is due now.
	yield* db.run(
		PG.update(AlertIncidents)
			.set(($) => ({
				status: "resolved",
				resolvedAt: PG.greatest(
					$.firstTriggeredAt,
					PG.typedValue(AlertIncidents.columns.firstTriggeredAt, timestamp),
				),
				holdReason: null,
				heldSince: null,
				silencedAt: null,
				...clearedAcknowledgement,
				updatedAt: timestamp,
			}))
			.where(($) => [
				$.orgId.eq(orgId),
				$.ruleId.eq(normalized.id),
				$.id.in_(...Arr.map(incidents, (incident) => incident.id)),
			]),
	)
	const evaluation = {
		...makeSyntheticResolveEvaluation(normalized, "Auto-resolved: rule configuration changed"),
		resolutionNote: RULE_CHANGED_RESOLVE_DETAIL,
	}
	const items = Arr.map(incidents, (incident) => ({
		incident,
		evaluation,
		resolveRule: ruleForResolve(normalized, incident),
		resolvedIncident: {
			...incident,
			status: "resolved",
			resolvedAt: Num.max(timestamp, incident.firstTriggeredAt),
			holdReason: null,
			heldSince: null,
			...clearedAcknowledgement,
			updatedAt: timestamp,
		} satisfies AlertIncidentRow,
		heldForMs: incident.heldSince === null ? 0 : Num.max(0, Num.subtract(timestamp, incident.heldSince)),
	}))
	return yield* makeResolveRouting(notifications, orgId, timestamp).queue(db, items)
})

/**
 * Called with the rule locked, in the transaction changing its configuration.
 * A tick on the new configuration cannot commit until these writes finish.
 * Queue all-clears before commit. Keep hold details for phone pushes after commit.
 */
export const retireAlertGroups = Effect.fnUntraced(function* (
	db: MapleDb,
	orgId: OrgId,
	normalized: NormalizedRule,
	keys: "all" | ReadonlyArray<string>,
	now: Effect.Effect<number>,
	notifications: AlertIncidentNotifications | undefined,
) {
	const ruleId = normalized.id
	const lockedAt = yield* now
	if (keys !== "all" && keys.length === 0) return { retired: [], timestamp: lockedAt }
	yield* closeSignalEpisodes(db, orgId, ruleId, keys, lockedAt)
	const incidents = yield* db.run(
		PG.from(AlertIncidents)
			.select()
			.where(($) => [
				$.orgId.eq(orgId),
				$.ruleId.eq(ruleId),
				$.status.eq("open"),
				$.flowId.isNull(),
				keys === "all" ? undefined : $.groupKey.in_(...keys),
			])
			.forUpdate(),
	)
	const timestamp = yield* now
	const retired = yield* resolveAndQueue(db, orgId, normalized, incidents, timestamp, notifications)
	yield* db.run(
		PG.deleteFrom(AlertRuleStates).where(($) => [
			$.orgId.eq(orgId),
			$.ruleId.eq(ruleId),
			keys === "all" ? undefined : $.groupKey.in_(...keys),
		]),
	)
	return { retired, timestamp }
})

export type RetiredIncidents = Effect.Success<ReturnType<typeof retireAlertGroups>>["retired"]
