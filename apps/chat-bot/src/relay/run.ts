/**
 * The heavy half of the relay object: the ports an inbound event is handled against, and the
 * Effect runtime it runs in.
 *
 * Imported dynamically by `ConnectorRelay`, for the same reason `ChatSession` imports its turn
 * runner that way — everything below reaches the connector registry, the agent's wire contract and
 * the database, and none of it belongs on the path Cloudflare evaluates when it validates the
 * uploaded script.
 */
import type { ChatConnector, ConnectorCredentials, InboundEvent } from "@maple/chat-platform"
import { connectors } from "@maple/chat-platform/connectors"
import type { ChatConnectorId, OrgId } from "@maple/primitives"
import { AlertIncidentAckSource } from "@maple/domain/http/alerts"
import { AlertIncidentId } from "@maple/primitives"
import type { IntegrationsPersistenceError } from "@maple/domain/http/integrations"
import { AlertIncidentAckService } from "@maple/backend/services/alerts/AlertIncidentAckService"
import { AlertChatCardService } from "@maple/backend/services/alerts/AlertChatCardService"
import { runtimeTelemetry } from "@maple/infra/worker-telemetry"
import { ChatSessions, type ChatSessionsApi } from "@maple/backend/platform/bindings"
import { type ChatSessionNamespace, chatSessionsLayerIfBound } from "@maple/backend/platform/chat-sessions"
import { envPorts } from "@maple/backend/platform/env-ports"
import { Cause, Config, Effect, Layer, Option, Redacted, Schema, Array as Arr } from "effect"
import { FetchHttpClient, HttpClient } from "effect/http"
import { summarizeCause } from "@maple/backend/platform/describe-cause"
import { parseSecretKeyring, type SecretKeyring } from "@maple/backend/platform/SecretBox"
import { chatChartImageUrl } from "@maple/backend/services/chat/chat-chart"
import { Database } from "@maple/backend/platform/DatabaseLive"
import { DatabasePgLive } from "@maple/backend/platform/DatabasePgLive"
import { layerMapleDbConnection } from "@maple/backend/platform/pg-connection-source"
import { withPgConnectionScope } from "@maple/backend/platform/pg-connection-scope"
import { resolveChatIdentity } from "@maple/backend/services/integrations/chat-identity-rows"
import { ChatWorkspaceRows } from "@maple/backend/services/integrations/chat-workspace-rows"
import { optionalSecret, optionalSetting, resolveConnectorConfig } from "../config.ts"
import { decodeRelayTurnCheckpoint, settleRelayedTurn, type SettleOutcome } from "./settle.ts"
import {
	relayWithWorkspace,
	withWorkspace,
	WorkspaceLookupFailed,
	type RelayAlertAckOutcome,
	type RelayPorts,
	type ResolvedWorkspace,
} from "./turn.ts"
import { CHAT_ANTICIPATED_ERROR_IDENTIFIERS } from "@maple/chat-platform/anticipated"

/**
 * This Worker's own SDK instance, at module scope so its buffers are the isolate's.
 *
 * The relay runs under the object's `waitUntil`, outside any request the bridge built telemetry
 * for, so the spans a turn produces are exported from here or not at all — and flushed when the
 * event is done, because nothing else closes a scope around it.
 */
const telemetry = runtimeTelemetry({
	serviceName: "maple-chat-bot",
	anticipatedErrorIdentifiers: CHAT_ANTICIPATED_ERROR_IDENTIFIERS,
})

const APP_BASE_URL_FALLBACK = "https://app.maple.dev"

/**
 * The Worker settings a relayed event reads, through the env's `ConfigProvider` (`envPorts`).
 * Blank counts as absent, the way connector config is read; the two keys stay `Redacted`.
 */
