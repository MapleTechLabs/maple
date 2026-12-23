/**
 * What an inbound event causes: one turn on the conversation's chat session, streamed back into
 * the conversation it was asked in.
 *
 * Everything here is the generic half. The connector decides what a conversation IS and where a
 * reply goes (`transport.conversation`), the session decides what the agent says, and this decides
 * the order — resolve the org, claim the turn, render it — and what a reader is told when one of
 * those cannot happen. Nothing in this file knows which platform it is answering on.
 *
 * The side effects arrive as ports rather than services so the whole path is drivable without a
 * database, a Durable Object or a chat platform: `turn.test.ts` runs it end to end against a fake
 * connector.
 */
import {
	ConnectorCredentials,
	decodeChatActionControlId,
	decodeChatAlertAckControlId,
	driveChatTurn,
	WORKSPACE_CREDENTIALS,
	type ChatActionRequest,
	type ChatAlertAckAction,
	type ChatBlock,
	type ChatChartRef,
	type ChatConversation,
	type ChatHistoryMessage,
	type ChatOutbound,
	type ChatOutboundTransport,
	type ChatTarget,
	type ConnectorConfig,
	type InboundAction,
	type InboundEvent,
	type InboundMessage,
} from "@maple/chat-platform"
import {
	connectorSessionId,
	connectorTurnTenant,
	type ChatConversationKey,
	type ChatSessionId,
} from "@maple/domain/chat-session"
import type { ChatSessionClient } from "@maple/domain/chat-session-stub"
import { ChatConnectorId, ExternalUserId, type OrgId, type UserId } from "@maple/primitives"
import {
	Number as Num,
	Clock,
	Duration,
	Effect,
	Exit,
	Option,
	Schema,
	Array as Arr,
	String as Str,
} from "effect"
import * as SecureRandom from "effect/crypto/SecureRandom"
import { summarizeCause } from "@maple/backend-platform/describe-cause"
import { settledMessageBlocks } from "./approval.ts"
import {
	chatTurnText,
	conversationStillLive,
	couldAnswerUnaddressed,
	CONTEXT_MESSAGE_LIMIT,
	type ConversationNotRecorded,
} from "./conversation.ts"
import { chatTurnEvents, sessionUnreachable } from "./events.ts"
import type { RelayTurnCheckpoint } from "./settle.ts"

const secureRandom = SecureRandom.make(SecureRandom.randomBytesUnsafe)

/** The org behind a workspace, and who the person acting is in Maple, when one was asked about. */
export interface RelayWorkspace {
	readonly orgId: OrgId
	/**
	 * The Maple user the `externalUserId` that was asked about is linked to in that org.
	 *
	 * Absent means nobody has linked it. A click then changes nothing on any connector; a question
	 * is refused where the connector can prove who is asking, and answered from a reduced read set
	 * where it cannot.
	 */
	readonly linkedUserId?: UserId
	/** The workspace's "Answer questions" switch; off, mentions, follow-ups and approval clicks go unanswered. */
	readonly assistantEnabled: boolean
}

/**
 * The database could not say whether this workspace is linked.
 *
 * Distinct from `None` on purpose, and the distinction is the whole point: telling a workspace that
 * IS linked that it is not sends an admin to make a link that already exists.
 */
export class WorkspaceLookupFailed extends Schema.TaggedError<WorkspaceLookupFailed>()(
	"@maple/chat-bot/WorkspaceLookupFailed",
	{ connector: ChatConnectorId, message: Schema.String },
) {}

/** A click on an alert card's Acknowledge or Unacknowledge button, in the workspace's org. */
export interface RelayAlertAckRequest {
	readonly orgId: OrgId
	readonly connector: ChatConnectorId
	/** Off the control: forgeable, so the host scopes it to `orgId` and nothing else. */
	readonly incidentId: string
	readonly action: ChatAlertAckAction
	/** The card that was clicked, to redraw it. */
	readonly messageId: string
	/** Linked Maple user where the connector can prove one, else only the platform's name. */
	readonly userId: UserId | null
	readonly displayName: string
}

/** What came of an ack click. `card` is the clicked message redrawn, when Maple posted it. */
export type RelayAlertAckOutcome =
	| { readonly kind: "applied"; readonly card: Option.Option<ReadonlyArray<ChatBlock>> }
	| { readonly kind: "resolved"; readonly card: Option.Option<ReadonlyArray<ChatBlock>> }
	| { readonly kind: "not_found" }
	| { readonly kind: "unavailable" }

