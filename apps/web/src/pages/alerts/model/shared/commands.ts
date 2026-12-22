import type { AlertDestinationId, AlertIncidentId, AlertRuleId } from "@maple/domain/http"
import type {
	V2AlertDelivery,
	V2AlertDestinationUpdateParams,
	V2AlertIncident,
	V2ChatConnector,
} from "@maple/domain/http/v2"
import type { AlertIncidentRow } from "@maple/web-data/collections/alerts"
import { v2DeliveryToDocument } from "@maple/web-data/alerts/form-utils"
import { Number as Num, Effect, Array as Arr, Ref, Option } from "effect"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { MapleApiV2Client } from "../../../../platform/api-clients"

export const DELIVERY_PAGE_SIZE = 100

/** Pages one incident's deliveries are read over: 2,000 notifications, far past a long incident. */
export const MAX_INCIDENT_DELIVERY_PAGES = 20

/**
 * `alertDeliveries.list`, newest first, as documents: the org's newest 100, or every delivery of
 * one incident (following `next_cursor`), so its timeline does not lose the first page it sent.
 */
export const listDeliveriesRaw = (incidentId?: AlertIncidentId) =>
	Effect.gen(function* () {
		const client = yield* MapleApiV2Client
		const maxPages = incidentId === undefined ? 1 : MAX_INCIDENT_DELIVERY_PAGES
		const progress = yield* Ref.make<{
			readonly rows: ReadonlyArray<V2AlertDelivery>
			readonly cursor: string | null
			readonly pages: number
		}>({ rows: [], cursor: null, pages: 0 })
		const readPage = Effect.gen(function* () {
			const { rows, cursor, pages } = yield* Ref.get(progress)
			const response = yield* client.alertDeliveries.list({
				query: {
					limit: DELIVERY_PAGE_SIZE,
					...Option.match(Option.fromUndefinedOr(incidentId), {
						onNone: () => undefined,
						onSome: (incidentId) => ({ incident_id: incidentId }),
					}),
					...(cursor === null ? undefined : { cursor }),
				},
			})
			const next = response.has_more ? response.next_cursor : null
			yield* Ref.set(progress, {
				rows: [...rows, ...response.data],
				cursor: next,
				pages: Num.increment(pages),
			})
			return next !== null && Num.increment(pages) < maxPages
		})
		yield* readPage.pipe(Effect.repeat({ while: (hasMore) => hasMore }))
		// The list moves while it is read: a delivery added between two pages comes back twice.
		const unique = Arr.dedupeWith((yield* Ref.get(progress)).rows, (a, b) => a.id === b.id)
		return Arr.map(unique, v2DeliveryToDocument)
	})

export const listDeliveries = (incidentId?: AlertIncidentId) =>
	listDeliveriesRaw(incidentId).pipe(Effect.mapError(toLoadFailure))

export const setRuleEnabled = (ruleId: AlertRuleId, isEnabled: boolean) =>
	Effect.gen(function* () {
		const client = yield* MapleApiV2Client
		yield* client.alertRules.update({ params: { id: ruleId }, payload: { enabled: isEnabled } })
	}).pipe(Effect.mapError(toLoadFailure))

export const updateDestination = (
	destinationId: AlertDestinationId,
	payload: V2AlertDestinationUpdateParams,
) =>
	Effect.gen(function* () {
		const client = yield* MapleApiV2Client
		const params = { id: destinationId }
		// The client takes one request type per union member, so each narrowed payload is sent on its own.
		switch (payload.type) {
			case "pagerduty":
				return yield* client.alertDestinations.update({ params, payload })
			case "webhook":
				return yield* client.alertDestinations.update({ params, payload })
			case "discord":
				return yield* client.alertDestinations.update({ params, payload })
			case "telegram":
				return yield* client.alertDestinations.update({ params, payload })
			case "google-chat":
				return yield* client.alertDestinations.update({ params, payload })
			case "microsoft-teams":
				return yield* client.alertDestinations.update({ params, payload })
			case "incident-io":
				return yield* client.alertDestinations.update({ params, payload })
			case "email":
				return yield* client.alertDestinations.update({ params, payload })
			case "chat":
				return yield* client.alertDestinations.update({ params, payload })
			case "linear":
				return yield* client.alertDestinations.update({ params, payload })
		}
	}).pipe(Effect.asVoid, Effect.mapError(toLoadFailure))