const relaySettings = Config.all({
	appBaseUrl: optionalSetting("MAPLE_APP_BASE_URL").pipe(
		Config.map(Option.getOrElse(() => APP_BASE_URL_FALLBACK)),
	),
	shareTokenHmacKey: optionalSecret("MAPLE_SHARE_TOKEN_HMAC_KEY"),
	credentialKey: optionalSecret("MAPLE_INGEST_KEY_ENCRYPTION_KEY"),
	credentialDecryptionKeys: optionalSecret("MAPLE_INGEST_KEY_DECRYPTION_KEYS"),
})

type RelaySettings = Config.Success<typeof relaySettings>

/** The credential keys are set on this deployment but do not parse into a usable keyring. */
class CredentialKeyUnusable extends Schema.TaggedError<CredentialKeyUnusable>()(
	"@maple/chat-bot/CredentialKeyUnusable",
	{ message: Schema.String },
) {}

/**
 * The keyring a connector's per-workspace credential opens with, or `null` where this deployment
 * binds no primary key.
 *
 * Optional because most of this Worker does not need it: a connector whose credential is one
 * deployment-wide secret stores nothing to open, and a stage without the key runs those normally.
 * A workspace that DID store one then fails its lookup rather than resolving without its token —
 * see `chat-workspace-rows.ts`.
 */
const credentialKeyring = (settings: RelaySettings): Effect.Effect<SecretKeyring | null> =>
	parseSecretKeyring(
		{
			primary: Option.match(settings.credentialKey, { onNone: () => "", onSome: Redacted.value }),
			decryptOnly: Option.map(settings.credentialDecryptionKeys, Redacted.value),
		},
		(message) => new CredentialKeyUnusable({ message }),
	).pipe(
		// Absent is the ordinary case on a stage running no connector that stores a credential, so
		// it is not an error — but a key that IS set and unusable is a deployment mistake that
		// would otherwise surface only as an unreadable workspace on every mention, reason nowhere.
		Effect.tapError((error) =>
			Option.isNone(settings.credentialKey)
				? Effect.void
				: Effect.logError("Chat workspace credential key is unusable").pipe(
						Effect.annotateLogs({ "error.type": error._tag, "error.message": error.message }),
					),
		),
		Effect.orElseSucceed(() => null),
	)

export interface RelayHost {
	readonly env: Record<string, unknown>
	/** maple-ai's `ChatSession` namespace; absent, a mention has no agent to reach. */
	readonly chatSessions?: ChatSessionNamespace | undefined
	/** Whether this conversation has already been told that its workspace is not linked. */
	readonly announceUnlinked: Effect.Effect<boolean>
	/** The relay object's own record of the conversations the bot opened — see `ConnectorRelay`. */
	readonly ownsConversation: RelayPorts["ownsConversation"]
	readonly rememberConversation: RelayPorts["rememberConversation"]
	/** The relay object's checkpoint of the turn it is rendering — see `./settle.ts`. */
	readonly recordTurn: RelayPorts["recordTurn"]
	/** The relay object's release of a turn it stopped following, checkpoint kept. */
	readonly handOffTurn: RelayPorts["handOffTurn"]
}

/**
 * One Postgres connection per inbound event, opened lazily and released as soon as the row is
 * read — well before the turn it starts has finished streaming. Sockets are bound to the
 * invocation that opened them, and a relayed turn outlives every statement it makes.
 */
const withDatabase = <A, E>(env: Record<string, unknown>, program: Effect.Effect<A, E, Database>) =>
	withPgConnectionScope(program).pipe(
		// The connection's lifetime IS this scope — it is released with the lookup, not with the
		// turn the lookup starts.
		// oxlint-disable-next-line effecttsgo/strict-effect-provide
		Effect.provide(Layer.provideMerge(DatabasePgLive, layerMapleDbConnection(env))),
	)

/**
 * Logged where the cause is, and re-raised as the relay's own failure: what the relay must not do
 * is mistake a database it could not read for a workspace nobody linked.
 */
