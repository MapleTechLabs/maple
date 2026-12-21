import { HttpServerRequest } from "effect/http"
import { HttpApiBuilder } from "effect/http-api"
import type {
	AlertIncidentAckSource,
	AlertIncidentDocument,
	AlertIncidentEscalationDocument,
	AlertIncidentEventDocument,
	OrgId,
} from "@maple/domain/http"
import { CurrentTenant, isAlertNotificationEventType } from "@maple/domain/http"
import type { V2AlertIncident, V2AlertIncidentEscalation, V2AlertIncidentEvent } from "@maple/domain/http/v2"
import { MapleApiV2, paginateOffsetQuery, timestampOrNull } from "@maple/domain/http/v2"
import { Number as Num, Duration, Effect, Option, Array as Arr } from "effect"
import { AlertReadModelsService } from "@maple/backend-alerting/AlertReadModelsService"
import { AlertIncidentResolver } from "@maple/backend-alerting/AlertIncidentResolver"
import {
	AlertIncidentAckService,
	type AlertIncidentActor,
} from "@maple/backend-alerting/AlertIncidentAckService"
import {
	AlertIncidentPagesService,
	mergePagesIntoEvents,
	type AlertIncidentNextStepPeople,
} from "@maple/backend-alerting/AlertIncidentPagesService"
import { OrgMembersService } from "@maple/backend-core/org/OrgMembersService"
import { recordHttpAudit } from "@maple/backend-core/audit/AuditLogService"
import { CurrentAuditActor, MOBILE_CLIENT_HEADER } from "@maple/backend-core/auth/audit-actor"
import { loadIncidentEscalations } from "./incident-escalations"
import { toSnakeKeys } from "./wire-keys"

/**
 * An ack pauses the run on the scheduler's next tick; until then the wire already reads it paused,
 * so a caller never sees a page coming that will not.
 */
const toV2Escalation = (
	doc: AlertIncidentEscalationDocument,
	isAcknowledged: boolean,
	nextStepPeople: AlertIncidentNextStepPeople["people"],
	client: WireClient,
): V2AlertIncidentEscalation => {
	const isPausing = isAcknowledged && doc.status === "active"
	return {
		chain_id: doc.chainId,
		chain_name: doc.chainName,
		status: isPausing ? "acknowledged" : doc.status,
		// The scheduler leaves an exhausted run past its last step; the wire never reads past the end.
		step: Num.ReducerMin.combine(Num.increment(doc.stepIndex), doc.stepCount),
		step_count: doc.stepCount,
		pass: Num.ReducerMin.combine(Num.increment(doc.passIndex), Num.increment(doc.repeatCount)),
		pass_count: Num.increment(doc.repeatCount),
		steps_sent: doc.stepsSent,
		next_step_at: isPausing ? null : doc.nextStepAt,
		...(client.isOlderIosBuild
			? undefined
			: {
					next_step_people:
						isPausing || doc.nextStepAt === null
							? []
							: Arr.map(nextStepPeople, (person) => ({
									user_id: person.userId,
									name: person.name,
								})),
				}),
	}
}

/**
 * iOS builds from before the app could acknowledge decode these objects strictly: a key or an enum
 * value they do not know fails their whole incident list. They are the callers on Apple's
 * networking stack that do not name themselves, and they are served the shape they shipped with:
 * `mobile` reads as `api`, and the escalation block carries no `next_step_people`.
 */
interface WireClient {
	readonly isOlderIosBuild: boolean
	readonly ackSource: (source: AlertIncidentAckSource | null) => AlertIncidentAckSource | null
}

const wireClient = Effect.map(HttpServerRequest.HttpServerRequest, (request): WireClient => {
	const isOlderIosBuild =
		request.headers[MOBILE_CLIENT_HEADER] === undefined &&
		/CFNetwork\//u.test(request.headers["user-agent"] ?? "")
	return {
		isOlderIosBuild,
		ackSource: (source) => (isOlderIosBuild && source === "mobile" ? "api" : source),
	}
})

