import { OrgProductService } from "@maple/backend/services/org/OrgProductService"
import {
	type AlertDeliveryFailure,
	AlertDestinationDecryptionError,
	AlertDestinationDeleteResponse,
	AlertDestinationDocument,
	AlertDestinationEncryptionError,
	AlertDestinationStoredConfigInvalidError,
	AlertDestinationType as AlertDestinationTypeSchema,
	AlertDestinationInUseError,
	AlertDestinationTestResponse,
	AlertDestinationsListResponse,
	AlertForbiddenError,
	AlertDestinationNotFoundError,
	AlertPersistenceError,
	AlertRuleDocument,
	AlertRuleStoredConfigInvalidError,
	AlertValidationError,
	type AlertDestinationCreateRequest,
	type AlertDestinationUpdateRequest,
	type ChatWorkspaceId as ChatWorkspaceIdType,
	type OrgId,
	type UserId,
	parseGoogleChatWebhookUrl,
	isIncidentIoAlertSourceId,
	parseTeamsWorkflowWebhookUrl,
	TEAMS_WEBHOOK_URL_PROBLEM_MESSAGES,
	teamsWebhookUrlProblem,
} from "@maple/domain/http"
import * as Orm from "@maple-dev/effect-orm/database"
import * as PG from "@maple-dev/effect-orm/postgres"
import {
	AlertDestinations,
	AlertEscalationRuns,
	AlertLinearIssues,
	AlertRules,
	EscalationChains,
	type AlertDestinationRow,
} from "@maple/db/tables"
import {
	DateTime,
	Number as Num,
	Context,
	Effect,
	Layer,
	Match,
	Option,
	Schema,
	Array as Arr,
	String as Str,
} from "effect"
import { HttpClient } from "effect/http"
import type { EncryptedValue } from "@maple/backend/platform/Crypto"
import { sealSecret, type SecretKeyring } from "@maple/backend/platform/SecretBox"
import { alertDestinationSecretSlot } from "@maple/backend/platform/secret-slots"
import { Database } from "@maple/backend/platform/DatabaseLive"
import { EmailService } from "@maple/backend/platform/EmailService"
import { Env } from "@maple/backend/platform/Env"
import { currentTxid, readTxid } from "@maple/backend/platform/electric-txid"
import { validateExternalUrl } from "@maple/safe-fetch"
import {
	LinearOAuthService,
	type LinearOAuthServiceApi,
	type LinearTeam,
} from "@maple/backend/services/auth/LinearOAuthService"
import * as Policy from "@maple/domain/policy"
import { makeDbExecute } from "@maple/backend/platform/db-execute"
import { makePersistenceError } from "./alert-persistence"
import {
	OrgMembersService,
	type OrgMember,
	type OrgMembersServiceApi,
} from "@maple/backend/services/org/OrgMembersService"
import { ChatAlertPoster, type ChatChannelChoice } from "./ChatAlertPoster"
import { LinearIssueTracker } from "./LinearIssueTracker"
import { PAGERDUTY_ROUTING_KEY_PATTERN, verifyPagerDutyRoutingKey } from "./delivery/transports/pagerduty"
import {
	fetchTelegramChats,
	TELEGRAM_BOT_TOKEN_PATTERN,
	verifyTelegramCredentials,
	type TelegramChat,
} from "./delivery/transports/telegram"
import {
	DestinationPublicConfigSchema,
	type DestinationPublicConfig,
	type DestinationSecretConfig,
} from "./AlertDestinationHydration"
import { alertDestinationKeyringFromEnv, makeAlertDestinationDelivery } from "./AlertDestinationDelivery"
import { AlertRuntime } from "./AlertRuntime"
import { decodeStoredAlertRuleDestinationIds } from "./AlertRuleModel"

const decodeAlertDestinationIdSync = Schema.decodeUnknownSync(AlertDestinationDocument.fields.id)
const decodeAlertDestinationTypeSync = Schema.decodeUnknownSync(AlertDestinationTypeSchema)
const decodeAlertRuleIdSync = Schema.decodeUnknownSync(AlertRuleDocument.fields.id)
const decodeIsoDateTimeStringSync = Schema.decodeUnknownSync(AlertDestinationDocument.fields.createdAt)
const isoFromMs = (ms: number) => decodeIsoDateTimeStringSync(DateTime.formatIso(DateTime.makeUnsafe(ms)))

const makeValidationError = (message: string, details: ReadonlyArray<string> = [], cause?: unknown) =>
	new AlertValidationError({ message, details, ...(!(cause === undefined) ? { cause } : undefined) })

const normalizeOptionalString = (value: string | null | undefined) => {
	const trimmed = value == null ? undefined : Str.trim(value)
	return trimmed && trimmed.length > 0 ? trimmed : null
}

const validateDestinationUrl = (rawUrl: string, field: string): Effect.Effect<string, AlertValidationError> =>
	validateExternalUrl(rawUrl).pipe(
		Effect.as(Str.trim(rawUrl)),
		Effect.mapError((error) => makeValidationError(`${field}: ${error.message}`, [], error)),
	)

const summarizeMembers = (members: ReadonlyArray<OrgMember>): string => {
	const first = members[0]
	if (first === undefined) return "Email"
	const label = first.name ?? first.email
	return members.length === 1 ? label : `${label} +${Num.decrement(members.length)} more`
}

const emailPublicConfig = (members: ReadonlyArray<OrgMember>): DestinationPublicConfig => ({
	summary: summarizeMembers(members),
	channelLabel: members[0]?.email ?? null,
	memberUserIds: Arr.map(members, (member) => member.userId),
})

const emailSecretConfig = (members: ReadonlyArray<OrgMember>): DestinationSecretConfig => ({
	type: "email",
	members: Arr.map(members, (member) => ({
		userId: member.userId,
		email: member.email,
		name: member.name,
	})),
})

type AlertDestinationDependencyError =
	| Effect.Error<ReturnType<OrgMembersServiceApi["resolveMembers"]>>
	| Effect.Error<ReturnType<LinearOAuthServiceApi["getTeam"]>>