const lookupFailed =
	(connectorId: ChatConnectorId, message: string) =>
	<A>(effect: Effect.Effect<A, IntegrationsPersistenceError>) =>
		effect.pipe(
			Effect.catchCause((cause) =>
				// Interrupts stay interrupts: a relay cut short mid-lookup has nobody to answer, and
				// reporting "the workspace could not be read" into the channel would be a lie told by
				// a fiber that should already have stopped.
				Cause.hasInterruptsOnly(cause)
					? Effect.interrupt
					: Effect.logError("Chat workspace could not be resolved").pipe(
							Effect.annotateLogs({ "error.type": summarizeCause(cause) }),
							Effect.andThen(
								Effect.fail(new WorkspaceLookupFailed({ connector: connectorId, message })),
							),
						),
			),
		)

/**
 * The workspace this event belongs to: which org, which Maple user the person behind the event
 * linked, and the credential the connector posts with — in ONE connection.
 *
 * Sequential rather than parallel because the second question needs the first one's answer: a link
 * is per org, and the org is what the workspace names.
 *
 * The credential rides along because it comes out of the same row, and reading that row twice —
 * once to answer the relay and once to build the transport — would be two Postgres connections for
 * one mention.
 */
const lookupWorkspace = (
	host: RelayHost,
	settings: RelaySettings,
	connector: ChatConnector<HttpClient.HttpClient | ConnectorCredentials>,
	connectorId: ChatConnectorId,
	workspaceId: string,
	externalUserId: string | undefined,
) =>
	Effect.flatMap(credentialKeyring(settings), (keyring) =>
		withDatabase(
			host.env,
			Effect.gen(function* () {
				const workspaces = yield* ChatWorkspaceRows.make
				const workspace = yield* workspaces.resolve(connectorId, workspaceId, keyring)
				if (Option.isNone(workspace)) return Option.none<ResolvedWorkspace>()
				const credentials = workspace.value.credentials
				// Nothing to link with, or nobody asked: one query.
				if (externalUserId === undefined || connector.identity === undefined) {
					return Option.some<ResolvedWorkspace>({
						relay: {
							orgId: workspace.value.orgId,
							assistantEnabled: workspace.value.assistantEnabled,
						},
						credentials,
					})
				}
				const database = yield* Database
				const identity = yield* resolveChatIdentity(
					database,
					workspace.value.orgId,
					connectorId,
					externalUserId,
				)
				return Option.some<ResolvedWorkspace>({
					relay: {
						orgId: workspace.value.orgId,
						assistantEnabled: workspace.value.assistantEnabled,
						...(Option.isNone(identity) ? undefined : { linkedUserId: identity.value.userId }),
					},
					credentials,
				})
			}),
		).pipe(lookupFailed(connectorId, "The chat workspace could not be read")),
	)

const decodeAckSource = Schema.decodeUnknownOption(AlertIncidentAckSource)
const decodeIncidentId = Schema.decodeUnknownOption(AlertIncidentId)

/**
 * An alert card's ack click, in one connection: the ack (which also queues the PagerDuty
 * acknowledgement), then the card redrawn with its new state. Every failure is an outcome.
 */