export interface RelayPorts<R = never> {
	/** The connector's outbound half — how a turn is shown on the platform it was asked on. */
	readonly outbound: ChatOutbound<R>
	/**
	 * The org that linked this workspace, `None` when nobody has, and a failure when it cannot be
	 * read.
	 *
	 * `externalUserId` asks a second question in the same database connection: which Maple user
	 * that chat account is linked to. The host skips it when the connector has no `identity` half
	 * to link with.
	 */
	readonly resolveWorkspace: (
		connector: ChatConnectorId,
		workspaceId: string,
		externalUserId?: string,
	) => Effect.Effect<Option.Option<RelayWorkspace>, WorkspaceLookupFailed>
	/**
	 * Whether this connector can prove who asked or clicked.
	 *
	 * The connector's `identity` half, as a fact rather than a function: the host knows which
	 * connector it is running and this file must not. It decides whether an unlinked question is
	 * refused and what an unlinked clicker is told; it never decides whether a change is applied.
	 */
	readonly supportsIdentity: boolean
	/** Drop the link for a workspace the bot was removed from. */
	readonly forgetWorkspace: (connector: ChatConnectorId, workspaceId: string) => Effect.Effect<void>
	/** The conversation's Durable Object, or `undefined` where this deployment has no agent bound. */
	readonly chatSession: (sessionId: ChatSessionId) => ChatSessionClient | undefined
	/** Base of the Maple web app, for the links a reply carries. */
	readonly appBaseUrl: string
	/** A signed image for one chart in a reply, or `null` when this deployment cannot sign one. */
	readonly chartImageUrl: (orgId: OrgId, ref: ChatChartRef) => string | null
	/**
	 * Whether the bot opened this conversation itself.
	 *
	 * What makes an unaddressed message answerable — see `./conversation.ts`. The host remembers it
	 * per conversation; a conversation nobody has recorded answers `false`, which is mention-only.
	 */
	readonly ownsConversation: (conversationKey: ChatConversationKey) => Effect.Effect<boolean>
	/** Record that the bot opened this conversation, before it says anything in it. */
	readonly rememberConversation: (
		conversation: ChatConversation,
	) => Effect.Effect<void, ConversationNotRecorded>
	/**
	 * Whether to say anything about a workspace nobody has linked.
	 *
	 * Once a conversation has been told, repeating it on every mention is a bot flooding a channel
	 * it cannot even answer in — so the host answers this from what it last said here.
	 */
	readonly announceUnlinked: Effect.Effect<boolean>
	/** Checkpoint the turn's posted messages, for settling it after an eviction (`./settle.ts`). */
	readonly recordTurn: (checkpoint: RelayTurnCheckpoint) => Effect.Effect<void>
	/**
	 * Stop following a turn that outlived {@link RELAY_TIMEOUT}, keeping its checkpoint: the
	 * scheduled settle (`./settle.ts`) renders the answer once the session ends the turn.
	 */
	readonly handOffTurn: (checkpoint: RelayTurnCheckpoint) => Effect.Effect<void>
	/** Acknowledge or unacknowledge an alert incident from its card. Never fails; see the outcome. */
	readonly alertAck: (request: RelayAlertAckRequest) => Effect.Effect<RelayAlertAckOutcome>
}

/**
 * How long a relayed turn is followed before it is handed to the settle path: two minutes past the
 * session's staleness ceiling (`TURN_STALE_MS`, 25 min), so the session's own ending wins the race.
 */
export const RELAY_TIMEOUT = Duration.minutes(27)

const UNLINKED_NOTICE =
	"This workspace isn't connected to a Maple organization yet — an admin can link it under Integrations in Maple."

const BUSY_NOTICE = "Still working on the previous message here — ask again once that answer lands."

const UNAVAILABLE_NOTICE = "Maple's agent can't be reached from here right now."

const APPROVAL_UNREAD_NOTICE =
	"Maple couldn't read this just now, and changed nothing. Try again in a moment."

const ALERT_RESOLVED_NOTICE = "That incident is already resolved, so there is nothing to acknowledge."
const ALERT_GONE_NOTICE = "That incident no longer exists in Maple."
const ALERT_UNAVAILABLE_NOTICE = "Maple couldn't record that just now. Try again in a moment."

/** A click nobody can attribute to a Maple user. Nothing is applied from one; see `ChatConnector.identity`. */
const CHANGES_IN_APP_NOTICE =
	"Maple can't tell which Maple user you are from here, so it changes nothing. Make this change in the Maple app."

const ASSISTANT_OFF_NOTICE =
	"Maple's assistant is switched off for this workspace, so it changes nothing from here. Make this change in the Maple app."

/** The control outlived what it pointed at: a wiped conversation, or a build that changed the log. */
const PROPOSAL_GONE_NOTICE = "That change isn't waiting for a decision any more."

/**
 * Why a question or a click was refused, and the one step that fixes it. Bold on its first line, so
 * it reads as the answer rather than as another line of the thread. The link is Maple's own page,
 * which is where a session is.
 */