const toV2Incident = (
	doc: AlertIncidentDocument,
	escalation: AlertIncidentEscalationDocument | undefined,
	nextStepPeople: AlertIncidentNextStepPeople["people"],
	client: WireClient,
): V2AlertIncident => {
	const {
		acknowledgedByUserId,
		acknowledgedByName,
		lastDeliveredEventType,
		acknowledgedVia,
		silencedAt,
		...rest
	} = doc
	return {
		...toSnakeKeys(rest),
		object: "alert_incident",
		// An acknowledgement never becomes the last delivered event; narrow it for the public enum.
		last_delivered_event_type:
			lastDeliveredEventType !== null && isAlertNotificationEventType(lastDeliveredEventType)
				? lastDeliveredEventType
				: null,
		acknowledged_by:
			doc.acknowledgedAt === null ? null : { user_id: acknowledgedByUserId, name: acknowledgedByName },
		acknowledged_via: client.ackSource(acknowledgedVia),
		escalation:
			escalation === undefined
				? null
				: toV2Escalation(escalation, doc.acknowledgedAt !== null, nextStepPeople, client),
		silenced_at: timestampOrNull(silencedAt),
	}
}

const toV2Event = (doc: AlertIncidentEventDocument, client: WireClient): V2AlertIncidentEvent => ({
	id: doc.id,
	object: "alert_incident_event",
	incident_id: doc.incidentId,
	type: doc.type,
	actor:
		doc.actorUserId === null && doc.actorName === null
			? null
			: { user_id: doc.actorUserId, name: doc.actorName },
	source: client.ackSource(doc.source),
	...Option.match(Option.fromUndefinedOr(doc.page), {
		onNone: () => undefined,
		onSome: (page) => ({ page: toSnakeKeys(page) }),
	}),
	...Option.match(Option.fromUndefinedOr(doc.detail), {
		onNone: () => undefined,
		onSome: (detail) => ({ detail }),
	}),
	created_at: doc.createdAt,
})