const linearPublicConfig = (team: LinearTeam): DestinationPublicConfig => ({
	summary: `Linear · ${team.name}`,
	channelLabel: team.key,
	linearTeamId: team.id,
})

const linearSecretConfig = (team: LinearTeam): DestinationSecretConfig => ({
	type: "linear",
	teamId: team.id,
	teamKey: team.key,
	teamName: team.name,
})

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))

const encryptSecret = (
	secretConfig: DestinationSecretConfig,
	keyring: SecretKeyring,
	ref: { readonly orgId: OrgId; readonly id: AlertDestinationDocument["id"] },
): Effect.Effect<EncryptedValue, AlertDestinationEncryptionError> => {
	const encryptionError = () =>
		new AlertDestinationEncryptionError({
			message: "Failed to encrypt destination secret",
			destinationId: ref.id,
		})
	return Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))(secretConfig).pipe(
		Effect.mapError(encryptionError),
		Effect.flatMap((plaintext) =>
			sealSecret(keyring, alertDestinationSecretSlot, ref, plaintext, encryptionError),
		),
	)
}

const summarizeWebhookUrl = (url: string) =>
	Option.match(Option.liftThrowable(() => new URL(url))(), {
		onNone: () => "Webhook endpoint",
		onSome: (parsed) => `POST ${parsed.host}`,
	})

const TELEGRAM_MALFORMED_TOKEN_MESSAGE =
	"Telegram bot token must look like `123456789:ABC-DEF…` — copy it from @BotFather without the `bot` prefix."

/** The space id is not a secret; the `key` and `token` query parameters are. */
const googleChatSummary = (webhookUrl: string) =>
	Option.match(parseGoogleChatWebhookUrl(webhookUrl), {
		onNone: () => "Google Chat space",
		onSome: ({ spaceId }) => `Space ${spaceId}`,
	})

const validateGoogleChatWebhookUrl = (rawUrl: string): Effect.Effect<string, AlertValidationError> =>
	Option.isSome(parseGoogleChatWebhookUrl(rawUrl))
		? validateDestinationUrl(rawUrl, "webhookUrl")
		: Effect.fail(
				makeValidationError(
					"Google Chat webhook URL must look like `https://chat.googleapis.com/v1/spaces/…/messages?key=…&token=…` — copy it from the space's Apps & integrations → Webhooks.",
				),
			)

/** The workflow id is not a secret; the `sig` query parameter is. */
const teamsSummary = (webhookUrl: string) =>
	Option.match(parseTeamsWorkflowWebhookUrl(webhookUrl), {
		onNone: () => "Teams workflow",
		onSome: ({ workflowId }) => `Workflow ${Str.slice(0, 8)(workflowId)}…`,
	})

const validateTeamsWebhookUrl = (rawUrl: string): Effect.Effect<string, AlertValidationError> => {
	const problem = teamsWebhookUrlProblem(rawUrl)
	return problem === null
		? validateDestinationUrl(rawUrl, "webhookUrl")
		: Effect.fail(makeValidationError(TEAMS_WEBHOOK_URL_PROBLEM_MESSAGES[problem]))
}

const incidentIoSummary = (alertSourceConfigId: string) => `Alert source ${Str.trim(alertSourceConfigId)}`

const validateIncidentIoAlertSourceId = (id: string): Effect.Effect<void, AlertValidationError> =>
	isIncidentIoAlertSourceId(id)
		? Effect.void
		: Effect.fail(
				makeValidationError(
					"incident.io alert source config ID must be the last part of the source's URL, e.g. `01GW2G3V0S59R238FAHPDS1R66`.",
				),
			)

/** A chat id is not a secret, but it is also not a name — label it as what it is. */
const telegramSummary = (chatId: string) => `Chat ${Str.trim(chatId)}`

/**
 * The workspace's name is the summary, and the connector rides in the public config so the
 * dashboard draws the right mark without a second read. The workspace id is not a secret either,
 * and an edit lists the same workspace's channels from it.
 */
const chatPublicConfig = (
	workspaceId: ChatWorkspaceIdType,
	channel: ChatChannelChoice,
): DestinationPublicConfig => ({
	summary: channel.workspaceName,
	channelLabel: `#${channel.channelName}`,
	chatConnector: channel.connector,
	chatWorkspaceId: workspaceId,
})

const buildPublicConfig = (
	request: Exclude<AlertDestinationCreateRequest, { readonly type: "email" | "chat" | "linear" }>,
): DestinationPublicConfig =>
	Match.value(request).pipe(
		Match.discriminatorsExhaustive("type")({
			pagerduty: () => ({ summary: "PagerDuty Events API v2", channelLabel: null }),
			webhook: (r) => ({ summary: summarizeWebhookUrl(r.url), channelLabel: null }),
			discord: (r) => ({ summary: summarizeWebhookUrl(r.webhookUrl), channelLabel: null }),
			// The chat id, not the token: this config is Electric-synced to the
			// browser, so nothing secret may appear here. It rides in
			// `channelLabel` as well as the summary so the edit form can prefill it
			// — without that, renaming a destination would demand retyping the id.
			telegram: (r) => ({ summary: telegramSummary(r.chatId), channelLabel: Str.trim(r.chatId) }),
			"google-chat": (r) => ({ summary: googleChatSummary(r.webhookUrl), channelLabel: null }),
			"microsoft-teams": (r) => ({ summary: teamsSummary(r.webhookUrl), channelLabel: null }),
			// The config id is not a secret; it rides in `channelLabel` so an edit can prefill it.
			"incident-io": (r) => ({
				summary: incidentIoSummary(r.alertSourceConfigId),
				channelLabel: Str.trim(r.alertSourceConfigId),
			}),
		}),
	)