const linkNotice = (connector: ChatConnectorId, appBaseUrl: string, refused: "ask" | "approve") => {
	const platform = `${Str.toUpperCase(Str.slice(0, 1)(connector))}${Str.slice(1)(connector)}`
	const link = `[Link your account](${appBaseUrl}/integrations)`
	return [
		{
			kind: "prose" as const,
			markdown: Arr.join(
				refused === "ask"
					? [
							`**Link your ${platform} account to Maple to ask it questions.**`,
							`Maple answers as your Maple user, with your permissions, so it has to know which user you are. ${link}, then ask again.`,
						]
					: [
							`**Link your ${platform} account to Maple to approve this.**`,
							`A change you approve runs as your Maple user, with your permissions and your name on it, so Maple has to know which user you are. ${link}, then press the button again.`,
						],
				"\n",
			),
		},
	]
}

const decodeExternalUserId = Schema.decodeUnknownOption(ExternalUserId)

/** Where a reply that is not a turn goes: the conversation the message was written in. */
const replyTarget = (message: InboundMessage | InboundAction): ChatTarget => ({
	workspaceId: message.workspaceId,
	channelId: message.channelId,
	// Absent on platforms where a thread IS a channel, which `channelId` then already addresses.
	threadId: "threadId" in message ? message.threadId : undefined,
})

const notice = (text: string) => [{ kind: "notice" as const, tone: "info" as const, text }]

/** Say one short thing, and let a platform that refuses it be a log line rather than a failure. */
const say = (transport: ChatOutboundTransport, target: ChatTarget, text: string) =>
	transport.post(target, notice(text)).pipe(
		Effect.asVoid,
		Effect.tapError((error) =>
			Effect.logWarning("Chat notice could not be posted").pipe(
				Effect.annotateLogs({ "error.type": error.operation }),
			),
		),
		Effect.ignore,
	)

/**
 * Answer a click where only the person who clicked sees it: every reply to a click is about them,
 * and nobody else in the channel needs to read it. A platform that cannot says it in the open,
 * because an unanswered click reads as a broken button.
 */
const tellClicker = (
	transport: ChatOutboundTransport,
	action: InboundAction,
	blocks: ReadonlyArray<ChatBlock>,
) =>
	transport.whisper(action, blocks).pipe(
		Effect.catch((error) =>
			Effect.logWarning("Chat notice could not be shown privately").pipe(
				Effect.annotateLogs({ "error.type": error.operation }),
				Effect.andThen(
					transport
						.post(replyTarget(action), blocks)
						.pipe(
							Effect.tapError((error) =>
								Effect.logWarning("Chat notice could not be posted").pipe(
									Effect.annotateLogs({ "error.type": error.operation }),
								),
							),
						),
				),
			),
		),
		Effect.ignore,
	)