export const testDestination = (destinationId: AlertDestinationId) =>
	Effect.gen(function* () {
		const client = yield* MapleApiV2Client
		const result = yield* client.alertDestinations.test({ params: { id: destinationId } })
		return { message: result.message, success: result.success }
	}).pipe(Effect.mapError(toLoadFailure))

export const deleteDestination = (destinationId: AlertDestinationId) =>
	Effect.gen(function* () {
		const client = yield* MapleApiV2Client
		yield* client.alertDestinations.delete({ params: { id: destinationId } })
	}).pipe(Effect.mapError(toLoadFailure))

/** Acknowledge or unacknowledge an open incident; the updated incident comes back. */
export const setIncidentAcknowledged = (incidentId: AlertIncidentId, acknowledged: boolean) =>
	Effect.gen(function* () {
		const client = yield* MapleApiV2Client
		const params = { params: { id: incidentId } }
		return yield* acknowledged
			? client.alertIncidents.acknowledge(params)
			: client.alertIncidents.unacknowledge(params)
	}).pipe(Effect.mapError(toLoadFailure))

/** Resolve an open incident by hand; the resolved incident comes back. */
export const resolveIncident = (incidentId: AlertIncidentId) =>
	Effect.gen(function* () {
		const client = yield* MapleApiV2Client
		return yield* client.alertIncidents.resolve({ params: { id: incidentId } })
	}).pipe(Effect.mapError(toLoadFailure))

/** The incident's acknowledgement history, oldest first. */
export const listIncidentActivity = (incidentId: AlertIncidentId) =>
	Effect.gen(function* () {
		const client = yield* MapleApiV2Client
		const response = yield* client.alertIncidents.listEvents({ params: { id: incidentId } })
		return response.data
	}).pipe(Effect.mapError(toLoadFailure))

/**
 * The synced row with the acknowledgement a request just returned, so the page shows it before
 * the sync catches up with the same values.
 */
export const withAcknowledgement = <R extends AlertIncidentRow>(
	rows: ReadonlyArray<R>,
	incident: V2AlertIncident,
) =>
	Arr.map(rows, (row) =>
		row.id === incident.id
			? {
					...row,
					acknowledged_at: incident.acknowledged_at,
					acknowledged_by_user_id: incident.acknowledged_by?.user_id ?? null,
					acknowledged_by_name: incident.acknowledged_by?.name ?? null,
					acknowledged_via: incident.acknowledged_via,
				}
			: row,
	)

/** The org's chat connectors, Slack first; none when the read fails. */
export const listChatConnectors = Effect.gen(function* () {
	const client = yield* MapleApiV2Client
	const response = yield* client.chatIntegration.connectors()
	return [...response.data].sort((a, b) => Num.subtract(Number(b.id === "slack"), Number(a.id === "slack")))
}).pipe(Effect.orElseSucceed((): ReadonlyArray<V2ChatConnector> => []))

/** The synced row as a request just resolved it, so the page shows it before the sync catches up. */
export const withResolution = <R extends AlertIncidentRow>(
	rows: ReadonlyArray<R>,
	incident: V2AlertIncident,
) =>
	Arr.map(rows, (row) =>
		row.id === incident.id
			? {
					...row,
					status: incident.status,
					resolved_at: incident.resolved_at,
					acknowledged_at: incident.acknowledged_at,
					acknowledged_by_user_id: incident.acknowledged_by?.user_id ?? null,
					acknowledged_by_name: incident.acknowledged_by?.name ?? null,
					acknowledged_via: incident.acknowledged_via,
				}
			: row,
	)