export const HttpV2AlertIncidentsLive = HttpApiBuilder.group(MapleApiV2, "alertIncidents", (handlers) =>
	Effect.gen(function* () {
		const readModels = yield* AlertReadModelsService
		const acks = yield* AlertIncidentAckService
		const resolver = yield* AlertIncidentResolver
		const pagesService = yield* AlertIncidentPagesService
		const members = yield* OrgMembersService

		const incidentsOnWire = (orgId: OrgId, docs: ReadonlyArray<AlertIncidentDocument>) =>
			Effect.gen(function* () {
				const client = yield* wireClient
				const escalations = yield* loadIncidentEscalations(readModels, pagesService, orgId, docs)
				return (doc: AlertIncidentDocument) =>
					toV2Incident(doc, escalations.runOf(doc.id), escalations.nextStepPeopleOf(doc.id), client)
			})
		const withEscalations = (orgId: OrgId, docs: ReadonlyArray<AlertIncidentDocument>) =>
			Effect.map(incidentsOnWire(orgId, docs), (toWire) => Arr.map(docs, toWire))
		const withEscalation = (orgId: OrgId, doc: AlertIncidentDocument) =>
			Effect.map(incidentsOnWire(orgId, [doc]), (toWire) => toWire(doc))

		// Who is acknowledging, with a name recorded alongside so every surface can show it without a
		// directory lookup. An API key is not a person: it is named by its label and has no user. A
		// session is named by the member directory, best effort: a slow one records no name.
		const callerActor = Effect.gen(function* () {
			const tenant = yield* CurrentTenant.Context
			const credential = yield* CurrentAuditActor
			const name =
				credential?.type === "api_key"
					? (credential.label ?? null)
					: Option.getOrNull(
							(yield* members
								.resolveMembers(tenant.orgId, [tenant.userId])
								.pipe(Effect.timeout(Duration.seconds(3)), Effect.option)).pipe(
								Option.flatMap(Arr.head),
								Option.map((member) => member.name ?? member.email),
							),
						)
			const actor: AlertIncidentActor = {
				userId: credential?.type === "api_key" ? null : tenant.userId,
				name,
				source:
					credential?.client === "mobile"
						? "mobile"
						: credential?.source === "dashboard"
							? "web"
							: "api",
			}
			return { orgId: tenant.orgId, actor }
		})

		return handlers
			.handle("list", ({ query }) =>
				Effect.gen(function* () {
					const tenant = yield* CurrentTenant.Context
					const page = yield* paginateOffsetQuery(query, ({ limit, offset }) =>
						readModels
							.listIncidents(tenant.orgId, {
								...Option.match(Option.fromUndefinedOr(query.status), {
									onNone: () => undefined,
									onSome: (status) => ({ status }),
								}),
								...Option.match(Option.fromUndefinedOr(query.rule_id), {
									onNone: () => undefined,
									onSome: (rule_id) => ({ ruleId: rule_id }),
								}),
								...Option.match(Option.fromUndefinedOr(query.acknowledged), {
									onNone: () => undefined,
									onSome: (acknowledged) => ({ acknowledged: acknowledged === "true" }),
								}),
								...(query.paged === "me" ? { pagedUserId: tenant.userId } : undefined),
								limit,
								offset,
							})
							.pipe(
								Effect.flatMap((response) =>
									withEscalations(tenant.orgId, response.incidents),
								),
							),
					)
					return { object: "list" as const, ...page }
				}),
			)
			.handle("retrieve", ({ params }) =>
				Effect.gen(function* () {
					const tenant = yield* CurrentTenant.Context
					const incident = yield* readModels.getIncident(tenant.orgId, params.id)
					return yield* withEscalation(tenant.orgId, incident)
				}),
			)
			.handle("acknowledge", ({ params }) =>
				Effect.gen(function* () {
					const { orgId, actor } = yield* callerActor
					const result = yield* acks.acknowledge(orgId, params.id, actor)
					if (result.changed) {
						yield* recordHttpAudit("alert_incident.acknowledged", { resourceId: params.id })
					}
					return yield* withEscalation(orgId, result.incident)
				}).pipe(Effect.withSpan("HttpV2AlertIncidents.acknowledge")),
			)
			.handle("unacknowledge", ({ params }) =>
				Effect.gen(function* () {
					const { orgId, actor } = yield* callerActor
					const result = yield* acks.unacknowledge(orgId, params.id, actor)
					if (result.changed) {
						yield* recordHttpAudit("alert_incident.unacknowledged", { resourceId: params.id })
					}
					return yield* withEscalation(orgId, result.incident)
				}).pipe(Effect.withSpan("HttpV2AlertIncidents.unacknowledge")),
			)
			.handle("resolve", ({ params }) =>
				Effect.gen(function* () {
					const { orgId, actor } = yield* callerActor
					const incident = yield* resolver.resolve(orgId, params.id, actor)
					yield* recordHttpAudit("alert_incident.resolved", { resourceId: params.id })
					return yield* withEscalation(orgId, incident)
				}).pipe(Effect.withSpan("HttpV2AlertIncidents.resolve")),
			)
			.handle("listEvents", ({ params }) =>
				Effect.gen(function* () {
					const tenant = yield* CurrentTenant.Context
					const ackEvents = yield* acks.listEvents(tenant.orgId, params.id)
					const pages = yield* pagesService.listPages(tenant.orgId, [params.id])
					const events = mergePagesIntoEvents(ackEvents, pages)
					const client = yield* wireClient
					return {
						object: "list" as const,
						data: Arr.map(events, (event) => toV2Event(event, client)),
					}
				}),
			)
	}),
)