const alertAck =
	(host: Pick<RelayHost, "env">): RelayPorts["alertAck"] =>
	(request) => {
		const source = decodeAckSource(request.connector)
		const incidentId = decodeIncidentId(request.incidentId)
		if (Option.isNone(source)) return Effect.succeed<RelayAlertAckOutcome>({ kind: "unavailable" })
		if (Option.isNone(incidentId)) return Effect.succeed<RelayAlertAckOutcome>({ kind: "not_found" })
		return withDatabase(
			host.env,
			Effect.gen(function* () {
				const acks = yield* AlertIncidentAckService
				const cards = yield* AlertChatCardService
				const actor = { userId: request.userId, name: request.displayName, source: source.value }
				const change =
					request.action === "acknowledge"
						? acks.acknowledge(request.orgId, incidentId.value, actor)
						: acks.unacknowledge(request.orgId, incidentId.value, actor)
				const applied = yield* change.pipe(
					Effect.as<"applied" | "resolved" | "not_found">("applied"),
					Effect.catchTags({
						"@maple/http/errors/AlertIncidentNotFoundError": () =>
							Effect.succeed("not_found" as const),
						"@maple/http/errors/AlertIncidentResolvedError": () =>
							Effect.succeed("resolved" as const),
					}),
				)
				if (applied === "not_found") return { kind: "not_found" } satisfies RelayAlertAckOutcome
				// The ack stands even when the card cannot be redrawn; the clicker is told instead.
				const card = yield* cards
					.cardForMessage(request.orgId, incidentId.value, request.messageId)
					.pipe(
						Effect.tapError((error) =>
							Effect.logWarning("An alert card could not be rebuilt").pipe(
								Effect.annotateLogs({ "error.type": error._tag }),
							),
						),
						Effect.orElseSucceed(() => Option.none()),
					)
				return { kind: applied, card } satisfies RelayAlertAckOutcome
			}).pipe(
				// Built per event: the services hold the event's own connection.
				Effect.provide([AlertIncidentAckService.layer, AlertChatCardService.layer]),
			),
		).pipe(
			Effect.catchCause((cause) =>
				Cause.hasInterruptsOnly(cause)
					? Effect.interrupt
					: Effect.logError("An alert acknowledgement from chat failed").pipe(
							Effect.annotateLogs({ "error.type": summarizeCause(cause) }),
							Effect.as<RelayAlertAckOutcome>({ kind: "unavailable" }),
						),
			),
		)
	}

/** What a relayed event reads from the graph rather than the object: settings and the chat-session port. */
interface RelayEnvironment {
	readonly settings: RelaySettings
	readonly chatSessions: Option.Option<ChatSessionsApi>
}

const relayEnvironment: Effect.Effect<RelayEnvironment> = Effect.gen(function* () {
	return {
		// oxlint-disable-next-line maple/no-effect-or-die -- every setting recovers its own ConfigError (`optionalSetting`), so this cannot fail.
		settings: yield* Effect.orDie(relaySettings),
		chatSessions: yield* Effect.serviceOption(ChatSessions),
	}
})

const ports = (
	host: RelayHost,
	{ settings, chatSessions }: RelayEnvironment,
	connector: ChatConnector<HttpClient.HttpClient | ConnectorCredentials>,
	resolveWorkspace: RelayPorts["resolveWorkspace"],
): RelayPorts<HttpClient.HttpClient | ConnectorCredentials> => ({
	outbound: connector.outbound,
	supportsIdentity: connector.identity !== undefined,
	resolveWorkspace,
	forgetWorkspace: (connectorId, workspaceId) =>
		withDatabase(
			host.env,
			Effect.flatMap(ChatWorkspaceRows.make, (workspaces) =>
				workspaces.forget(connectorId, workspaceId),
			),
		).pipe(
			Effect.flatMap((forgotten) =>
				forgotten
					? Effect.logInfo("Chat workspace unlinked after the bot was removed").pipe(
							Effect.annotateLogs({ "maple.chat.connector": connectorId }),
						)
					: Effect.void,
			),
			Effect.catchCause((cause) =>
				Effect.logError("Chat workspace could not be unlinked").pipe(
					Effect.annotateLogs({ "error.type": summarizeCause(cause) }),
				),
			),
		),
	chatSession: (sessionId) =>
		Option.getOrUndefined(Option.map(chatSessions, (sessions) => sessions.session(sessionId))),
	appBaseUrl: settings.appBaseUrl,
	chartImageUrl: (orgId: OrgId, ref) =>
		chatChartImageUrl({
			appBaseUrl: settings.appBaseUrl,
			hmacKey: Option.match(settings.shareTokenHmacKey, { onNone: () => null, onSome: Redacted.value }),
			orgId,
			sessionId: ref.sessionId,
			messageId: ref.messageId,
			chartIndex: ref.chartIndex,
		}),
	announceUnlinked: host.announceUnlinked,
	ownsConversation: host.ownsConversation,
	rememberConversation: host.rememberConversation,
	recordTurn: host.recordTurn,
	handOffTurn: host.handOffTurn,
	alertAck: alertAck(host),
})

