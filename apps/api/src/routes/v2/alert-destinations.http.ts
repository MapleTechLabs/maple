import { HttpApiBuilder } from "effect/http-api"
import type { AlertDestinationDocument, AlertDestinationUpdateRequest } from "@maple/domain/http"
import { auditDiff } from "./audit-changes"
import { toCamelKeys } from "./wire-keys"
import {
	ChatAlertDestinationConfig,
	CurrentTenant,
	DiscordAlertDestinationConfig,
	EmailAlertDestinationConfig,
	LinearAlertDestinationConfig,
	AlertDestinationNotFoundError,
	PagerDutyAlertDestinationConfig,
	TelegramAlertDestinationConfig,
	GoogleChatAlertDestinationConfig,
	IncidentIoAlertDestinationConfig,
	MicrosoftTeamsAlertDestinationConfig,
	WebhookAlertDestinationConfig,
} from "@maple/domain/http"
import type {
	V2AlertDestination,
	V2AlertDestinationCreateParams,
	V2AlertDestinationMutationResponse,
	V2AlertDestinationUpdateParams,
	V2TelegramChatList,
} from "@maple/domain/http/v2"
import { MapleApiV2, paginateArray } from "@maple/domain/http/v2"
import { Effect, Option, Array as Arr } from "effect"
import { recordHttpAudit } from "@maple/backend-core/audit/AuditLogService"
import { AlertDestinationsService } from "@maple/backend-notifications/AlertDestinationsService"

const toV2Destination = (doc: AlertDestinationDocument): V2AlertDestination => ({
	id: doc.id,
	object: "alert_destination",
	name: doc.name,
	type: doc.type,
	enabled: doc.enabled,
	summary: doc.summary,
	channel_label: doc.channelLabel,
	member_user_ids: doc.memberUserIds,
	...Option.match(Option.fromUndefinedOr(doc.chatConnector), {
		onNone: () => undefined,
		onSome: (chatConnector) => ({ chat_connector: chatConnector }),
	}),
	...Option.match(Option.fromUndefinedOr(doc.chatWorkspaceId), {
		onNone: () => undefined,
		onSome: (chatWorkspaceId) => ({ chat_workspace_id: chatWorkspaceId }),
	}),
	...Option.match(Option.fromUndefinedOr(doc.linearTeamId), {
		onNone: () => undefined,
		onSome: (linearTeamId) => ({ linear_team_id: linearTeamId }),
	}),
	last_tested_at: doc.lastTestedAt,
	last_test_error: doc.lastTestError,
	created_at: doc.createdAt,
	updated_at: doc.updatedAt,
})

const toV2DestinationMutation = (doc: AlertDestinationDocument): V2AlertDestinationMutationResponse => ({
	...toV2Destination(doc),
	...Option.match(Option.fromUndefinedOr(doc.txid), {
		onNone: () => undefined,
		onSome: (txid) => ({ txid }),
	}),
})

const toCreateRequest = (params: V2AlertDestinationCreateParams) => {
	switch (params.type) {
		case "pagerduty":
			return new PagerDutyAlertDestinationConfig(toCamelKeys(params))
		case "webhook":
			return new WebhookAlertDestinationConfig(toCamelKeys(params))
		case "discord":
			return new DiscordAlertDestinationConfig(toCamelKeys(params))
		case "telegram":
			return new TelegramAlertDestinationConfig(toCamelKeys(params))
		case "google-chat":
			return new GoogleChatAlertDestinationConfig(toCamelKeys(params))
		case "microsoft-teams":
			return new MicrosoftTeamsAlertDestinationConfig(toCamelKeys(params))
		case "incident-io":
			return new IncidentIoAlertDestinationConfig(toCamelKeys(params))
		case "email":
			return new EmailAlertDestinationConfig(toCamelKeys(params))
		case "chat":
			return new ChatAlertDestinationConfig(toCamelKeys(params))
		case "linear":
			return new LinearAlertDestinationConfig(toCamelKeys(params))
	}
}

const toUpdateRequest = (params: V2AlertDestinationUpdateParams): AlertDestinationUpdateRequest =>
	toCamelKeys(params)

/** Credential-bearing config keys; their values must never reach the audit row. */
/**
 * The three update fields a destination document echoes back. Everything else
 * an update can carry is either a credential or a provider-side handle the
 * document never returns, so the diff can only record that it was touched.
 */
const destinationAuditView = (doc: AlertDestinationDocument | undefined) => ({
	name: doc?.name,
	enabled: doc?.enabled,
	member_user_ids: doc?.memberUserIds,
})

