import * as PG from "@maple-dev/effect-orm/postgres"
import { type ChatBlock, chatConnectorId, type ChatOutboundError, splitBlocks } from "@maple/chat-platform"
import { ChatWorkspaces } from "@maple/db/tables"
import { OrgId } from "@maple/domain/http"
import { Context, Effect, Option, Schema, Array as Arr } from "effect"
import { HttpClient } from "effect/http"
import { secretKeyringFromEnv } from "@maple/backend-platform/SecretBox"
import { Database } from "@maple/backend-platform/DatabaseLive"
import { Env } from "@maple/backend-platform/Env"
import { readCancellationReviewConfig } from "./config"
import {
	ChatConnectorRegistry,
	chatOutboundTransport,
	loadOwnedChatWorkspace,
	missingOutboundConfig,
	type OwnedChatWorkspace,
} from "@maple/backend-integrations/chat-outbound"
import { SupportSlackClient } from "@/services/support/SupportSlackClient"
import type { SupportChannelUnavailableError } from "@maple/domain/support-channel"
import { buildCancellationChatBlocks } from "./chat-message"
import { buildCancellationPageBlock } from "./chat-page"
import { type CancellationReport } from "./report"
import { buildCancellationMessage } from "./slack-message"

/** Maple's own org links its Hazel workspace through this connector. */
const HAZEL_CONNECTOR_ID = chatConnectorId("hazel")

/** The channel in Maple's own Hazel workspace that reports go to. */
interface HazelDestination {
	readonly workspace: OwnedChatWorkspace
	readonly channelId: string
}

/** Somewhere the report goes; `post` is true once it is out, false when refused for good. */
interface Destination {
	readonly name: "Slack" | "Hazel"
	readonly postedAttribute: "maple.cancellation.slack_posted" | "maple.cancellation.hazel_posted"
	readonly post: (
		report: CancellationReport,
	) => Effect.Effect<boolean, Schema.SchemaError | SupportChannelUnavailableError | ChatOutboundError>
}

const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))