/**
 * Handle one inbound event to completion.
 *
 * A connector this build does not carry, or one whose configuration was removed under a live
 * connection, is dropped here: the event cannot be answered on a platform there is no credential
 * for, and the trigger already says so once per isolate.
 */
export const runInboundEvent = (host: RelayHost, event: InboundEvent): Effect.Effect<void> => {
	const found = Arr.findFirst(connectors, (candidate) => candidate.id === event.connector)
	if (Option.isNone(found)) return Effect.void
	const connector = found.value

	return Effect.gen(function* () {
		const config = yield* resolveConnectorConfig(connector)
		if (config._tag === "missing") return
		const environment = yield* relayEnvironment
		yield* relayWithWorkspace(
			event,
			config.config,
			lookupWorkspace(
				host,
				environment.settings,
				connector,
				event.connector,
				event.workspaceId,
				// The person behind the event: who clicked, or who asked. A connector without an
				// `identity` half skips the second query anyway.
				event.type === "action"
					? event.actor.id
					: event.type === "message"
						? event.author.id
						: undefined,
			),
			(resolveWorkspace) => ports(host, environment, connector, resolveWorkspace),
		)
	}).pipe(inRuntime(host))
}

/** This Worker's runtime for an event's or a settle's Effect, and the flush that exports its spans. */
const inRuntime =
	({ env, chatSessions }: Pick<RelayHost, "env" | "chatSessions">) =>
	<A>(program: Effect.Effect<A, never, HttpClient.HttpClient>) =>
		program.pipe(
			Effect.provide([
				FetchHttpClient.layer,
				envPorts(env),
				chatSessionsLayerIfBound(chatSessions, env),
				telemetry.layer,
			]),
			// On the fiber rather than in a `finally`: the flush is what exports this event's spans,
			// so it belongs to the same interruption and failure handling they do.
			Effect.ensuring(Effect.promise(() => telemetry.flush(env).catch(() => undefined))),
		)

/**
 * Settle a turn an evicted activation was relaying, through the same connector, config and lazy
 * workspace read a new event gets. The conversation ports only a new message asks are inert.
 */
export const settleInboundTurn = (
	host: Pick<RelayHost, "env" | "chatSessions" | "recordTurn">,
	stored: unknown,
): Effect.Effect<SettleOutcome> => {
	const checkpoint = decodeRelayTurnCheckpoint(stored)
	const connector = Option.flatMap(checkpoint, (turn) =>
		Arr.findFirst(connectors, (candidate) => candidate.id === turn.connector),
	)
	const relayHost: RelayHost = {
		...host,
		announceUnlinked: Effect.succeed(false),
		ownsConversation: () => Effect.succeed(false),
		rememberConversation: () => Effect.void,
		// A settle renders from a finished log, so it never outlives its timeout to hand anything off.
		handOffTurn: () => Effect.void,
	}
	return Effect.gen(function* () {
		const config = Option.isNone(connector) ? undefined : yield* resolveConnectorConfig(connector.value)
		if (Option.isNone(checkpoint) || Option.isNone(connector) || config?._tag !== "ready") {
			yield* Effect.logWarning("A turn checkpoint this build cannot settle was dropped")
			return "done" satisfies SettleOutcome
		}
		const environment = yield* relayEnvironment
		const { target } = checkpoint.value
		return yield* withWorkspace(
			config.config,
			lookupWorkspace(
				relayHost,
				environment.settings,
				connector.value,
				checkpoint.value.connector,
				target.workspaceId,
				undefined,
			),
			(resolveWorkspace) => ports(relayHost, environment, connector.value, resolveWorkspace),
			(settlePorts) => settleRelayedTurn(checkpoint.value, settlePorts),
		)
	}).pipe(inRuntime(host))
}