const relayMessage = Effect.fn("ChatBotRelay.relayTurn")(function* <R>(
	message: InboundMessage,
	ports: RelayPorts<R>,
) {
	yield* Effect.annotateCurrentSpan({
		"maple.chat.connector": message.connector,
		"maple.chat.mentioned": message.mentionsBot,
	})
	const transport = yield* ports.outbound.transport
	const author = decodeExternalUserId(message.author.id)
	// An author the platform cannot name is nobody to attribute a turn to.
	if (Option.isNone(author)) return yield* Effect.annotateCurrentSpan({ "maple.chat.relay": "no_author" })

	/**
	 * Notices go to the person who asked, and nobody asked here: a message that did not mention the
	 * bot and is not answered leaves no trace in the conversation at all.
	 */
	const tell = (target: ChatTarget, text: string) =>
		message.mentionsBot ? say(transport, target, text) : Effect.void

	/**
	 * A message that addressed nobody is asked the free question first.
	 *
	 * Whether the bot owns this conversation is a read of this object's own storage, where
	 * everything below is a database connection and a Durable Object call — and on a deployment
	 * that can see every message in every channel, almost all of them stop here. Resolving the
	 * conversation to ask it costs nothing either: a connector opens nothing for an unaddressed
	 * message, by contract, so this is the same answer the turn would get later.
	 */
	const owned = message.mentionsBot ? undefined : yield* transport.conversation(message)
	if (owned !== undefined) {
		const ownsConversation = yield* ports.ownsConversation(owned.conversationKey)
		// Recorded whichever way the gate goes: "the bot does not own this conversation" and "it
		// does, but the window closed" are the same outcome and different problems, and the second
		// is the one that would move `FOLLOW_UP_WINDOW_MS`.
		yield* Effect.annotateCurrentSpan({ "maple.chat.owns_conversation": ownsConversation })
		if (!couldAnswerUnaddressed(message, ownsConversation)) {
			return yield* Effect.annotateCurrentSpan({ "maple.chat.relay": "not_addressed" })
		}
	}

	const workspace = yield* Effect.exit(
		ports.resolveWorkspace(message.connector, message.workspaceId, author.value),
	)
	// A lookup that failed says nothing about whether this workspace is linked, so the mention goes
	// unanswered rather than answered wrongly. The port has already logged why.
	if (Exit.isFailure(workspace)) {
		return yield* Effect.annotateCurrentSpan({ "maple.chat.relay": "unavailable" })
	}
	if (Option.isNone(workspace.value)) {
		yield* Effect.annotateCurrentSpan({ "maple.chat.relay": "unlinked" })
		// Asked before the notice is claimed, not after: an unaddressed message that says nothing
		// must not spend the one notice this conversation gets an hour.
		if (message.mentionsBot && (yield* ports.announceUnlinked)) {
			yield* say(transport, replyTarget(message), UNLINKED_NOTICE)
		}
		return
	}
	const { orgId, linkedUserId, assistantEnabled } = workspace.value.value
	yield* Effect.annotateCurrentSpan({ orgId })
	// Switched off on the integration card: the bot stays quiet, and alerts keep posting.
	if (!assistantEnabled) return yield* Effect.annotateCurrentSpan({ "maple.chat.relay": "assistant_off" })

	// See `ChatConnector.identity`: a connector that can name the asker answers only a linked Maple
	// user, so a bot added to a public channel reads nothing for strangers. Before the conversation
	// is opened, so a refused mention leaves no empty thread behind. One that cannot name anyone
	// goes on with no acting user, which the agent answers from a reduced read set.
	if (ports.supportsIdentity && linkedUserId === undefined) {
		yield* Effect.annotateCurrentSpan({ "maple.chat.relay": "unlinked_author" })
		if (!message.mentionsBot) return
		return yield* transport
			.post(replyTarget(message), linkNotice(message.connector, ports.appBaseUrl, "ask"))
			.pipe(
				Effect.tapError((error) =>
					Effect.logWarning("Chat notice could not be posted").pipe(
						Effect.annotateLogs({ "error.type": error.operation }),
					),
				),
				Effect.ignore,
			)
	}

	// Resolved after the workspace, for a mention: opening a thread in a server nobody has linked
	// would leave an empty one behind every time.
	const conversation = owned ?? (yield* transport.conversation(message))
	// Recorded before anything is said in it, so a turn that then fails still leaves a conversation
	// the bot will go on answering in. A write that does not land costs the messages after this one
	// rather than this one's answer — and it is the only reason the bot would go on answering
	// mentions here and nothing else, so it is logged rather than dropped.
	if (conversation.opened) {
		yield* ports.rememberConversation(conversation).pipe(
			Effect.tapError((error) =>
				Effect.logWarning("Conversation not recorded as the bot's own").pipe(
					Effect.annotateLogs({
						"error.type": error._tag,
						"maple.chat.conversation_key": conversation.conversationKey,
					}),
				),
			),
			Effect.ignore,
		)
	}
	const sessionId = connectorSessionId(orgId, message.connector, conversation.conversationKey)
	yield* Effect.annotateCurrentSpan({ "maple.chat.session_id": sessionId })

	const session = ports.chatSession(sessionId)
	if (session === undefined) {
		yield* Effect.logError("No chat session binding on this deployment")
		yield* Effect.annotateCurrentSpan({ "maple.chat.relay": "no_binding" })
		return yield* tell(conversation.target, UNAVAILABLE_NOTICE)
	}

	// What the conversation's session already holds, which is both what decides an unaddressed
	// message and what the context block must not repeat. A session that cannot be read answers
	// neither: `0` leaves the whole context in and takes no follow-up. It degrades the turn twice
	// over, so it is logged rather than swallowed.
	const transcript = yield* session.history().pipe(
		Effect.mapError(sessionUnreachable(sessionId, "The chat session's transcript could not be read")),
		Effect.tapError((error) =>
			Effect.logWarning("Chat session transcript could not be read").pipe(
				Effect.annotateLogs({ "error.type": error._tag }),
			),
		),
		Effect.orElseSucceed(() => []),
	)
	const seenUpTo = transcript[Num.decrement(transcript.length)]?.createdAt ?? 0
	// The follow-up window is measured from the last thing the BOT said, which is not always the
	// last thing in the transcript: a turn evicted after its question was recorded leaves the
	// conversation with an unanswered message in it rather than a recent answer.
	const repliedAt = Arr.reduce(transcript, 0, (at, entry) =>
		entry.role === "assistant" ? entry.createdAt : at,
	)
	const now = yield* Clock.currentTimeMillis

	// The half of the follow-up rule that needed the session: it has spoken here, and recently.
	if (!message.mentionsBot && !conversationStillLive(repliedAt, now)) {
		return yield* Effect.annotateCurrentSpan({ "maple.chat.relay": "not_addressed" })
	}

	// Best effort: a conversation whose history the bot may not read is one it answers with less
	// context, not one it refuses to answer in.
	const recent = yield* transport
		.history(replyTarget(message), { limit: CONTEXT_MESSAGE_LIMIT, before: message.messageId })
		.pipe(
			Effect.tapError((error) =>
				// The status and the reason, not just the operation: a permission the bot was never
				// granted and a one-off 5xx otherwise produce identical lines, and the first means
				// every turn from here on answers with no context at all.
				Effect.logWarning("Chat conversation history could not be read").pipe(
					Effect.annotateLogs({
						"error.type": error.operation,
						"error.message": error.message,
						"http.response.status_code": error.status ?? 0,
					}),
				),
			),
			Effect.orElseSucceed((): ReadonlyArray<ChatHistoryMessage> => []),
		)

	const claimed = yield* session
		.beginTurn({
			sessionId,
			messageId: yield* secureRandom.uuidV4(),
			text: chatTurnText(message, { now, recent, seenUpTo }),
			tenant: connectorTurnTenant(orgId),
			origin: {
				kind: "connector",
				connectorId: message.connector,
				workspaceId: message.workspaceId,
				externalUserId: author.value,
				displayName: message.author.displayName,
				// Only ever the user the HOST resolved from its own database: this is who the turn
				// runs as.
				...Option.match(Option.fromUndefinedOr(linkedUserId), {
					onNone: () => undefined,
					onSome: (linkedUserId) => ({ actingUserId: linkedUserId }),
				}),
			},
		})
		.pipe(
			Effect.mapError(sessionUnreachable(sessionId, "The chat session did not accept a turn")),
			Effect.exit,
		)
	// A session that cannot be reached at all, as opposed to one that answered. Silence is the wrong
	// reply to either — somebody asked a question.
	if (Exit.isFailure(claimed)) {
		yield* Effect.logError("A chat turn could not be claimed").pipe(
			Effect.annotateLogs({ "error.type": summarizeCause(claimed.cause) }),
		)
		yield* Effect.annotateCurrentSpan({ "maple.chat.relay": "unreachable" })
		return yield* tell(conversation.target, UNAVAILABLE_NOTICE)
	}
	// A turn is already running in this conversation. Nothing is queued: the reader asked while the
	// answer to their last question was still being written, and the thread already shows it.
	if (claimed.value === undefined) {
		yield* Effect.annotateCurrentSpan({ "maple.chat.relay": "busy" })
		return yield* tell(conversation.target, BUSY_NOTICE)
	}

	yield* Effect.annotateCurrentSpan({ "maple.chat.relay": "started" })
	const checkpoint: RelayTurnCheckpoint = {
		connector: message.connector,
		sessionId,
		turnMessageId: claimed.value.turnMessageId,
		cursor: claimed.value.cursor,
		target: conversation.target,
		messages: [],
		recordedAt: now,
	}
	const followed = yield* driveChatTurn({
		// From the cursor the claim answered with, so the turn's own first event is the first one
		// this sees.
		events: chatTurnEvents(session, sessionId, claimed.value.cursor),
		messageId: claimed.value.turnMessageId,
		outbound: ports.outbound,
		target: conversation.target,
		context: {
			appBaseUrl: ports.appBaseUrl,
			sessionId,
			chartImageUrl: (ref) => ports.chartImageUrl(orgId, ref),
		},
		onPosted: (messages) => ports.recordTurn({ ...checkpoint, messages }),
	}).pipe(Effect.timeoutOption(RELAY_TIMEOUT))
	if (Option.isNone(followed)) {
		yield* Effect.annotateCurrentSpan({ "maple.chat.relay": "handed_off" })
		yield* ports.handOffTurn(checkpoint)
	}
})