const make = Effect.gen(function* () {
	const env = yield* Env
	const reviewConfig = yield* readCancellationReviewConfig
	const database = yield* Database
	const slack = yield* SupportSlackClient
	const httpClient = yield* HttpClient.HttpClient
	const chatConnectors = yield* ChatConnectorRegistry
	// An Option rather than failing the layer: a bad key costs only the Hazel report, and the
	// services that seal chat credentials refuse to boot on one first.
	const keyring = yield* secretKeyringFromEnv(env, (message) => message).pipe(Effect.option)

	/**
	 * Maple's own Hazel workspace and the channel reports go to, when the deployment names a
	 * channel, Maple's org has linked a Hazel workspace and this deployment can post through it.
	 * Anything short of that leaves Hazel out with a warning; only an unanswered lookup retries.
	 */
	const findHazel = Effect.gen(function* () {
		const channelId = reviewConfig.MAPLE_CANCELLATION_HAZEL_CHANNEL_ID
		if (Option.isNone(channelId)) return null
		const ownOrgId = Option.flatMap(env.MAPLE_INTERNAL_ORG_ID, Schema.decodeUnknownOption(OrgId))
		if (Option.isNone(ownOrgId) || Option.isNone(keyring)) {
			yield* Effect.logWarning(
				"cancellation reviews have a Hazel channel but no MAPLE_INTERNAL_ORG_ID or usable encryption key; nothing is posted to Hazel",
			)
			return null
		}
		const [linked] = yield* database.execute((db) =>
			db.run(
				PG.from(ChatWorkspaces)
					.select("id")
					.where(($) => [$.orgId.eq(ownOrgId.value), $.connector.eq(HAZEL_CONNECTOR_ID)])
					.orderBy(($) => [[$.createdAt, "asc"]])
					.limit(1),
			),
		)
		const workspace =
			linked === undefined
				? Option.none<OwnedChatWorkspace>()
				: yield* loadOwnedChatWorkspace(
						database,
						chatConnectors,
						ownOrgId.value,
						linked.id,
						keyring.value,
					)
		if (Option.isNone(workspace)) {
			yield* Effect.logWarning(
				"cancellation reviews have a Hazel channel but Maple's org has no Hazel workspace linked; nothing is posted to Hazel",
			)
			return null
		}
		const missing = missingOutboundConfig(workspace.value, env.CHAT_CONNECTOR_OUTBOUND_CONFIG)
		if (missing.length > 0) {
			yield* Effect.logWarning(
				"cancellation reviews have a Hazel channel but this deployment cannot post to Hazel; nothing is posted to Hazel",
			).pipe(Effect.annotateLogs({ missingConfig: Arr.join(missing, ", ") }))
			return null
		}
		return { workspace: workspace.value, channelId: channelId.value } satisfies HazelDestination
	}).pipe(
		// Only a reinstall writes a new credential: no retry gets past it.
		Effect.catchTag("@maple/backend/ChatWorkspaceCredentialsUnreadable", (error) =>
			Effect.logError(
				"Maple's Hazel workspace credential is unreadable; nothing is posted to Hazel",
			).pipe(Effect.annotateLogs({ error: error.message }), Effect.as(null)),
		),
	)

	const postToSlack = (channel: string) => (report: CancellationReport) =>
		Effect.gen(function* () {
			const message = buildCancellationMessage(report)
			const blocks = yield* encodeJson(message.blocks)
			return yield* slack
				.call("chat.postMessage", { channel, text: message.text, blocks, unfurl_links: false })
				.pipe(
					Effect.as(true),
					// Slack answered and said no: redelivering changes nothing, and failing
					// here would hold this delivery's plan events back for hours. The row
					// stays unposted, so a scheduled cancellation is tried again at expiry.
					Effect.catchTag("@maple/backend/support/SupportSlackRefusedError", (error) =>
						Effect.logError("Slack refused the cancellation report; it was not posted").pipe(
							Effect.annotateLogs({
								slackError: error.error,
								slackDetails: Arr.join(error.details ?? [], "\n"),
							}),
							Effect.as(false),
						),
					),
				)
		})

	/**
	 * The report as one HTML page. Should Hazel refuse or not know the page, the markdown report goes out
	 * instead: one message, or one per section when it is longer than Hazel takes in one.
	 */
	const postToHazel = (hazel: HazelDestination) => (report: CancellationReport) =>
		Effect.gen(function* () {
			const { workspace, channelId } = hazel
			const transport = yield* chatOutboundTransport(
				workspace,
				env.CHAT_CONNECTOR_OUTBOUND_CONFIG,
				httpClient,
			)
			const target = { workspaceId: workspace.externalWorkspaceId, channelId }
			const postMarkdown = Effect.forEach(
				splitBlocks(
					buildCancellationChatBlocks(report),
					workspace.connector.outbound.limits.maxMessageChars,
				),
				(blocks: ReadonlyArray<ChatBlock>) => transport.post(target, blocks),
				{ discard: true },
			)
			yield* transport.post(target, [buildCancellationPageBlock(report)]).pipe(
				Effect.asVoid,
				Effect.catchIf(
					// A 404 too: a Hazel without HTML renders still takes markdown.
					(error) => error.reason === "rejected" || error.reason === "not_found",
					(error) =>
						Effect.logWarning(
							"Hazel refused the cancellation report's page; posting it as markdown",
						).pipe(
							Effect.annotateLogs({ hazelError: error.message }),
							Effect.andThen(postMarkdown),
						),
				),
			)
			return true
		}).pipe(
			// The bot's grant, the channel or the message itself: a retry changes none of them.
			Effect.catchIf(
				(error) =>
					error.reason === "auth" || error.reason === "not_found" || error.reason === "rejected",
				(error) =>
					Effect.logError("Hazel refused the cancellation report; it was not posted").pipe(
						Effect.annotateLogs({ hazelError: error.message, reason: error.reason ?? "" }),
						Effect.as(false),
					),
			),
		)

	const findDestinations = Effect.gen(function* () {
		const slackChannel = reviewConfig.MAPLE_CANCELLATION_SLACK_CHANNEL_ID
		if (Option.isSome(slackChannel) && !slack.configured) {
			yield* Effect.logWarning(
				"cancellation reviews have a Slack channel but no Slack bot token; nothing is posted to Slack",
			)
		}
		const hazel = yield* findHazel
		// Slack first: with both set, it is the one whose failure retries the review.
		const destinations: ReadonlyArray<Destination> = [
			...(Option.isSome(slackChannel) && slack.configured
				? [
						{
							name: "Slack" as const,
							postedAttribute: "maple.cancellation.slack_posted" as const,
							post: postToSlack(slackChannel.value),
						},
					]
				: []),
			...(hazel === null
				? []
				: [
						{
							name: "Hazel" as const,
							postedAttribute: "maple.cancellation.hazel_posted" as const,
							post: postToHazel(hazel),
						},
					]),
		]

		return destinations
	})
	return { findDestinations }
})

export class CancellationDestinations extends Context.Service<CancellationDestinations>()(
	"@maple/backend/services/CancellationDestinations",
	{ make },
) {}
