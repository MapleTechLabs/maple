import {
	type AlertDestinationCreateRequest,
	type AlertDestinationUpdateRequest,
	type AlertDestinationDocument,
	AlertDestinationStoredConfigInvalidError,
	AlertValidationError,
	type ChatWorkspaceId as ChatWorkspaceIdType,
	type OrgId,
	type UserId,
	parseGoogleChatWebhookUrl,
	isIncidentIoAlertSourceId,
	parseTeamsWorkflowWebhookUrl,
	TEAMS_WEBHOOK_URL_PROBLEM_MESSAGES,
	teamsWebhookUrlProblem,
} from "@maple/domain/http"
import { Number as Num, Effect, Match, Option, Array as Arr, String as Str } from "effect"
import { validateExternalUrl } from "@maple/safe-fetch"
import type { LinearOAuthServiceApi, LinearTeam } from "@maple/backend-integrations/oauth/LinearOAuthService"
import type { OrgMembersServiceApi } from "@maple/backend-core/org/OrgMembersService"
import type { ChatChannelChoice, ChatAlertPosterApi } from "./ChatAlertPoster"
import type {
	DestinationPublicConfig,
	DestinationSecretConfig,
	HydratedDestination,
} from "./AlertDestinationHydration"
const normalizeOptionalString = (value: string | null | undefined) => {
	const trimmed = value == null ? undefined : Str.trim(value)
	return trimmed && trimmed.length > 0 ? trimmed : null
}

export const makeValidationError = (message: string, details: ReadonlyArray<string> = [], cause?: unknown) =>
	new AlertValidationError({ message, details, ...(!(cause === undefined) ? { cause } : undefined) })

const validateDestinationUrl = (rawUrl: string, field: string): Effect.Effect<string, AlertValidationError> =>
	validateExternalUrl(rawUrl).pipe(
		Effect.as(Str.trim(rawUrl)),
		Effect.mapError((error) => makeValidationError(`${field}: ${error.message}`, [], error)),
	)

type EmailSecretConfig = Extract<DestinationSecretConfig, { readonly type: "email" }>
export type EmailDestinationMember = EmailSecretConfig["members"][number]

const summarizeMembers = (members: ReadonlyArray<EmailDestinationMember>): string => {
	const first = members[0]
	if (first === undefined) return "Email"
	const label = first.name ?? first.email
	return members.length === 1 ? label : `${label} +${Num.decrement(members.length)} more`
}

export const emailPublicConfig = (
	members: ReadonlyArray<EmailDestinationMember>,
	existing?: DestinationPublicConfig,
): DestinationPublicConfig => ({
	...existing,
	summary: summarizeMembers(members),
	channelLabel: members[0]?.email ?? null,
	memberUserIds: Arr.map(members, (member) => member.userId),
})

export const emailSecretConfig = (members: ReadonlyArray<EmailDestinationMember>): EmailSecretConfig => ({
	type: "email",
	members: Arr.map(members, (member) => ({
		userId: member.userId,
		email: member.email,
		...Option.match(Option.fromUndefinedOr(member.name), {
			onNone: () => undefined,
			onSome: (name) => ({ name }),
		}),
	})),
})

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

const summarizeWebhookUrl = (url: string) =>
	Option.match(Option.liftThrowable(() => new URL(url))(), {
		onNone: () => "Webhook endpoint",
		onSome: (parsed) => `POST ${parsed.host}`,
	})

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

interface DestinationLookups {
	readonly resolveMembers: OrgMembersServiceApi["resolveMembers"]
	readonly getTeam: LinearOAuthServiceApi["getTeam"]
	readonly findChannel: ChatAlertPosterApi["findChannel"]
	readonly validatePagerDutyKey: (key: string) => Effect.Effect<void, AlertValidationError>
	readonly validateTelegramCredentials: (
		token: string,
		chatId: string,
	) => Effect.Effect<void, AlertValidationError>
}

export const makeAlertDestinationConfig = ({
	resolveMembers,
	getTeam,
	findChannel,
	validatePagerDutyKey,
	validateTelegramCredentials,
}: DestinationLookups) => {
	const resolveEmailMembers = (orgId: OrgId, memberUserIds: ReadonlyArray<UserId>) =>
		resolveMembers(orgId, memberUserIds).pipe(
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
		const team = yield* getTeam(orgId, teamId)
		if (team === null) {
			return yield* makeValidationError("That team is not in the connected Linear workspace")
		}
		return team
	})

	const create = Effect.fn("AlertDestinationConfig.create")(function* (
		orgId: OrgId,
		request: AlertDestinationCreateRequest,
	) {
		if (request.type === "webhook") yield* validateDestinationUrl(request.url, "url")
		else if (request.type === "discord") {
			yield* validateDestinationUrl(request.webhookUrl, "webhookUrl")
		} else if (request.type === "google-chat") yield* validateGoogleChatWebhookUrl(request.webhookUrl)
		else if (request.type === "microsoft-teams") yield* validateTeamsWebhookUrl(request.webhookUrl)
		else if (request.type === "incident-io") {
			yield* validateIncidentIoAlertSourceId(request.alertSourceConfigId)
		}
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
			const channel = yield* findChannel(orgId, request.workspaceId, channelId)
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

		return { publicConfig, secretConfig }
	})
	const update = Effect.fn("AlertDestinationConfig.update")(function* (
		orgId: OrgId,
		destinationId: AlertDestinationDocument["id"],
		request: AlertDestinationUpdateRequest,
		hydrated: HydratedDestination,
	) {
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
								(hydrated.secretConfig.type === "webhook" ? hydrated.secretConfig.url : ""),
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
								nextUrl != null ? googleChatSummary(nextUrl) : hydrated.publicConfig.summary,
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
							summary: nextUrl != null ? teamsSummary(nextUrl) : hydrated.publicConfig.summary,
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
					if (nextId !== null && nextId !== previous?.alertSourceConfigId && nextToken === null) {
						return Effect.fail(
							makeValidationError(
								"A different incident.io alert source needs its own token. Paste it too.",
							),
						)
					}
					return Effect.succeed({
						nextPublicConfig: {
							summary:
								nextId != null ? incidentIoSummary(nextId) : hydrated.publicConfig.summary,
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
					const previous = hydrated.secretConfig.type === "telegram" ? hydrated.secretConfig : null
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
						const channel = yield* findChannel(orgId, previous.workspaceId, channelId)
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
						if (teamId === null || (previous.type === "linear" && previous.teamId === teamId)) {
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
		// Once the new team is saved, the old team's issues stop being this destination's threads.
		const linearTeamChanged =
			hydrated.secretConfig.type === "linear" &&
			nextSecretConfig.type === "linear" &&
			hydrated.secretConfig.teamId !== nextSecretConfig.teamId

		return { nextPublicConfig, nextSecretConfig, linearTeamChanged }
	})
	return { create, update }
}