export const destinationAuditDiff = auditDiff({
	fields: ["name", "enabled", "member_user_ids"],
	// A webhook URL is a credential: Discord's carries the token in the path, and
	// a plain webhook's can carry one in userinfo or query.
	writeOnly: ["integration_key", "signing_secret", "url", "webhook_url", "bot_token", "token"],
	// Provider-side handles. Not secret, but not readable back off the document
	// either — recorded as touched so the change is not invisible.
	opaque: ["channel_id", "channel_name", "chat_id", "workspace_id", "team_id", "alert_source_config_id"],
})

export const HttpV2AlertDestinationsLive = HttpApiBuilder.group(MapleApiV2, "alertDestinations", (handlers) =>
	Effect.gen(function* () {
		const destinations = yield* AlertDestinationsService

		return handlers
			.handle("list", ({ query }) =>
				Effect.gen(function* () {
					const tenant = yield* CurrentTenant.Context
					const response = yield* destinations.listDestinations(tenant.orgId)

					const page = yield* paginateArray(Arr.map(response.destinations, toV2Destination), query)
					return { object: "list" as const, ...page }
				}),
			)
			.handle("retrieve", ({ params }) =>
				Effect.gen(function* () {
					const tenant = yield* CurrentTenant.Context
					const response = yield* destinations.listDestinations(tenant.orgId)

					const destination = Arr.findFirst(response.destinations, (doc) => doc.id === params.id)
					if (Option.isNone(destination))
						return yield* new AlertDestinationNotFoundError({
							message: "No such alert destination.",
							destinationId: params.id,
						})
					return toV2Destination(destination.value)
				}),
			)
			.handle("telegramChats", ({ payload }) =>
				Effect.gen(function* () {
					const tenant = yield* CurrentTenant.Context
					const chats = yield* destinations.listTelegramChats(tenant.permissions, payload.bot_token)
					return {
						object: "alert_destination.telegram_chat_list" as const,
						chats,
					} satisfies V2TelegramChatList
				}),
			)
			.handle("create", ({ payload }) =>
				Effect.gen(function* () {
					const tenant = yield* CurrentTenant.Context
					const created = yield* destinations.createDestination(
						tenant.orgId,
						tenant.userId,
						tenant.permissions,
						toCreateRequest(payload),
					)

					yield* recordHttpAudit("alert_destination.created", {
						resourceId: created.id,
						metadata: { name: created.name, type: created.type },
					})

					return toV2DestinationMutation(created)
				}),
			)
			.handle("update", ({ params, payload }) =>
				Effect.gen(function* () {
					const tenant = yield* CurrentTenant.Context
					const request = toUpdateRequest(payload)
					const existing = yield* destinations.listDestinations(tenant.orgId)
					const current = Arr.findFirst(existing.destinations, (doc) => doc.id === params.id)
					const updated = yield* destinations.updateDestination(
						tenant.orgId,
						tenant.userId,
						tenant.permissions,
						params.id,
						request,
					)

					const changes = destinationAuditDiff(
						payload,
						destinationAuditView(Option.getOrUndefined(current)),
						destinationAuditView(updated),
					)
					yield* recordHttpAudit("alert_destination.updated", {
						resourceId: updated.id,
						changes,
						metadata: { name: updated.name, type: updated.type },
					})

					return toV2DestinationMutation(updated)
				}),
			)
			.handle("delete", ({ params }) =>
				Effect.gen(function* () {
					const tenant = yield* CurrentTenant.Context
					const deleted = yield* destinations.deleteDestination(
						tenant.orgId,
						tenant.permissions,
						params.id,
					)
					yield* recordHttpAudit("alert_destination.deleted", {
						resourceId: deleted.id,
					})

					return {
						id: deleted.id,
						object: "alert_destination" as const,
						deleted: true as const,
						...Option.match(Option.fromUndefinedOr(deleted.txid), {
							onNone: () => undefined,
							onSome: (txid) => ({ txid }),
						}),
					}
				}),
			)
			.handle("test", ({ params }) =>
				Effect.gen(function* () {
					const tenant = yield* CurrentTenant.Context
					const result = yield* destinations.testDestination(
						tenant.orgId,
						tenant.userId,
						tenant.permissions,
						params.id,
					)

					return {
						object: "alert_destination.test_result" as const,
						success: result.success,
						message: result.message,
					}
				}),
			)
	}),
)