const buildSecretConfig = (
	request: Exclude<AlertDestinationCreateRequest, { readonly type: "email" | "chat" | "linear" }>,
): DestinationSecretConfig =>
	Match.value(request).pipe(
		Match.discriminatorsExhaustive("type")({
			pagerduty: (r) => ({ type: "pagerduty" as const, integrationKey: Str.trim(r.integrationKey) }),
			webhook: (r) => ({
				type: "webhook" as const,
				url: Str.trim(r.url),
				signingSecret: normalizeOptionalString(r.signingSecret),
			}),
			discord: (r) => ({ type: "discord" as const, webhookUrl: Str.trim(r.webhookUrl) }),
			telegram: (r) => ({
				type: "telegram" as const,
				botToken: Str.trim(r.botToken),
				chatId: Str.trim(r.chatId),
			}),
			"google-chat": (r) => ({ type: "google-chat" as const, webhookUrl: Str.trim(r.webhookUrl) }),
			"microsoft-teams": (r) => ({
				type: "microsoft-teams" as const,
				webhookUrl: Str.trim(r.webhookUrl),
			}),
			"incident-io": (r) => ({
				type: "incident-io" as const,
				alertSourceConfigId: Str.trim(r.alertSourceConfigId),
				token: Str.trim(r.token),
			}),
		}),
	)

const decodePublicConfig = (
	row: AlertDestinationRow,
): Effect.Effect<DestinationPublicConfig, AlertDestinationStoredConfigInvalidError> =>
	Schema.decodeUnknownEffect(DestinationPublicConfigSchema)(row.configJson).pipe(
		Effect.mapError(
			(cause) =>
				new AlertDestinationStoredConfigInvalidError({
					message: "Stored destination config is invalid",
					destinationId: row.id,
					component: "public_config",
					cause,
				}),
		),
	)

const destinationDocumentFromRow = (
	row: AlertDestinationRow,
	publicConfig: DestinationPublicConfig,
): AlertDestinationDocument =>
	new AlertDestinationDocument({
		id: decodeAlertDestinationIdSync(row.id),
		name: row.name,
		type: decodeAlertDestinationTypeSync(row.type),
		enabled: row.enabled,
		summary: publicConfig.summary,
		channelLabel: publicConfig.channelLabel,
		memberUserIds: publicConfig.memberUserIds != null ? [...publicConfig.memberUserIds] : null,
		...(publicConfig.chatConnector === undefined
			? undefined
			: { chatConnector: publicConfig.chatConnector }),
		...(publicConfig.chatWorkspaceId === undefined
			? undefined
			: { chatWorkspaceId: publicConfig.chatWorkspaceId }),
		...(publicConfig.linearTeamId === undefined
			? undefined
			: { linearTeamId: publicConfig.linearTeamId }),
		lastTestedAt: row.lastTestedAt == null ? null : isoFromMs(row.lastTestedAt),
		lastTestError: row.lastTestError,
		consecutiveFailures: row.consecutiveFailures,
		lastFailureAt: row.lastFailureAt == null ? null : isoFromMs(row.lastFailureAt),
		disabledAt: row.disabledAt == null ? null : isoFromMs(row.disabledAt),
		disabledReason: row.disabledReason,
		createdAt: isoFromMs(row.createdAt),
		updatedAt: isoFromMs(row.updatedAt),
	})

const rowToDestinationDocument = (
	row: AlertDestinationRow,
	publicConfig: DestinationPublicConfig,
): Effect.Effect<AlertDestinationDocument, AlertDestinationStoredConfigInvalidError> =>
	Effect.try({
		try: () => destinationDocumentFromRow(row, publicConfig),
		catch: (cause) =>
			new AlertDestinationStoredConfigInvalidError({
				message: "Stored destination document is invalid",
				destinationId: row.id,
				component: "document",
				cause,
			}),
	})

export interface AlertDestinationsServiceApi {
	readonly listDestinations: (
		orgId: OrgId,
	) => Effect.Effect<
		AlertDestinationsListResponse,
		AlertPersistenceError | AlertDestinationStoredConfigInvalidError
	>
	readonly createDestination: (
		orgId: OrgId,
		userId: UserId,
		permissions: Policy.Grants,
		request: AlertDestinationCreateRequest,
	) => Effect.Effect<
		AlertDestinationDocument,
		| AlertForbiddenError
		| AlertValidationError
		| AlertPersistenceError
		| AlertDestinationEncryptionError
		| AlertDestinationDependencyError
	>
	readonly updateDestination: (
		orgId: OrgId,
		userId: UserId,
		permissions: Policy.Grants,
		destinationId: AlertDestinationDocument["id"],
		request: AlertDestinationUpdateRequest,
	) => Effect.Effect<
		AlertDestinationDocument,
		| AlertForbiddenError
		| AlertValidationError
		| AlertPersistenceError
		| AlertDestinationNotFoundError
		| AlertDestinationEncryptionError
		| AlertDestinationDecryptionError
		| AlertDestinationStoredConfigInvalidError
		| AlertDestinationDependencyError
	>
	readonly deleteDestination: (
		orgId: OrgId,
		permissions: Policy.Grants,
		destinationId: AlertDestinationDocument["id"],
	) => Effect.Effect<
		AlertDestinationDeleteResponse,
		| AlertForbiddenError
		| AlertPersistenceError
		| AlertDestinationNotFoundError
		| AlertDestinationInUseError
		| AlertRuleStoredConfigInvalidError
	>
	readonly listTelegramChats: (
		permissions: Policy.Grants,
		botToken: string,
	) => Effect.Effect<ReadonlyArray<TelegramChat>, AlertForbiddenError | AlertValidationError>
	readonly testDestination: (
		orgId: OrgId,
		userId: UserId,
		permissions: Policy.Grants,
		destinationId: AlertDestinationDocument["id"],
	) => Effect.Effect<
		AlertDestinationTestResponse,
		| AlertForbiddenError
		| AlertPersistenceError
		| AlertDestinationNotFoundError
		| AlertDeliveryFailure
		| AlertDestinationDecryptionError
		| AlertDestinationStoredConfigInvalidError
	>
}