/**
 * A click on an approval the agent proposed.
 *
 * The connector has already acknowledged the click to its platform (ingress issues that request
 * itself, under the platform's own deadline), so everything here runs at its own pace. The order
 * is the point:
 *
 *   1. read the control — untrusted wire input, never branded on arrival;
 *   2. resolve the workspace and the Maple user this person is linked to, without whom nothing is decided;
 *   3. hand the SESSION the decision, which finds the proposal in its own log and runs it.
 *
 * Nothing the click carried reaches the tool. The control names only a call; the session is this
 * conversation's, and it reads the tool's name and arguments out of its own transcript.
 */
const settleAction = Effect.fn("ChatBotRelay.settleApproval")(function* <R>(
	action: InboundAction,
	ports: RelayPorts<R>,
) {
	yield* Effect.annotateCurrentSpan({ "maple.chat.connector": action.connector })
	const alertAck = decodeChatAlertAckControlId(action.actionToken)
	if (Option.isSome(alertAck)) {
		return yield* settleAlertAck(action, alertAck.value.action, alertAck.value.incidentId, ports)
	}
	const control = decodeChatActionControlId(action.actionToken)
	// A platform hands back whatever was on the control that was clicked, which includes controls
	// Maple never rendered. Not ours is not an error.
	if (Option.isNone(control)) {
		return yield* Effect.annotateCurrentSpan({ "maple.chat.approval": "not_a_control" })
	}
	const request = control.value

	const transport = yield* ports.outbound.transport
	const approver = decodeExternalUserId(action.actor.id)
	if (Option.isNone(approver)) {
		return yield* Effect.annotateCurrentSpan({ "maple.chat.approval": "no_approver" })
	}

	const workspace = yield* Effect.exit(
		ports.resolveWorkspace(action.connector, action.workspaceId, approver.value),
	)
	// Unreadable: the card still stands, so the clicker is told to try again. The port logged why.
	if (Exit.isFailure(workspace)) {
		yield* Effect.annotateCurrentSpan({ "maple.chat.approval": "unavailable" })
		return yield* tellClicker(transport, action, notice(APPROVAL_UNREAD_NOTICE))
	}
	// Unlinked: there is no org to make a change in, and that notice belongs to a mention.
	if (Option.isNone(workspace.value)) {
		return yield* Effect.annotateCurrentSpan({ "maple.chat.approval": "unavailable" })
	}
	const { orgId, linkedUserId, assistantEnabled } = workspace.value.value
	// Not before here: the org is the workspace's, never the control's, and an approval nobody can
	// attribute to an org is not answerable to an auditor.
	yield* Effect.annotateCurrentSpan({ orgId })

	// The same switch a message answers to: with the assistant off, a card it left behind is dead.
	if (!assistantEnabled) {
		yield* Effect.annotateCurrentSpan({ "maple.chat.approval": "assistant_off" })
		return yield* tellClicker(transport, action, notice(ASSISTANT_OFF_NOTICE))
	}

	// See `ChatConnector.identity`: a change is only ever applied as a Maple user. A connector that
	// can link accounts says how; one that cannot sends the clicker to the Maple app.
	if (linkedUserId === undefined) {
		yield* Effect.annotateCurrentSpan({ "maple.chat.approval": "unlinked" })
		return yield* tellClicker(
			transport,
			action,
			ports.supportsIdentity
				? linkNotice(action.connector, ports.appBaseUrl, "approve")
				: notice(CHANGES_IN_APP_NOTICE),
		)
	}

	// The session is THIS conversation's: built from the org that owns the workspace and the
	// conversation the connector says the click landed in, neither of which came off the control.
	// A control is forgeable by design (see `action-token.ts`), so a call id naming a proposal in
	// another conversation finds nothing here and is answered as gone.
	const conversation = yield* transport.conversation(action)
	const sessionId = connectorSessionId(orgId, action.connector, conversation.conversationKey)

	const session = ports.chatSession(sessionId)
	if (session === undefined) {
		yield* Effect.logError("No chat session binding on this deployment")
		yield* Effect.annotateCurrentSpan({ "maple.chat.approval": "no_binding" })
		return yield* tellClicker(transport, action, notice(UNAVAILABLE_NOTICE))
	}

	const outcome = yield* session
		.settleProposal({
			sessionId: sessionId,
			toolCallId: request.toolCallId,
			decision: request.decision,
			approver: {
				kind: "connector",
				connectorId: action.connector,
				workspaceId: action.workspaceId,
				externalUserId: approver.value,
				displayName: action.actor.displayName,
			},
			// Only ever the user the HOST resolved from its own database, never anything the
			// click carried: this is what the change runs as.
			actingUserId: linkedUserId,
		})
		.pipe(
			Effect.mapError(sessionUnreachable(sessionId, "The chat session did not accept a decision")),
			Effect.exit,
		)
	if (Exit.isFailure(outcome)) {
		yield* Effect.logError("A chat approval could not be settled").pipe(
			Effect.annotateLogs({ "error.type": summarizeCause(outcome.cause) }),
		)
		yield* Effect.annotateCurrentSpan({ "maple.chat.approval": "unreachable" })
		return yield* tellClicker(transport, action, notice(UNAVAILABLE_NOTICE))
	}
	yield* Effect.annotateCurrentSpan({ "maple.chat.approval": outcome.value })

	// A switch rather than a chain of ternaries, for the reason `relayed` below is one: an outcome
	// added to the contract has to be answered here rather than quietly taking the last branch,
	// which for this one would mean editing the message after a decision that never happened.
	switch (outcome.value) {
		case "unconfirmed":
			return yield* tellClicker(transport, action, notice(UNAVAILABLE_NOTICE))
		case "busy":
			return yield* tellClicker(transport, action, notice(BUSY_NOTICE))
		case "unknown":
			return yield* tellClicker(transport, action, notice(PROPOSAL_GONE_NOTICE))
		// Somebody got there first, or this click is the one that decided it. Both re-render from
		// the transcript, which is idempotent and costs nothing but a read — and it is what lets a
		// second click REPAIR a message whose first update failed, rather than leaving controls
		// that look live on a proposal that is long settled. Nothing re-runs: `settleProposal`
		// already refused to.
		case "settled":
		case "decided":
			// A transcript that could not be re-read has already been logged; the decision stands
			// either way, so the reader sees an unchanged message rather than a second failure.
			return yield* showDecision(action, request, orgId, sessionId, session, ports).pipe(Effect.ignore)
		default:
			return outcome.value satisfies never
	}
})