export class AlertDestinationsService extends Context.Service<
	AlertDestinationsService,
	AlertDestinationsServiceApi
>()("@maple/backend/services/alerts/AlertDestinationsService", {
	make: Effect.gen(function* () {
		const database = yield* Database
		const env = yield* Env
		const runtime = yield* AlertRuntime
		const httpClient = yield* HttpClient.HttpClient
		const linearOAuth = yield* LinearOAuthService
		const email = yield* EmailService
		const orgMembers = yield* OrgMembersService
		const chatAlertPoster = yield* ChatAlertPoster
		const keyring = yield* alertDestinationKeyringFromEnv(env)
		const delivery = makeAlertDestinationDelivery({
			keyring,
			appBaseUrl: env.MAPLE_APP_BASE_URL,
			runtime,
			httpClient,
			email,
			postChatAlert: chatAlertPoster.post,
			linear: yield* LinearIssueTracker,
			orgProduct: yield* OrgProductService,
		})

		const dbExecute = makeDbExecute(database, "AlertDestinationsService", makePersistenceError)

		const requireAlertsPermission = Effect.fn("AlertDestinationsService.requireAlertsPermission")(
			function* (permissions: Policy.Grants) {
				return yield* Policy.check(
					permissions,
					"alerts:manage",
					(denial) =>
						new AlertForbiddenError({
							message: denial.message,
						}),
				)
			},
		)

		const requireDestinationRow = Effect.fn("AlertDestinationsService.requireDestinationRow")(function* (
			orgId: OrgId,
			destinationId: AlertDestinationDocument["id"],
		) {
			const rows = yield* dbExecute((db) =>
				db.run(
					PG.from(AlertDestinations)
						.select()
						.where(($) => [$.orgId.eq(orgId), $.id.eq(destinationId)])
						.limit(1),
				),
			)
			if (rows[0] !== undefined) return rows[0]
			return yield* new AlertDestinationNotFoundError({
				message: "Alert destination not found",
				destinationId,
			})
		})

		const resolveEmailMembers = (orgId: OrgId, memberUserIds: ReadonlyArray<UserId>) =>
			orgMembers.resolveMembers(orgId, memberUserIds).pipe(
				Effect.filterOrFail(
					(members) => members.length > 0,
					() => makeValidationError("At least one workspace member is required"),
				),
			)

		/** The team must be one the org's connected Linear workspace lists; its key and name come from there. */
		const resolveLinearTeam = Effect.fn("AlertDestinationsService.resolveLinearTeam")(function* (
			orgId: OrgId,
			teamId: string,
		) {
			const team = yield* linearOAuth.getTeam(orgId, teamId)
			if (team === null) {
				return yield* makeValidationError("That team is not in the connected Linear workspace")
			}
			return team
		})

		const markDestinationTest = Effect.fn("AlertDestinationsService.markDestinationTest")(function* (
			orgId: OrgId,
			destinationId: AlertDestinationDocument["id"],
			errorMessage: string | null,
		) {
			const timestamp = yield* runtime.now
			yield* dbExecute((db) =>
				db.run(
					PG.update(AlertDestinations)
						.set({
							lastTestedAt: timestamp,
							lastTestError: errorMessage,
							// A test that got through proves the destination is reachable, so
							// it clears the auto-disable counter the same way a real delivery
							// does. A failed test is left alone: only the delivery queue,
							// which knows whether the failure was terminal, counts up.
							...(errorMessage === null
								? { consecutiveFailures: 0, lastFailureAt: null }
								: undefined),
							updatedAt: timestamp,
						})
						.where(($) => [$.orgId.eq(orgId), $.id.eq(destinationId)]),
				),
			)
		})

		const listDestinations = Effect.fn("AlertDestinationsService.listDestinations")(function* (
			orgId: OrgId,
		) {
			const rows = yield* dbExecute((db) =>
				db.run(
					PG.from(AlertDestinations)
						.select()
						.where(($) => [$.orgId.eq(orgId)])
						.orderBy(["createdAt", "desc"], ["id", "desc"]),
				),
			)
			const destinations = yield* Effect.forEach(rows, (row) =>
				Effect.flatMap(decodePublicConfig(row), (config) => rowToDestinationDocument(row, config)),
			)
			return new AlertDestinationsListResponse({ destinations })
		})

		const validatePagerDutyKey = Effect.fn("AlertDestinationsService.validatePagerDutyKey")(function* (
			integrationKey: string,
		) {
			if (!PAGERDUTY_ROUTING_KEY_PATTERN.test(integrationKey)) {
				return yield* makeValidationError(
					"PagerDuty integration key must be a 32-character Events API v2 routing key — a REST API token won't work.",
				)
			}
			const result = yield* verifyPagerDutyRoutingKey(
				integrationKey,
				runtime.deliveryTimeoutMs(),
				`maple-keycheck-${runtime.makeUuid()}`,
			).pipe(Effect.provideService(HttpClient.HttpClient, httpClient))
			if (result.status === "invalid") {
				return yield* makeValidationError(`PagerDuty rejected this routing key: ${result.reason}`)
			}
		})

		const validateTelegramCredentials = Effect.fn("AlertDestinationsService.validateTelegramCredentials")(
			function* (botToken: string, chatId: string) {
				if (!TELEGRAM_BOT_TOKEN_PATTERN.test(botToken)) {
					return yield* makeValidationError(TELEGRAM_MALFORMED_TOKEN_MESSAGE)
				}
				const result = yield* verifyTelegramCredentials(
					botToken,
					chatId,
					runtime.deliveryTimeoutMs(),
				).pipe(Effect.provideService(HttpClient.HttpClient, httpClient))
				if (result.status === "invalid") {
					return yield* makeValidationError(result.reason)
				}
			},
		)

		const listTelegramChats: AlertDestinationsServiceApi["listTelegramChats"] = Effect.fn(
			"AlertDestinationsService.listTelegramChats",
		)(function* (permissions, botToken) {
			// Gated for the same reason a chat workspace's channel list is: it reads
			// somebody's chat inventory, and it accepts an arbitrary token, so it
			// must not be a probe any org member can drive.
			yield* requireAlertsPermission(permissions)
			const trimmed = Str.trim(botToken)
			if (!TELEGRAM_BOT_TOKEN_PATTERN.test(trimmed)) {
				return yield* makeValidationError(TELEGRAM_MALFORMED_TOKEN_MESSAGE)
			}
			const result = yield* fetchTelegramChats(trimmed, runtime.deliveryTimeoutMs()).pipe(
				Effect.provideService(HttpClient.HttpClient, httpClient),
			)
			if (result.status === "invalid") return yield* makeValidationError(result.reason)
			return result.chats
		})

		const createDestination: AlertDestinationsServiceApi["createDestination"] = Effect.fn(
			"AlertDestinationsService.createDestination",
		)(function* (orgId, userId, permissions, request) {
			yield* requireAlertsPermission(permissions)
			if (request.type === "webhook") yield* validateDestinationUrl(request.url, "url")
			else if (request.type === "discord") {
				yield* validateDestinationUrl(request.webhookUrl, "webhookUrl")
			} else if (request.type === "google-chat") yield* validateGoogleChatWebhookUrl(request.webhookUrl)
			else if (request.type === "microsoft-teams") yield* validateTeamsWebhookUrl(request.webhookUrl)
			else if (request.type === "incident-io") {
				yield* validateIncidentIoAlertSourceId(request.alertSourceConfigId)
			}
			const destinationId = decodeAlertDestinationIdSync(runtime.makeUuid())
			let publicConfig: DestinationPublicConfig
			let secretConfig: DestinationSecretConfig
			if (request.type === "email") {
				const members = yield* resolveEmailMembers(orgId, request.memberUserIds)
				publicConfig = emailPublicConfig(members)
				secretConfig = emailSecretConfig(members)
			} else if (request.type === "chat") {
				// The workspace must be the org's, the channel one its connector lists, and the
				// connector and channel name are read from those — never taken from the request.
				const channelId = Str.trim(request.channelId)
				const channel = yield* chatAlertPoster.findChannel(orgId, request.workspaceId, channelId)
				publicConfig = chatPublicConfig(request.workspaceId, channel)
				secretConfig = {
					type: "chat",
					workspaceId: request.workspaceId,
					channelId,
					channelName: channel.channelName,
				}
			} else if (request.type === "linear") {
				const team = yield* resolveLinearTeam(orgId, Str.trim(request.teamId))
				publicConfig = linearPublicConfig(team)
				secretConfig = linearSecretConfig(team)
			} else {
				publicConfig = buildPublicConfig(request)
				secretConfig = buildSecretConfig(request)
			}
			if (secretConfig.type === "pagerduty") yield* validatePagerDutyKey(secretConfig.integrationKey)
			if (secretConfig.type === "telegram") {
				yield* validateTelegramCredentials(secretConfig.botToken, secretConfig.chatId)
			}
			const encryptedSecret = yield* encryptSecret(secretConfig, keyring, { orgId, id: destinationId })
			const timestamp = yield* runtime.now
			const row = {
				id: destinationId,
				orgId,
				name: Str.trim(request.name),
				type: request.type,
				enabled: request.enabled !== false,
				configJson: publicConfig,
				secretCiphertext: encryptedSecret.ciphertext,
				secretIv: encryptedSecret.iv,
				secretTag: encryptedSecret.tag,
				lastTestedAt: null,
				lastTestError: null,
				consecutiveFailures: 0,
				lastFailureAt: null,
				disabledAt: null,
				disabledReason: null,
				createdAt: timestamp,
				updatedAt: timestamp,
				createdBy: userId,
				updatedBy: userId,
			}
			const writeRows = yield* dbExecute((db) =>
				db.run(
					PG.insertInto(AlertDestinations)
						.values(row)
						.returning(() => ({ txid: currentTxid })),
				),
			)
			const txid = readTxid(writeRows)
			const document = destinationDocumentFromRow(row, publicConfig)
			return txid === undefined ? document : new AlertDestinationDocument({ ...document, txid })
		})

		const updateDestination: AlertDestinationsServiceApi["updateDestination"] = Effect.fn(
			"AlertDestinationsService.updateDestination",
		)(function* (orgId, userId, permissions, destinationId, request) {
			yield* requireAlertsPermission(permissions)
			const existing = yield* requireDestinationRow(orgId, destinationId)
			if (existing.type !== request.type) {
				return yield* makeValidationError("Destination type cannot be changed")
			}
			const hydrated = yield* delivery.hydrateDestination(existing)
			if (request.type === "webhook" && request.url != null && Str.trim(request.url).length > 0) {
				yield* validateDestinationUrl(request.url, "url")
			} else if (
				request.type === "discord" &&
				request.webhookUrl != null &&
				Str.trim(request.webhookUrl).length > 0
			) {
				yield* validateDestinationUrl(request.webhookUrl, "webhookUrl")
			} else if (
				request.type === "google-chat" &&
				request.webhookUrl != null &&
				Str.trim(request.webhookUrl).length > 0
			) {
				yield* validateGoogleChatWebhookUrl(request.webhookUrl)
			} else if (
				request.type === "microsoft-teams" &&
				request.webhookUrl != null &&
				Str.trim(request.webhookUrl).length > 0
			) {
				yield* validateTeamsWebhookUrl(request.webhookUrl)
			} else if (
				request.type === "incident-io" &&
				normalizeOptionalString(request.alertSourceConfigId) != null
			) {
				yield* validateIncidentIoAlertSourceId(request.alertSourceConfigId ?? "")
			}

			const { nextPublicConfig, nextSecretConfig } = yield* Match.value(request).pipe(
				Match.discriminatorsExhaustive("type")({
					pagerduty: (r) =>
						Effect.succeed({
							nextPublicConfig: hydrated.publicConfig,
							nextSecretConfig: {
								type: "pagerduty" as const,
								integrationKey:
									normalizeOptionalString(r.integrationKey) ??
									(hydrated.secretConfig.type === "pagerduty"
										? hydrated.secretConfig.integrationKey
										: ""),
							} satisfies DestinationSecretConfig,
						}),
					webhook: (r) =>
						Effect.succeed({
							nextPublicConfig: {
								summary:
									r.url != null && Str.trim(r.url).length > 0
										? summarizeWebhookUrl(r.url)
										: hydrated.publicConfig.summary,
								channelLabel: null,
							} satisfies DestinationPublicConfig,
							nextSecretConfig: {
								type: "webhook" as const,
								url:
									normalizeOptionalString(r.url) ??
									(hydrated.secretConfig.type === "webhook"
										? hydrated.secretConfig.url
										: ""),
								signingSecret:
									r.signingSecret === undefined
										? hydrated.secretConfig.type === "webhook"
											? hydrated.secretConfig.signingSecret
											: null
										: normalizeOptionalString(r.signingSecret),
							} satisfies DestinationSecretConfig,
						}),
					discord: (r) =>
						Effect.succeed({
							nextPublicConfig: {
								summary:
									r.webhookUrl != null && Str.trim(r.webhookUrl).length > 0
										? summarizeWebhookUrl(r.webhookUrl)
										: hydrated.publicConfig.summary,
								channelLabel: null,
							} satisfies DestinationPublicConfig,
							nextSecretConfig: {
								type: "discord" as const,
								webhookUrl:
									normalizeOptionalString(r.webhookUrl) ??
									(hydrated.secretConfig.type === "discord"
										? hydrated.secretConfig.webhookUrl
										: ""),
							} satisfies DestinationSecretConfig,
						}),
					"google-chat": (r) => {
						const nextUrl = normalizeOptionalString(r.webhookUrl)
						return Effect.succeed({
							nextPublicConfig: {
								summary:
									nextUrl != null
										? googleChatSummary(nextUrl)
										: hydrated.publicConfig.summary,
								channelLabel: null,
							} satisfies DestinationPublicConfig,
							nextSecretConfig: {
								type: "google-chat" as const,
								webhookUrl:
									nextUrl ??
									(hydrated.secretConfig.type === "google-chat"
										? hydrated.secretConfig.webhookUrl
										: ""),
							} satisfies DestinationSecretConfig,
						})
					},
					"microsoft-teams": (r) => {
						const nextUrl = normalizeOptionalString(r.webhookUrl)
						return Effect.succeed({
							nextPublicConfig: {
								summary:
									nextUrl != null ? teamsSummary(nextUrl) : hydrated.publicConfig.summary,
								channelLabel: null,
							} satisfies DestinationPublicConfig,
							nextSecretConfig: {
								type: "microsoft-teams" as const,
								webhookUrl:
									nextUrl ??
									(hydrated.secretConfig.type === "microsoft-teams"
										? hydrated.secretConfig.webhookUrl
										: ""),
							} satisfies DestinationSecretConfig,
						})
					},
					"incident-io": (r) => {
						const previous =
							hydrated.secretConfig.type === "incident-io" ? hydrated.secretConfig : null
						const nextId = normalizeOptionalString(r.alertSourceConfigId)
						const nextToken = normalizeOptionalString(r.token)
						// Each alert source has its own token, so a moved id cannot keep the old one.
						if (
							nextId !== null &&
							nextId !== previous?.alertSourceConfigId &&
							nextToken === null
						) {
							return Effect.fail(
								makeValidationError(
									"A different incident.io alert source needs its own token. Paste it too.",
								),
							)
						}
						return Effect.succeed({
							nextPublicConfig: {
								summary:
									nextId != null
										? incidentIoSummary(nextId)
										: hydrated.publicConfig.summary,
								channelLabel: nextId ?? hydrated.publicConfig.channelLabel,
							} satisfies DestinationPublicConfig,
							nextSecretConfig: {
								type: "incident-io" as const,
								alertSourceConfigId: nextId ?? previous?.alertSourceConfigId ?? "",
								token: nextToken ?? previous?.token ?? "",
							} satisfies DestinationSecretConfig,
						})
					},
					telegram: (r) => {
						const previous =
							hydrated.secretConfig.type === "telegram" ? hydrated.secretConfig : null
						const nextChatId = normalizeOptionalString(r.chatId)
						return Effect.succeed({
							nextPublicConfig: {
								summary:
									nextChatId != null
										? telegramSummary(nextChatId)
										: hydrated.publicConfig.summary,
								channelLabel: nextChatId ?? hydrated.publicConfig.channelLabel,
							} satisfies DestinationPublicConfig,
							nextSecretConfig: {
								type: "telegram" as const,
								botToken: normalizeOptionalString(r.botToken) ?? previous?.botToken ?? "",
								chatId: nextChatId ?? previous?.chatId ?? "",
							} satisfies DestinationSecretConfig,
						})
					},
					chat: (r) =>
						Effect.gen(function* () {
							const previous = hydrated.secretConfig
							if (previous.type !== "chat") {
								return yield* new AlertDestinationStoredConfigInvalidError({
									message: "Stored destination secret is not a chat destination",
									destinationId,
									component: "secret_config",
									cause: previous.type,
								})
							}
							// The workspace is fixed at creation; only the channel moves, and a moved
							// channel is checked against the workspace exactly as a new one is.
							const channelId = normalizeOptionalString(r.channelId)
							if (channelId === null || channelId === previous.channelId) {
								return {
									nextPublicConfig: hydrated.publicConfig,
									nextSecretConfig: previous satisfies DestinationSecretConfig,
								}
							}
							const channel = yield* chatAlertPoster.findChannel(
								orgId,
								previous.workspaceId,
								channelId,
							)
							return {
								nextPublicConfig: chatPublicConfig(previous.workspaceId, channel),
								nextSecretConfig: {
									type: "chat" as const,
									workspaceId: previous.workspaceId,
									channelId,
									channelName: channel.channelName,
								} satisfies DestinationSecretConfig,
							}
						}),
					linear: (r) =>
						Effect.gen(function* () {
							const teamId = normalizeOptionalString(r.teamId)
							const previous = hydrated.secretConfig
							if (
								teamId === null ||
								(previous.type === "linear" && previous.teamId === teamId)
							) {
								return {
									nextPublicConfig: hydrated.publicConfig,
									nextSecretConfig: previous satisfies DestinationSecretConfig,
								}
							}
							const team = yield* resolveLinearTeam(orgId, teamId)
							return {
								nextPublicConfig: linearPublicConfig(team),
								nextSecretConfig: linearSecretConfig(team),
							}
						}),
					email: (r) =>
						Effect.gen(function* () {
							const supplied =
								r.memberUserIds != null && r.memberUserIds.length > 0 ? r.memberUserIds : null
							if (supplied === null) {
								return {
									nextPublicConfig: hydrated.publicConfig,
									nextSecretConfig:
										hydrated.secretConfig.type === "email"
											? hydrated.secretConfig
											: emailSecretConfig([]),
								}
							}
							const members = yield* resolveEmailMembers(orgId, supplied)
							return {
								nextPublicConfig: emailPublicConfig(members),
								nextSecretConfig: emailSecretConfig(members),
							}
						}),
				}),
			)
			if (
				request.type === "pagerduty" &&
				normalizeOptionalString(request.integrationKey) != null &&
				nextSecretConfig.type === "pagerduty"
			) {
				yield* validatePagerDutyKey(nextSecretConfig.integrationKey)
			}
			if (
				request.type === "telegram" &&
				// Either half changing can invalidate the pair — a new chat the old
				// bot was never added to fails exactly like a new token would.
				(normalizeOptionalString(request.botToken) != null ||
					normalizeOptionalString(request.chatId) != null) &&
				nextSecretConfig.type === "telegram"
			) {
				yield* validateTelegramCredentials(nextSecretConfig.botToken, nextSecretConfig.chatId)
			}
			const encryptedSecret = yield* encryptSecret(nextSecretConfig, keyring, {
				orgId: existing.orgId,
				id: existing.id,
			})
			const timestamp = yield* runtime.now
			const nextName = normalizeOptionalString(request.name) ?? existing.name
			const nextEnabled = request.enabled === undefined ? existing.enabled : request.enabled
			// An edit is the fix for a destination Maple auto-disabled, so it clears
			// the failure state. Without this the counter stays at the threshold and
			// the very next terminal failure disables the destination again
			// immediately, which reads as "editing did nothing".
			const clearedFailureState = {
				consecutiveFailures: 0,
				lastFailureAt: null,
				disabledAt: null,
				disabledReason: null,
			} as const
			// Once the new team is saved, the old team's issues stop being this destination's threads.
			const linearTeamChanged =
				hydrated.secretConfig.type === "linear" &&
				nextSecretConfig.type === "linear" &&
				hydrated.secretConfig.teamId !== nextSecretConfig.teamId
			const writeRows = yield* dbExecute((db) =>
				db.transaction(
					Effect.gen(function* () {
						const rows = yield* db.run(
							PG.update(AlertDestinations)
								.set({
									name: nextName,
									enabled: nextEnabled,
									configJson: nextPublicConfig,
									secretCiphertext: encryptedSecret.ciphertext,
									secretIv: encryptedSecret.iv,
									secretTag: encryptedSecret.tag,
									...clearedFailureState,
									updatedAt: timestamp,
									updatedBy: userId,
								})
								.where(($) => [$.orgId.eq(orgId), $.id.eq(destinationId)])
								.returning(() => ({ txid: currentTxid })),
						)
						if (linearTeamChanged) {
							yield* db.run(
								PG.deleteFrom(AlertLinearIssues).where(($) => [
									$.orgId.eq(orgId),
									$.destinationId.eq(destinationId),
								]),
							)
						}
						return rows
					}),
				),
			)
			const txid = readTxid(writeRows)
			const document = yield* rowToDestinationDocument(
				{
					...existing,
					name: nextName,
					enabled: nextEnabled,
					configJson: nextPublicConfig,
					secretCiphertext: encryptedSecret.ciphertext,
					secretIv: encryptedSecret.iv,
					secretTag: encryptedSecret.tag,
					...clearedFailureState,
					updatedAt: timestamp,
					updatedBy: userId,
				},
				nextPublicConfig,
			)
			return txid === undefined ? document : new AlertDestinationDocument({ ...document, txid })
		})

		const deleteDestination: AlertDestinationsServiceApi["deleteDestination"] = Effect.fn(
			"AlertDestinationsService.deleteDestination",
		)(function* (orgId, permissions, destinationId) {
			yield* requireAlertsPermission(permissions)
			yield* requireDestinationRow(orgId, destinationId)
			const dependentRules = yield* dbExecute((db) =>
				db.run(
					PG.from(AlertRules)
						.select(($) => ({
							id: $.id,
							name: $.name,
							// Read as untyped jsonb: a corrupt stored value must reach
							// decodeStoredAlertRuleDestinationIds, not fail the row codec.
							destinationIdsJson: PG.undecoded($.destinationIdsJson),
						}))
						.where(($) => [$.orgId.eq(orgId)]),
				),
			)
			const decodedRules = yield* Effect.forEach(dependentRules, (row) =>
				decodeStoredAlertRuleDestinationIds(row.id, row.destinationIdsJson).pipe(
					Effect.map((destinationIds) => ({ row, destinationIds })),
				),
			)
			const referencedByRules = Arr.filter(decodedRules, ({ destinationIds }) =>
				destinationIds.includes(destinationId),
			)
			if (referencedByRules.length > 0) {
				const ruleIds = Arr.map(referencedByRules, ({ row }) => decodeAlertRuleIdSync(row.id))
				const ruleNames = Arr.map(referencedByRules, ({ row }) => row.name)
				return yield* new AlertDestinationInUseError({
					message: `Destination is still used by alert rules: ${Arr.join(ruleNames, ", ")}`,
					destinationId,
					ruleIds,
					ruleNames,
				})
			}
			// The scan above is the rich-message UX path; this transaction is the
			// correctness gate. Rule writes validate destinations under the same
			// per-org advisory lock, so re-checking references inside it closes the
			// race where a rule commits a reference between our scan and the delete.
			const deleteResult = yield* dbExecute((db) =>
				db.transaction(
					Effect.gen(function* () {
						yield* db.execute(Orm.sql`select pg_advisory_xact_lock(hashtext(${orgId}))`)
						const stillReferenced = yield* db.run(
							PG.from(AlertRules)
								.select("id", "name")
								.where(($) => [
									$.orgId.eq(orgId),
									PG.sql
										.cond`${$.destinationIdsJson} @> ${encodeJson([destinationId])}::jsonb`,
								]),
						)
						if (stillReferenced.length > 0) {
							return { referencedBy: stillReferenced, chainNames: [], deleted: [] }
						}
						// Chain writes validate their step destinations under the same lock.
						const chains = yield* db.run(
							PG.from(EscalationChains)
								.select("name")
								.where(($) => [
									$.orgId.eq(orgId),
									PG.sql.cond`${$.stepsJson} @> ${encodeJson([
										{ targets: [{ type: "destination", destinationId }] },
									])}::jsonb`,
								]),
						)
						// A running escalation pages from its own snapshot, so a chain edited or deleted since
						// can still name the destination until the run ends.
						const runs = yield* db.run(
							PG.from(AlertEscalationRuns)
								.select("chainName")
								.where(($) => [
									$.orgId.eq(orgId),
									$.status.in_("active", "acknowledged"),
									PG.sql.cond`${$.stepsJson} @> ${encodeJson([
										{ targets: [{ type: "destination", destinationId }] },
									])}::jsonb`,
								]),
						)
						const usedBy = Arr.dedupe([
							...Arr.map(chains, (chain) => chain.name),
							...Arr.map(runs, (run) => `${run.chainName} (escalating an open incident)`),
						])
						if (usedBy.length > 0) {
							return { referencedBy: [], chainNames: usedBy, deleted: [] }
						}
						const deleted = yield* db.run(
							PG.deleteFrom(AlertDestinations)
								.where(($) => [$.orgId.eq(orgId), $.id.eq(destinationId)])
								.returning(() => ({ txid: currentTxid })),
						)
						return { referencedBy: [], chainNames: [], deleted }
					}),
				),
			)
			if (deleteResult.chainNames.length > 0) {
				return yield* new AlertDestinationInUseError({
					message: `Destination is still used by escalation chains: ${Arr.join(deleteResult.chainNames, ", ")}`,
					destinationId,
					ruleIds: [],
					ruleNames: [],
				})
			}
			if (deleteResult.referencedBy.length > 0) {
				return yield* new AlertDestinationInUseError({
					message: `Destination is still used by alert rules: ${Arr.join(
						Arr.map(deleteResult.referencedBy, (rule) => rule.name),
						", ",
					)}`,
					destinationId,
					ruleIds: Arr.map(deleteResult.referencedBy, (rule) => decodeAlertRuleIdSync(rule.id)),
					ruleNames: Arr.map(deleteResult.referencedBy, (rule) => rule.name),
				})
			}
			const txid = readTxid(deleteResult.deleted)
			return new AlertDestinationDeleteResponse({
				id: destinationId,
				...(txid !== undefined ? { txid } : undefined),
			})
		})

		const testDestination: AlertDestinationsServiceApi["testDestination"] = Effect.fn(
			"AlertDestinationsService.testDestination",
		)(function* (orgId, _userId, permissions, destinationId) {
			yield* requireAlertsPermission(permissions)
			const row = yield* requireDestinationRow(orgId, destinationId)
			const sent = yield* delivery
				.sendImmediateNotification(row, {
					// One key per press: a provider deduping on it would swallow a repeated test.
					deliveryKey: `${orgId}:${destinationId}:test:${runtime.makeUuid()}`,
					ruleId: decodeAlertRuleIdSync(runtime.makeUuid()),
					ruleName: "Test alert",
					groupKey: null,
					signalType: "throughput",
					severity: "warning",
					comparator: "lt",
					threshold: 1,
					thresholdUpper: null,
					windowMinutes: 5,
					eventType: "test",
					incidentId: null,
					incidentStatus: "resolved",
					dedupeKey: `${orgId}:${destinationId}:test`,
					value: 0,
					sampleCount: 0,
					linkUrl: delivery.composeLinkUrl(null),
					sentAtMs: yield* runtime.now,
				})
				.pipe(
					Effect.tapError((error) =>
						markDestinationTest(
							orgId,
							destinationId,
							error instanceof Error ? error.message : "Destination test failed",
						),
					),
				)
			yield* markDestinationTest(orgId, destinationId, null)
			return new AlertDestinationTestResponse({
				success: true,
				// A Linear test opens no issue, and a chat workspace with alerts off posts nothing:
				// either way "sent" would be untrue, so the transport's own words are the answer.
				message:
					row.type === "linear" || (row.type === "chat" && sent.providerReference === null)
						? sent.providerMessage
						: "Test notification sent",
			})
		})

		return {
			listDestinations,
			createDestination,
			updateDestination,
			deleteDestination,
			listTelegramChats,
			testDestination,
		} satisfies AlertDestinationsServiceApi
	}),
}) {
	static readonly layer = Layer.effect(this, this.make).pipe(
		Layer.provide(ChatAlertPoster.layer),
		Layer.provide(
			Layer.mergeAll(
				EmailService.layer,
				LinearOAuthService.layer,
				LinearIssueTracker.layer,
				OrgMembersService.layer,
				OrgProductService.layer,
			),
		),
	)
}