/**
 * A click on an alert card's ack button. Anyone in the channel may acknowledge: where the connector
 * can link accounts the ack is recorded as that Maple user, otherwise under the platform name.
 * The org is the workspace's; the incident id off the control is only looked up inside it.
 */
const settleAlertAck = Effect.fn("ChatBotRelay.settleAlertAck")(function* <R>(
	action: InboundAction,
	ackAction: ChatAlertAckAction,
	incidentId: string,
	ports: RelayPorts<R>,
) {
	yield* Effect.annotateCurrentSpan({
		"maple.chat.alert_ack.action": ackAction,
		"maple.alert.incident_id": incidentId,
	})
	const transport = yield* ports.outbound.transport
	const clicker = decodeExternalUserId(action.actor.id)
	const workspace = yield* Effect.exit(
		ports.resolveWorkspace(action.connector, action.workspaceId, Option.getOrUndefined(clicker)),
	)
	if (Exit.isFailure(workspace) || Option.isNone(workspace.value)) {
		yield* Effect.annotateCurrentSpan({ "maple.chat.alert_ack": "unavailable" })
		return yield* tellClicker(transport, action, notice(ALERT_UNAVAILABLE_NOTICE))
	}
	const { orgId, linkedUserId } = workspace.value.value
	yield* Effect.annotateCurrentSpan({ orgId })

	const outcome = yield* ports.alertAck({
		orgId,
		connector: action.connector,
		incidentId,
		action: ackAction,
		messageId: action.messageId,
		userId: linkedUserId ?? null,
		displayName: action.actor.displayName,
	})
	yield* Effect.annotateCurrentSpan({ "maple.chat.alert_ack": outcome.kind })
	const redraw = (card: Option.Option<ReadonlyArray<ChatBlock>>) =>
		Option.match(card, {
			onNone: () => Effect.void,
			onSome: (blocks) =>
				transport.edit({ target: replyTarget(action), messageId: action.messageId }, blocks).pipe(
					Effect.tapError((error) =>
						Effect.logWarning("An acknowledged alert card could not be redrawn").pipe(
							Effect.annotateLogs({ "error.type": error.operation }),
						),
					),
					Effect.ignore,
				),
		})
	switch (outcome.kind) {
		case "applied":
			// No card to redraw (a digest, an old delivery): say it privately instead.
			return yield* Option.isSome(outcome.card)
				? redraw(outcome.card)
				: tellClicker(
						transport,
						action,
						notice(ackAction === "acknowledge" ? "Acknowledged." : "Unacknowledged."),
					)
		case "resolved":
			yield* redraw(outcome.card)
			return yield* tellClicker(transport, action, notice(ALERT_RESOLVED_NOTICE))
		case "not_found":
			return yield* tellClicker(transport, action, notice(ALERT_GONE_NOTICE))
		case "unavailable":
			return yield* tellClicker(transport, action, notice(ALERT_UNAVAILABLE_NOTICE))
		default:
			return outcome satisfies never
	}
})

/**
 * Put the decision on the message that carried the controls.
 *
 * Re-read rather than reported: the session's log is what the decision produced, and rendering it
 * the way the turn itself is rendered is what keeps one description of an approval in the codebase.
 */
const showDecision = Effect.fn("ChatBotRelay.showDecision")(function* <R>(
	action: InboundAction,
	request: ChatActionRequest,
	orgId: OrgId,
	sessionId: ChatSessionId,
	session: ChatSessionClient,
	ports: RelayPorts<R>,
) {
	// A transcript that cannot be read leaves the decision applied and the message unchanged, which
	// is confusing enough to be worth a line: the alternative is a silent degradation that looks
	// exactly like the platform refusing the edit.
	const history = yield* session.history().pipe(
		Effect.mapError(sessionUnreachable(sessionId, "The chat session did not answer with its history")),
		Effect.tapError((error) =>
			Effect.logWarning("A settled approval could not be re-read").pipe(
				Effect.annotateLogs({ "error.type": error._tag }),
			),
		),
	)
	// The session just settled this call, so its message is there.
	const found = Arr.findFirst(history, (candidate) =>
		Arr.some(candidate.toolCalls, (call) => call.id === request.toolCallId),
	)
	if (Option.isNone(found)) return
	const message = found.value
	const transport = yield* ports.outbound.transport
	const blocks = settledMessageBlocks(
		message,
		request.toolCallId,
		{
			appBaseUrl: ports.appBaseUrl,
			sessionId: sessionId,
			chartImageUrl: (ref) => ports.chartImageUrl(orgId, ref),
		},
		ports.outbound.limits.maxMessageChars,
	)
	yield* transport.edit({ target: replyTarget(action), messageId: action.messageId }, blocks).pipe(
		Effect.tapError((error) =>
			Effect.logWarning("A settled approval could not be shown").pipe(
				Effect.annotateLogs({ "error.type": error.operation }),
			),
		),
		Effect.ignore,
	)
})

/** What relaying one event can fail with; every failure is caught below. */
type RelayedError<R> =
	| Effect.Error<ReturnType<typeof relayMessage<R>>>
	| Effect.Error<ReturnType<typeof settleAction<R>>>

/**
 * A switch rather than a chain of ternaries: an event kind added to the contract has to be answered
 * here rather than quietly taking the last branch.
 */
const relayed = <R>(event: InboundEvent, ports: RelayPorts<R>): Effect.Effect<void, RelayedError<R>, R> => {
	switch (event.type) {
		case "message":
			return relayMessage(event, ports)
		case "action":
			return settleAction(event, ports)
		case "workspace-removed":
			// Unlink it and say nothing: there is nobody left in there to read a reply.
			return ports.forgetWorkspace(event.connector, event.workspaceId)
	}
}

/**
 * Everything one inbound event causes, with nothing left for the caller to handle.
 *
 * A failure here reaches no user and no retry — the platform has moved on — so it is logged against
 * the connector and the workspace, and never the conversation. The cause is SUMMARIZED rather than
 * rendered: an outbound failure carries the HTTP request it failed on, whose body is the answer
 * being posted and whose thread title is the question that was asked.
 */
export const relayInboundEvent = <R>(
	event: InboundEvent,
	ports: RelayPorts<R>,
): Effect.Effect<void, never, R> =>
	relayed(event, ports).pipe(
		Effect.catchCause((cause) =>
			Effect.logError("Chat connector event could not be relayed").pipe(
				Effect.annotateLogs({
					"maple.chat.connector": event.connector,
					"maple.chat.workspace_id": event.workspaceId,
					"error.type": summarizeCause(cause),
				}),
			),
		),
	)

/** What the one workspace read answers: the relay's half, and the transport's credential. */
export interface ResolvedWorkspace {
	readonly relay: RelayWorkspace
	readonly credentials: string | undefined
}

/**
 * {@link relayInboundEvent}, with the workspace row read at most once — and only when asked for.
 *
 * The relay's `resolveWorkspace` and the transport's `ConnectorCredentials` share one memoized
 * read, so a message the gates turn away opens no connection and decrypts nothing, and one that
 * proceeds costs exactly one of each.
 */
export const relayWithWorkspace = <R>(
	event: InboundEvent,
	config: ConnectorConfig,
	lookup: Effect.Effect<Option.Option<ResolvedWorkspace>, WorkspaceLookupFailed>,
	ports: (resolveWorkspace: RelayPorts<R>["resolveWorkspace"]) => RelayPorts<R>,
): Effect.Effect<void, never, Exclude<R, ConnectorCredentials>> =>
	withWorkspace(config, lookup, ports, (relayPorts) => relayInboundEvent(event, relayPorts))

/** Run `body` against ports whose workspace and credential share the one memoized read. */
export const withWorkspace = <A, R>(
	config: ConnectorConfig,
	lookup: Effect.Effect<Option.Option<ResolvedWorkspace>, WorkspaceLookupFailed>,
	ports: (resolveWorkspace: RelayPorts<R>["resolveWorkspace"]) => RelayPorts<R>,
	body: (ports: RelayPorts<R>) => Effect.Effect<A, never, R>,
): Effect.Effect<A, never, Exclude<R, ConnectorCredentials>> =>
	Effect.flatMap(Effect.cached(lookup), (read) =>
		body(
			ports(() =>
				Effect.map(
					read,
					Option.map((found) => found.relay),
				),
			),
		).pipe(
			Effect.provideService(
				ConnectorCredentials,
				// A read that failed posts with the deployment's config alone; the relay has already
				// refused to answer on it.
				Effect.map(Effect.orElseSucceed(read, Option.none), (found) =>
					Option.isNone(found) || found.value.credentials === undefined
						? config
						: new Map(config).set(WORKSPACE_CREDENTIALS, found.value.credentials),
				),
			),
		),
	)
