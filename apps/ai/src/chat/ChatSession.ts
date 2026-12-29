/**
 * `ChatSession`: the durable transcript, one Durable Object per `"<orgId>:<tabId>"`.
 *
 * The DO owns four things:
 *
 *   1. **Ordering.** It assigns every event a monotonic `seq`. That is what makes the client
 *      transport resumable by construction: reconnect is `?cursor=<last seq you saw>`, not a
 *      heuristic about whether you missed something.
 *   2. **The event log**, in SQLite, replayed on reconnect and folded into a transcript on cold
 *      load. Both roles replay, so a conversation opened on another device is complete.
 *   3. **Turn lifecycle**: at most one turn in flight, abortable, and self-healing.
 *   4. **Running the turn.** The turn executes *here*, under `ctx.waitUntil` on the DO's own
 *      request context, not in whichever request asked for it.
 *
 * That last point is the load-bearing one. A turn is a multi-second model stream plus N tool
 * calls; the `POST /messages` request that starts it answers in milliseconds. Forking the turn off
 * that request and returning meant Cloudflare was free to cancel it the moment the response was
 * written, and the autonomous path was worse, since a cron tick's Effect runtime is disposed as
 * soon as the tick's program settles. A Durable Object owns
 * its own lifetime, so hosting the turn here is what actually makes it survive. It also removes
 * every cross-process hop: appending an event is a method call, not a stub RPC.
 *
 * A plain class over the object's state and env rather than a `DurableObject` subclass: the Durable
 * Object itself is `ChatSessionObject` at the bottom of this file, alchemy's Effect-native form, which
 * the api Worker's init yields (binding, namespace and the entry's class export all derive from it)
 * and which builds one of these per activation and drives its methods over RPC.
 *
 * Startup-CPU note (Cloudflare error 10021): this class is reachable from `worker.ts`, whose
 * module scope Cloudflare evaluates during upload validation. It must therefore import nothing
 * from the app service graph at module scope: only the wire contract, its transcript fold and
 * the Worker's binding ports are imported, and `./turn-runner` and `./apply-proposal` (which pull
 * in the whole graph) arrive through a dynamic import inside the method that needs them, exactly
 * as `worker.ts` does for the route graph.
 */
import * as Cloudflare from "@alchemy.run/cloudflare"
import * as SecureRandom from "effect/crypto/SecureRandom"
import {
	Array as Arr,
	DateTime,
	Effect,
	FileSystem,
	Layer,
	Number as Num,
	Option,
	Path,
	Schedule,
	Schema,
} from "effect"
import {
	ChatTurnOrigin as ChatTurnOriginSchema,
	ChatTurnTenant,
	chatSessionKind,
	decodeChatEventPayload,
	encodeChatEventPayload,
	orgIdFromChatSessionId,
	type ChatEvent,
	type ChatEventInput,
	type ChatMessage,
	type ChatProposalOutcome,
	type ChatProposalSettlement,
	type ChatTurnOrigin,
	type ChatTurnTenantEncoded,
} from "@maple/domain/chat-session"
import { InvestigationProbe } from "@maple/domain/http/probes"
import {
	type ChatAbortReason,
	type ChatAbortTarget,
	type ChatSessionRpc,
	isChatAbortReason,
} from "@maple/domain/chat-session-stub"
import { type ChatSessionNamespace, ChatSessionObject } from "@maple/backend-platform/chat-sessions"
import { WorkersAiGateway } from "@maple/ai-platform/workers-ai-http-client"
import { aiSessionPorts, BoundAiClients } from "../worker/bindings"
import type { RunChatSessionTurnInput } from "./turn-runner"
import {
	addMissingSessionColumns,
	attempt,
	CHAT_SESSION_MIGRATIONS,
	ChatSessionError,
	EVENTS_PAGE_LIMIT,
	tenantOwnsSession,
	type ChatSessionSchema,
	type ChatSessionState,
	type CheckpointRow,
	type CursorRow,
	type EventRow,
	type SessionRow,
} from "./chat-session-schema"
import { ChatSessionTranscriptCache } from "./chat-session-transcript"
import { applyThroughWorker, settleChatProposal, type ProposalApplier } from "./chat-session-proposals"
import { pumpChatEvents } from "./chat-session-stream"

export {
	addMissingSessionColumns,
	CHAT_SESSION_MIGRATIONS,
	ChatSessionError,
	EVENTS_PAGE_LIMIT,
	tenantOwnsSession,
}
export type { ChatSessionSchema, ProposalApplier }

/**
 * How long a claimed turn may go unrefreshed before the claim is treated as abandoned. The
 * heartbeat refreshes a turn this activation still runs, so only a claim with no fiber ages out.
 *
 * Without this, any way of losing the turn — isolate eviction, an unhandled defect, a deploy
 * mid-stream — leaves `running = 1` forever: `beginTurn` returns `undefined`, the route 409s every
 * message, and the conversation is wedged with no recovery but a manual abort. It must outlast the
 * longest legitimate turn — an autonomous pass plus its close-out, each up to its budget's
 * `maxDuration` — or it abandons a turn that is still running (`budgets.test.ts` checks this).
 */
export const TURN_STALE_MS = Num.multiply(Num.multiply(25, 60), 1000)
const CHAT_TURN_FAILED = "Maple couldn't complete this response."

/**
 * How often a running turn re-arms the object's alarm.
 *
 * An autonomous investigation nobody is watching was evicted about two minutes in, mid-run (seen
 * 2026-09-15). Since compat date 2026-10-01 the turn's `waitUntil` keeps the object alive, but only
 * for 15 minutes per operation, shorter than {@link TURN_STALE_MS}; the alarm covers the rest.
 */
const TURN_HEARTBEAT_MS = Num.multiply(30, 1000)
/** Retries of a failed `setAlarm` before the heartbeat is logged as unarmed. */
const HEARTBEAT_ARM_RETRIES = 3

/**
 * How many times an evicted turn is started again before it is given up.
 *
 * A deploy resets every Durable Object, and the turn's fiber goes with it; the alarm survives and
 * is how the new activation finds out. Two covers a turn that straddles back-to-back deploys; a
 * turn that keeps dying is failing for its own reasons and should say so.
 */
export const MAX_TURN_RESUMES = 2

/** What the dead attempt's assistant message is closed with when the turn is started again. */
const TURN_RESTARTED = "Maple was restarted mid-review and is starting this review again."
/** The same, when the attempts are spent and the turn only files what they found. */
const TURN_SETTLING = "Maple was restarted mid-review too often and is posting what it found."

/** How a conversation turn ended: its one `turn-end`, without the message it lands on. */
export type TurnEnding = Omit<
	Extract<ChatEventInput, { readonly type: "turn-end" }>,
	"type" | "messageId" | "task" | "nextMessageId"
>

const TURN_FAILED: TurnEnding = { reason: "error", error: CHAT_TURN_FAILED }
const TURN_ABANDONED: TurnEnding = {
	reason: "error",
	error: "The turn stopped responding and was abandoned.",
}

/** The turn slot. `Stale` is a claim past {@link TURN_STALE_MS}, or a legacy one with no start time or id. */
type TurnSlot =
	| { readonly _tag: "Idle" }
	| { readonly _tag: "Held"; readonly messageId: string }
	| { readonly _tag: "Stale"; readonly messageId: string | undefined }

const IDLE: TurnSlot = { _tag: "Idle" }

/** The changes {@link ChatSession.transition} makes to the slot, each compared against it first. */
type SlotChange =
	| { readonly _tag: "Begin"; readonly messageId: string; readonly input: TurnInput }
	| { readonly _tag: "End"; readonly messageId: string; readonly ending: TurnEnding }
	| { readonly _tag: "Abort"; readonly reason: ChatAbortReason }
	| { readonly _tag: "Expire" }
	| { readonly _tag: "Refresh"; readonly messageId: string }
	| {
			readonly _tag: "Resume"
			readonly from: string
			readonly to: string
			readonly resumes: number
			/** What the dead attempt's message is closed with. */
			readonly notice: string
			readonly continueStream?: true
	  }

/**
 * What an evicted turn needs to run again: everything `beginTurn` was given. Plain JSON in the
 * session row, decoded back through the same schemas that describe it on the wire.
 */
const TurnInput = Schema.Struct({
	probe: Schema.optionalKey(
		Schema.Struct({
			...InvestigationProbe.fields,
			revision: Schema.Int,
			expires_at_ms: Schema.Int,
		}),
	),
	sessionId: Schema.String,
	userMessageId: Schema.String,
	text: Schema.String,
	tenant: Schema.toEncoded(ChatTurnTenant),
	origin: Schema.toEncoded(ChatTurnOriginSchema),
	/** When the kickoff was recorded; absent on a claim from before it was kept. */
	startedAt: Schema.optionalKey(Schema.Number),
})
type TurnInput = typeof TurnInput.Type
const decodeTurnInput = Schema.decodeUnknownOption(Schema.fromJsonString(TurnInput))
const decodeTurnOrigin = Schema.decodeUnknownOption(ChatTurnOriginSchema)
const encodeTurnOrigin = Schema.encodeSync(ChatTurnOriginSchema)
const encodeTurnInput = Schema.encodeSync(Schema.fromJsonString(TurnInput))

/**
 * Only an autonomous review restarts its original kickoff. Its row guards
 * against a second report; a person's chat turn is theirs to retry, and an investigation already
 * has its own abandoned-run sweep.
 */
const resumable = (input: Pick<TurnInput, "sessionId" | "origin">): boolean =>
	input.origin.kind === "autonomous" && chatSessionKind(input.sessionId).mode === "pr-review"

/**
 * Turns whose rows nothing else settles once the fiber is gone: a review past its resumes, and a
 * pull request reply, which is not started again because a second run could answer twice.
 */
const settlesWhenAbandoned = (input: TurnInput): boolean =>
	resumable(input) ||
	(input.origin.kind === "autonomous" && chatSessionKind(input.sessionId).mode === "pr-reply")

/** How the session runs a turn: a port for the same reason as {@link ProposalApplier}. */
export type TurnRunner = (input: RunChatSessionTurnInput) => Effect.Effect<void, ChatSessionError>

const runThroughWorker: TurnRunner = (input) =>
	attempt("Failed to run the turn", () => import("./turn-runner")).pipe(
		Effect.flatMap(({ runChatSessionTurn }) =>
			runChatSessionTurn(input).pipe(
				Effect.mapError(
					(cause) => new ChatSessionError({ message: "Failed to run the turn", cause }),
				),
			),
		),
	)

export class ChatSession {
	private readonly sql: SqlStorage
	private readonly transcriptCache: ChatSessionTranscriptCache

	/**
	 * Subscribers parked on the next append — the Workers-native stand-in for an in-memory event bus.
	 *
	 * Durable Object storage has no change feed, so this used to be a 40ms poll. A poll puts a floor
	 * under how fast a token can reach the browser that has nothing to do with how fast the model
	 * produced it, and every wake-up cost two SELECTs against the same isolate the turn was writing
	 * into. Reader and writer are different requests but the *same object*, so the writer can simply
	 * tap the reader on the shoulder.
	 */
	private waiters = new Set<() => void>()

	/** Bumped on every append. A reader snapshots it before reading so it can never park past one. */
	private appends = 0

	/**
	 * The turn this activation is actually running. SQL says which turn holds the slot; only this
	 * says its fiber still exists — an evicted object comes back with the claim and without the turn.
	 * Its controller is how an abort interrupts the fiber instead of waiting for its next event.
	 */
	private liveTurn:
		| { readonly messageId: string; readonly controller: AbortController; assessingProbe?: boolean }
		| undefined

	/**
	 * Proposals this activation is part-way through settling.
	 *
	 * The durable check — does the call already have a result — answers every click after the first
	 * one has finished. This answers the one that arrives while the tool is still running, which is
	 * the window a double click actually lands in. An eviction between the two clicks loses the set
	 * and costs at most a tool run the reader asked for twice.
	 */
	private readonly settling = new Set<string>()
	// Reserve the next turn while the approved activation is being published.
	private startingProbe = false

	/** Set by {@link erase}: the tables are gone, so a turn still draining must not write. */
	private erased = false

	constructor(
		private readonly ctx: ChatSessionState,
		private readonly env: Record<string, unknown>,
		private readonly applier: ProposalApplier = applyThroughWorker,
		private readonly runner: TurnRunner = runThroughWorker,
	) {
		// The schema is the activation's to apply (`makeChatSessionActivation`), before this runs.
		this.sql = ctx.storage.sql
		this.transcriptCache = new ChatSessionTranscriptCache(this.sql)
	}

	/** Highest assigned seq, i.e. the cursor a client that has read everything holds. */
	cursor(): number {
		const row = this.sql.exec<CursorRow>("SELECT MAX(seq) AS seq FROM events").one()
		return row.seq ?? 0
	}

	private sessionRow(): SessionRow {
		return this.sql
			.exec<SessionRow>(
				"SELECT running, running_since, running_message_id, running_input, running_resumes FROM session WHERE id = 1",
			)
			.one()
	}

	/**
	 * The turn slot, read and nothing else. Called once per streamed event, so it never writes:
	 * expiring a stale claim is a {@link transition}, taken by `beginTurn` and the alarm.
	 */
	private slot(): TurnSlot {
		const row = this.sessionRow()
		if (row.running !== 1) return IDLE
		// A row with no start time or no id (pre-watchdog) can never be judged fresh, so it is stale.
		if (
			row.running_since === null ||
			row.running_message_id === null ||
			Num.subtract(DateTime.nowUnsafe().epochMilliseconds, row.running_since) > TURN_STALE_MS
		) {
			return { _tag: "Stale", messageId: row.running_message_id ?? undefined }
		}
		return { _tag: "Held", messageId: row.running_message_id }
	}

	/**
	 * Every change to the turn slot, each a compare-and-set, and the only writer of a turn's
	 * `turn-end`: leaving the slot and appending it are one synchronous step, so a turn gets one.
	 */
	private transition(change: SlotChange): boolean {
		if (this.erased) return false
		const slot = this.slot()
		switch (change._tag) {
			case "Begin": {
				if (slot._tag !== "Idle") return false
				this.sql.exec(
					"UPDATE session SET running = 1, running_since = ?, running_message_id = ?, running_input = ?, running_resumes = 0 WHERE id = 1",
					DateTime.nowUnsafe().epochMilliseconds,
					change.messageId,
					encodeTurnInput(change.input),
				)
				return true
			}
			case "End": {
				if (slot._tag === "Idle" || slot.messageId !== change.messageId) return false
				this.release(slot.messageId, change.ending)
				return true
			}
			case "Abort": {
				if (slot._tag === "Idle") return false
				this.release(slot.messageId, { reason: "aborted" }, change.reason)
				return true
			}
			case "Expire": {
				if (slot._tag !== "Stale") return false
				this.release(slot.messageId, TURN_ABANDONED, "stale")
				return true
			}
			case "Refresh": {
				// The heartbeat of a turn this activation still runs: it is alive, however long it takes.
				if (slot._tag === "Idle" || slot.messageId !== change.messageId) return false
				this.sql.exec(
					"UPDATE session SET running_since = ? WHERE id = 1",
					DateTime.nowUnsafe().epochMilliseconds,
				)
				return true
			}
			case "Resume": {
				if (slot._tag !== "Held" || slot.messageId !== change.from) return false
				this.append({
					type: "turn-end",
					messageId: change.from,
					reason: "error",
					error: change.notice,
					...(change.continueStream ? { nextMessageId: change.to } : undefined),
				})
				this.sql.exec(
					"UPDATE session SET running_since = ?, running_message_id = ?, running_resumes = ? WHERE id = 1",
					DateTime.nowUnsafe().epochMilliseconds,
					change.to,
					change.resumes,
				)
				return true
			}
		}
	}

	/**
	 * Clear the slot and close the turn that held it. A legacy claim with no id names no message a
	 * client is rendering, so there is no `turn-end` to write for it.
	 */
	private release(messageId: string | undefined, ending: TurnEnding, interrupt?: ChatAbortReason): void {
		this.sql.exec(
			"UPDATE session SET running = 0, running_since = NULL, running_message_id = NULL, running_input = NULL, running_resumes = NULL WHERE id = 1",
		)
		if (messageId === undefined) return
		this.append({ type: "turn-end", messageId, ...ending })
		if (interrupt !== undefined) this.interruptTurn(messageId, interrupt)
	}

	/**
	 * Append one event and return the seq it was assigned.
	 *
	 * `RETURNING seq` rather than a following `SELECT MAX(seq)`: this runs once per token delta, and
	 * the second statement was pure overhead in an isolate that is also serving every subscriber.
	 */
	append(event: ChatEventInput): number {
		if (this.erased) return 0
		const now = DateTime.nowUnsafe().epochMilliseconds
		const encoded = encodeChatEventPayload(event)
		const row = this.sql
			.exec<CursorRow>(
				"INSERT INTO events (created_at, payload) VALUES (?, ?) RETURNING seq",
				now,
				encoded,
			)
			.one()
		const seq = row.seq ?? 0
		this.transcriptCache.onAppend(encoded, seq, now)
		if (event.type === "turn-end" && event.task === undefined) {
			this.transcriptCache.persistHistorySnapshot(this.erased)
		}
		this.notify()
		return seq
	}

	/** Wake every parked subscriber. Cheap and unconditional — the list is empty when nobody reads. */
	private notify(): void {
		this.appends = Num.increment(this.appends)
		if (this.waiters.size === 0) return
		const parked = this.waiters
		this.waiters = new Set()
		for (const wake of parked) wake()
	}

	/**
	 * `true` once an append lands after the `seen` snapshot, `false` if `timeoutMs` elapses first.
	 * Re-checking the version before parking closes the window where an append slips in mid-write.
	 */
	private waitForAppend(seen: number, timeoutMs: number): Effect.Effect<boolean> {
		return Effect.callback<boolean>((resume) => {
			const wake = () => resume(Effect.succeed(true))
			if (this.appends !== seen) return wake()
			this.waiters.add(wake)
			return Effect.sync(() => {
				this.waiters.delete(wake)
			})
		}).pipe(Effect.timeoutOrElse({ duration: timeoutMs, orElse: () => Effect.succeed(false) }))
	}

	/** Up to `limit` events after `cursor`, oldest first. Bounded so replays never load unbounded rows into DO memory. */
	since(cursor: number, limit: number = EVENTS_PAGE_LIMIT): ReadonlyArray<ChatEvent> {
		const rows = this.sql
			.exec<EventRow>(
				"SELECT seq, created_at, payload FROM events WHERE seq > ? ORDER BY seq ASC LIMIT ?",
				cursor,
				limit,
			)
			.toArray()
		return Arr.map(rows, (row) => decodeChatEventPayload(row.payload, row.seq))
	}

	/**
	 * Replay from `cursor`, then stay open and push every subsequent event as an SSE frame.
	 *
	 * Returning a `ReadableStream` over RPC is the point: the route used to re-enter a `tail` call
	 * per batch, so every *visible* update in the browser cost a Worker→Durable Object round trip.
	 * The DO is pinned at its first-access colo while the SSE Worker runs at the viewer's edge, so
	 * that round trip — not the model — set the pace tokens appeared at. Now the RTT is paid once,
	 * at connect, and bytes flow.
	 *
	 * The stream ends on `turn-end` or after `SUBSCRIBE_IDLE_MS` of silence, both of which the
	 * client already treats as a reconnect point rather than the end of the conversation. Ending on
	 * silence rather than on "nothing pending" is what keeps an idle tab from reconnecting in a
	 * tight loop, and keeps a client that opened the stream just before posting from missing the
	 * turn it was about to start.
	 */
	subscribe(cursor: number): ReadableStream<Uint8Array> {
		const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>()
		this.ctx.waitUntil(
			pumpChatEvents(
				{
					since: (position, limit) => this.since(position, limit),
					appends: () => this.appends,
					waitForAppend: (seen, timeoutMs) => this.waitForAppend(seen, timeoutMs),
				},
				writable,
				cursor,
			),
		)
		return readable
	}

	/**
	 * Claim the turn slot, record the user's message, and start the turn.
	 *
	 * Returns `undefined` when a turn is already running — the client's composer is disabled during
	 * a turn, but two tabs on the same conversation are one session, so the DO is where that has to
	 * be enforced.
	 *
	 * `tenant` is the caller's *resolved* identity, passed in rather than re-derived here: the DO
	 * has no auth context of its own, and the route has already matched the session's org against
	 * the caller's before it gets this far. A tenant from another org is refused all the same
	 * ({@link tenantOwnsSession}): the turn's tools read whatever org the tenant names.
	 */
	beginTurn(input: {
		/** `"<orgId>:<tabId>"`. A DO cannot recover its own name, and the turn needs it for mode. */
		readonly sessionId: string
		readonly messageId: string
		readonly text: string
		readonly tenant: ChatTurnTenantEncoded
		/** Who is driving the turn, stated by whoever raised it. */
		readonly origin: ChatTurnOrigin
		/** When true, refuse starting a turn if `messageId` was already accepted in this session. */
		readonly dedupeMessageId?: boolean
	}):
		| {
				cursor: number
				messageId: string
				turnMessageId: string
				readonly duplicate?: boolean
		  }
		| undefined {
		if (this.startingProbe || !tenantOwnsSession(input)) return undefined
		// The origin decides what the turn may reach, so it is held to its schema here, whoever
		// called: one that does not decode starts nothing, and unknown keys do not travel on.
		const origin = Option.map(decodeTurnOrigin(input.origin), encodeTurnOrigin)
		if (Option.isNone(origin)) return undefined
		this.expireStale({ sessionId: input.sessionId, origin: origin.value })
		const cursor = this.cursor()
		// Idempotent kickoff/submission: when requested, return a duplicate marker if this
		// message id was already accepted in this session (whether still running or already ended)
		// without starting a second turn, keeping `undefined` strictly for another turn holding the slot.
		if (input.dedupeMessageId === true) {
			const duplicateTurnId = this.findTurnIdForUserMessage(input.messageId)
			if (duplicateTurnId !== undefined) {
				return {
					cursor,
					messageId: input.messageId,
					turnMessageId: duplicateTurnId,
					duplicate: true,
				}
			}
		}
		// The assistant's message needs an id of its OWN. Reusing the user's meant `history()` found
		// the user message when opening the assistant one, so every text delta was appended to the
		// user's own bubble — "Say PONG" came back as "Say PONGPING" — and the client folded it the
		// same way, since it keys the optimistic user message on exactly this id.
		const turnId = SecureRandom.uuidV4Unsafe()
		const turn: TurnInput = {
			sessionId: input.sessionId,
			userMessageId: input.messageId,
			text: input.text,
			tenant: input.tenant,
			origin: origin.value,
			startedAt: DateTime.nowUnsafe().epochMilliseconds,
		}
		if (!this.transition({ _tag: "Begin", messageId: turnId, input: turn })) return undefined
		this.append({ type: "user-message", id: input.messageId, text: input.text })
		this.startTurn(turnId, turn)
		return { cursor, messageId: input.messageId, turnMessageId: turnId }
	}

	/**
	 * Finds the real assistant turn id that owns a previously accepted user message (active slot,
	 * event log, or folded history) so a `dedupeMessageId` replay never returns the user's message id
	 * as `turnMessageId`.
	 */
	private findTurnIdForUserMessage(userMessageId: string): string | undefined {
		const row = this.sessionRow()
		if (row.running_message_id !== null && row.running_input !== null) {
			const active = decodeTurnInput(row.running_input)
			if (Option.isSome(active) && active.value.userMessageId === userMessageId) {
				return row.running_message_id
			}
		}
		const history = this.history()
		const histIndex = Arr.findFirstIndex(
			history,
			(message) => message.role === "user" && message.id === userMessageId,
		)
		if (Option.isNone(histIndex)) return undefined
		const userMsg = history[histIndex.value]
		const nextMsg = history[Num.increment(histIndex.value)]
		if (nextMsg !== undefined && nextMsg.role === "assistant" && nextMsg.id !== userMessageId) {
			return nextMsg.id
		}
		// A completed turn that produced no assistant prose/tool-calls still records a top-level
		// `turn-start`/`turn-end` event immediately after the `user-message` event.
		let cursor = userMsg?.startSeq ?? 0
		for (;;) {
			const events = this.since(cursor, EVENTS_PAGE_LIMIT)
			for (const event of events) {
				if (event.type === "user-message") {
					if (event.id === userMessageId) continue
					// Next user turn began without a recorded turn id for `userMessageId`.
					return `dup:${userMessageId}`
				}
				if (
					(event.type === "turn-start" || event.type === "turn-end") &&
					event.task === undefined &&
					event.messageId !== userMessageId
				) {
					return event.messageId
				}
			}
			const last = events.at(-1)
			if (last === undefined || events.length < EVENTS_PAGE_LIMIT) break
			cursor = last.seq
		}
		// Accepted user message exists in history without a recorded turn id (e.g. legacy snapshot):
		// return a fresh non-user id so callers still never treat the user message id as a turn id.
		return `dup:${userMessageId}`
	}

	/**
	 * Apply or decline a mutation the agent proposed, and record the outcome as that call's
	 * `tool-result`.
	 *
	 * By reference: the caller names the call, and the tool's name and arguments come out of this
	 * object's own log. Accepting them from the caller would make this a second way to run a
	 * mutating tool. It is the only way: the web app's apply route and the chat-platform relay both
	 * land here.
	 *
	 * The caller is also who authorized the click and decided whose authority the change runs
	 * under: the signed-in user's own tenant from the web route, or, from a connector, the linked
	 * `actingUserId`. There is no third identity. Reaching this object at all requires the
	 * Durable Object binding, which only Maple's own Workers hold, and that is the same trust
	 * `beginTurn` already runs on.
	 */
	settleProposal(input: ChatProposalSettlement): Effect.Effect<ChatProposalOutcome> {
		return Effect.suspend(() =>
			settleChatProposal(
				{
					env: this.env,
					applier: this.applier,
					settling: this.settling,
					isStartingProbe: () => this.startingProbe,
					setStartingProbe: (value) => {
						this.startingProbe = value
					},
					history: () => this.history(),
					expireStale: (next) => this.expireStale(next),
					isSlotIdle: () => this.slot()._tag === "Idle",
					append: (event) => this.append(event),
					persistHistorySnapshot: () => this.transcriptCache.persistHistorySnapshot(this.erased),
					claimProbeTurn: (turn) =>
						this.transition({ _tag: "Begin", messageId: turn.messageId, input: turn }),
					launchProbeTurn: (turn) => this.startTurn(turn.messageId, turn),
					failTurn: (messageId) => {
						this.endTurn(messageId, TURN_FAILED)
					},
				},
				input,
			),
		)
	}

	/**
	 * Whether `messageId` still holds the slot. The turn calls this between steps so an abort takes
	 * effect promptly, and so a turn that has already been superseded stops writing.
	 */
	holdsTurn(messageId: string): boolean {
		const slot = this.slot()
		return slot._tag === "Held" && slot.messageId === messageId
	}

	// Only the live runner knows when cleanup has finished. Recovery starts
	// with verification again, so this permission change must not be durable.
	beginProbeAssessment(messageId: string): void {
		if (this.liveTurn?.messageId === messageId) this.liveTurn.assessingProbe = true
	}

	/**
	 * End `messageId`'s turn with `ending`, but only if it still owns the slot. Returns whether this
	 * call wrote the turn's `turn-end`; a later call for the same turn writes nothing.
	 *
	 * The compare-and-clear matters: an aborted turn keeps draining its in-flight model call for a
	 * while, and a plain `running = 0` from that straggler would release a *newer* turn's claim.
	 */
	endTurn(messageId: string, ending: TurnEnding): boolean {
		return this.transition({ _tag: "End", messageId, ending })
	}

	/**
	 * Abort the running turn.
	 *
	 * Clears the claim, records the terminal event against the message that actually holds it, and
	 * interrupts that turn's fiber, sub-agents included, rather than letting it run to its next event.
	 * Taking the message id from the session rather than the caller is what makes the emitted
	 * `turn-end` land on the assistant message the client is rendering.
	 */
	abort(reason?: ChatAbortReason, target?: ChatAbortTarget): void | "forbidden" | "stale" {
		const cause = isChatAbortReason(reason) ? reason : "user"
		if (cause === "user") {
			// Compare against the durable claim in the same synchronous step as
			// release. A delayed click cannot interrupt a later probe or its restart.
			const row = this.sessionRow()
			if (row.running !== 1) return
			if (target?.messageId != null && target.messageId !== row.running_message_id) return "stale"
			const turn = decodeTurnInput(row.running_input)
			if (Option.isNone(turn)) return "stale"
			if (turn.value.probe) {
				const assessing =
					this.liveTurn?.messageId === row.running_message_id && this.liveTurn?.assessingProbe
				if (!assessing && target?.mayStopProbe !== true) return "forbidden"
				if (!target?.messageId) return "stale"
			}
		}
		// Aimed at one turn, it never stops a newer one that took the slot since.
		else if (target?.messageId != null && target.messageId !== this.sessionRow().running_message_id)
			return "stale"
		this.transition({ _tag: "Abort", reason: cause })
	}

	/**
	 * Erase the conversation for a deleted organization: abort its turn, then drop the heartbeat
	 * and every row. Idempotent: a later activation finds an empty object and erases it again.
	 */
	erase(): Effect.Effect<void> {
		return Effect.suspend(() => {
			if (!this.erased) this.transition({ _tag: "Abort", reason: "erased" })
			this.erased = true
			this.transcriptCache.reset()
			return Effect.promise(() => this.ctx.storage.deleteAlarm()).pipe(
				Effect.andThen(Effect.promise(() => this.ctx.storage.deleteAll())),
			)
		})
	}

	/** Interrupt `messageId`'s fiber if this activation runs it; a straggler's id matches nothing. */
	private interruptTurn(messageId: string, reason: ChatAbortReason): void {
		if (this.liveTurn?.messageId === messageId) this.liveTurn.controller.abort(reason)
	}

	/** Whether a live claim holds the slot. A stale one does not: the next `beginTurn` expires it. */
	running(): boolean {
		return this.slot()._tag === "Held"
	}

	/**
	 * The heartbeat. Re-arms while this activation runs the turn that holds the slot, and refreshes
	 * its start time, so only a claim no live fiber backs can go stale.
	 *
	 * A stale claim is expired. A slot held by a turn this activation is not running means the
	 * object was evicted mid-turn (a deploy, or eviction before the heartbeat existed): the fiber is
	 * gone, so the slot is released with a terminal event now rather than when it goes stale.
	 */
	alarm(): void {
		if (this.erased) return
		const live = this.liveTurn?.messageId
		if (live !== undefined && this.transition({ _tag: "Refresh", messageId: live })) {
			return this.armHeartbeat()
		}
		const slot = this.slot()
		switch (slot._tag) {
			case "Idle":
				return
			case "Stale":
				return this.expireStale()
			case "Held":
				return this.recoverEvictedTurn(slot.messageId)
		}
	}

	/**
	 * The object came back holding a claim whose fiber is gone — almost always a deploy.
	 *
	 * A probe resumes verification for its saved revision. An autonomous review restarts its kickoff.
	 * Both are limited to {@link MAX_TURN_RESUMES} retries. Otherwise the slot is
	 * released; a review or a pull request reply is also told it failed, since nothing else would
	 * move its row off `running`, its check run off in-progress, or tell the pull request.
	 */
	private recoverEvictedTurn(messageId: string): void {
		const row = this.sessionRow()
		const turn = row.running_input === null ? Option.none() : decodeTurnInput(row.running_input)
		const resumes = row.running_resumes ?? 0
		if (Option.isSome(turn) && turn.value.probe && resumes < MAX_TURN_RESUMES) {
			// Resume evidence collection only. Never re-run the approved mutation.
			const turnId = SecureRandom.uuidV4Unsafe()
			if (
				this.transition({
					_tag: "Resume",
					from: messageId,
					to: turnId,
					resumes: Num.increment(resumes),
					notice: "The session restarted. Resuming verification of the approved probe.",
					continueStream: true,
				})
			) {
				this.append({ type: "turn-start", messageId: turnId })
				this.startTurn(turnId, turn.value)
			}
			return
		}
		if (Option.isSome(turn) && resumable(turn.value) && resumes <= MAX_TURN_RESUMES) {
			// Attempts left: start the review again. Spent: one more run, with the slot and heartbeat
			// held, files only what they found; if that run is reset too, the review is just failed.
			const settling = resumes === MAX_TURN_RESUMES
			const turnId = SecureRandom.uuidV4Unsafe()
			const resumed = this.transition({
				_tag: "Resume",
				from: messageId,
				to: turnId,
				resumes: Num.increment(resumes),
				notice: settling ? TURN_SETTLING : TURN_RESTARTED,
			})
			if (!resumed) return
			this.startTurn(
				turnId,
				turn.value,
				settling
					? { abandoned: { attempts: Num.increment(resumes), fileFindings: true } }
					: {
							resume: {
								userMessageId: turn.value.userMessageId,
								text: turn.value.text,
								attempt: Num.increment(resumes),
							},
						},
			)
			return
		}
		if (!this.endTurn(messageId, TURN_FAILED)) return
		if (Option.isSome(turn)) this.settleAbandoned(messageId, turn.value, resumes)
	}

	/**
	 * Release a stale claim. Its fiber is as gone as an evicted one's, so a review or reply it held
	 * is settled the same way; else the row stays `running` and its check run in progress.
	 */
	private expireStale(next?: Pick<TurnInput, "sessionId" | "origin">): void {
		const row = this.sessionRow()
		if (!this.transition({ _tag: "Expire" })) return
		const messageId = row.running_message_id
		if (messageId === null || row.running_input === null) return
		const turn = decodeTurnInput(row.running_input)
		if (Option.isNone(turn)) return
		// A new review kickoff on this session serves the same (possibly requeued) row and settles it
		// itself; failing it here would fail the new attempt.
		if (next !== undefined && resumable(turn.value) && resumable(next)) return
		this.settleAbandoned(messageId, turn.value, row.running_resumes ?? 0)
	}

	/** Run a released turn once more, only to settle the rows nothing else would move off `running`. */
	private settleAbandoned(messageId: string, turn: TurnInput, resumes: number): void {
		if (!settlesWhenAbandoned(turn)) return
		const input = {
			...this.turnRunInput(messageId, turn),
			abandoned: {
				attempts: Num.increment(Num.ReducerMin.combine(resumes, MAX_TURN_RESUMES)),
				fileFindings: false,
			},
		}
		this.ctx.waitUntil(
			Effect.runPromise(
				this.runner(input).pipe(
					Effect.catchTag("@maple/ai/chat/ChatSessionError", (error) =>
						Effect.logError("[chat.turn] Failed to record an abandoned turn", error.cause),
					),
				),
			),
		)
	}

	private turnRunInput(messageId: string, turn: TurnInput): RunChatSessionTurnInput {
		return {
			session: this,
			sessionId: turn.sessionId,
			env: this.env,
			messageId,
			tenant: turn.tenant,
			origin: turn.origin,
			...(turn.probe ? { probe: turn.probe } : undefined),
			kickoff: {
				userMessageId: turn.userMessageId,
				...Option.match(Option.fromUndefinedOr(turn.startedAt), {
					onNone: () => undefined,
					onSome: (startedAt) => ({ startedAt }),
				}),
			},
		}
	}

	/**
	 * Run `turnId` on this activation. `waitUntil` on the DO's own context: the turn is this
	 * object's work and outlives whatever request asked for it. `waitUntil` keeps the object in
	 * memory for up to 15 minutes; the heartbeat alarm covers longer turns.
	 */
	private startTurn(
		turnId: string,
		turn: TurnInput,
		restart?: Pick<RunChatSessionTurnInput, "resume" | "abandoned">,
	): void {
		const controller = new AbortController()
		this.liveTurn = { messageId: turnId, controller }
		this.armHeartbeat()
		this.ctx.waitUntil(
			this.runTurn({ ...this.turnRunInput(turnId, turn), signal: controller.signal, ...restart }),
		)
	}

	private armHeartbeat(): void {
		const scheduledTime = Num.sum(DateTime.nowUnsafe().epochMilliseconds, TURN_HEARTBEAT_MS)
		// Without the alarm an evicted turn is only found once its claim goes stale, so retry and log.
		this.ctx.waitUntil(
			Effect.runPromise(
				attempt("Could not arm the heartbeat", () => this.ctx.storage.setAlarm(scheduledTime)).pipe(
					Effect.retry({
						times: HEARTBEAT_ARM_RETRIES,
						schedule: Schedule.exponential("100 millis"),
					}),
					Effect.catchTag("@maple/ai/chat/ChatSessionError", (error) =>
						Effect.logError("[chat.turn] Could not arm the heartbeat", error.cause),
					),
				),
			),
		)
	}

	/**
	 * Drive one turn to completion, appending events as they are produced.
	 *
	 * Everything heavy — the Effect runtime, the service graph, the agent engine — is behind this
	 * dynamic import so none of it is evaluated at module scope. A runner that returns or fails
	 * without ending its turn is ended here as failed: the log is what the client reads, so a turn
	 * that dies silently is indistinguishable from one that hung.
	 */
	private runTurn(input: RunChatSessionTurnInput): Promise<void> {
		const messageId = input.messageId
		return Effect.runPromise(
			this.runner(input).pipe(
				Effect.catchTag("@maple/ai/chat/ChatSessionError", (error) =>
					Effect.logError("[chat.turn] Failed to run the turn", error.cause),
				),
				Effect.ensuring(
					Effect.sync(() => {
						if (this.liveTurn?.messageId === messageId) this.liveTurn = undefined
						this.endTurn(messageId, TURN_FAILED)
					}),
				),
			),
		)
	}

	/** A review turn's saved progress (`review/checkpoint.ts`), by its kickoff message. */
	reviewCheckpoint(kickoffId: string): string | undefined {
		return this.sql
			.exec<CheckpointRow>("SELECT payload FROM review_checkpoints WHERE kickoff_id = ?", kickoffId)
			.toArray()[0]?.payload
	}

	saveReviewCheckpoint(kickoffId: string, payload: string): void {
		this.sql.exec(
			"INSERT INTO review_checkpoints (kickoff_id, payload, updated_at) VALUES (?, ?, ?) ON CONFLICT (kickoff_id) DO UPDATE SET payload = excluded.payload, updated_at = excluded.updated_at",
			kickoffId,
			payload,
			DateTime.nowUnsafe().epochMilliseconds,
		)
	}

	clearReviewCheckpoint(kickoffId: string): void {
		this.sql.exec("DELETE FROM review_checkpoints WHERE kickoff_id = ?", kickoffId)
	}

	/**
	 * Fold the event log into a transcript incrementally: seeded from the persisted snapshot on
	 * cold load and kept warm in memory across calls, reading only events after `transcript.seq`
	 * in bounded pages. Returns a detached snapshot so later events cannot mutate a caller's view.
	 */
	history(): ReadonlyArray<ChatMessage> {
		return this.transcriptCache.history(this.erased)
	}
}

/**
 * The session's methods, one Effect each. alchemy runs the Effect per RPC call and hands its value
 * back as-is — a `ReadableStream` included, which Workers RPC carries by reference — so
 * `ChatSessionStub` stays what a caller sees.
 */
export const chatSessionRpc = (session: ChatSession) =>
	({
		cursor: () => Effect.sync(() => session.cursor()),
		running: () => Effect.sync(() => session.running()),
		history: () => Effect.sync(() => session.history()),
		historySnapshot: () =>
			Effect.sync(() => ({
				messages: session.history(),
				cursor: session.cursor(),
				running: session.running(),
			})),
		since: (cursor) => Effect.sync(() => session.since(cursor)),
		subscribe: (cursor) => Effect.sync(() => session.subscribe(cursor)),
		append: (event) => Effect.sync(() => session.append(event)),
		beginTurn: (input) =>
			tenantOwnsSession(input)
				? Effect.sync(() => session.beginTurn(input))
				: Effect.logError("[chat.turn] Refused a turn whose tenant is not the session's org").pipe(
						Effect.annotateLogs({
							"maple.chat.session_org": orgIdFromChatSessionId(input.sessionId) ?? "",
							"maple.chat.tenant_org": input.tenant.orgId,
						}),
						Effect.as(undefined),
					),
		settleProposal: (input) => session.settleProposal(input),
		holdsTurn: (messageId) => Effect.sync(() => session.holdsTurn(messageId)),
		// A caller releasing a turn without saying how it ended is ending one that failed.
		endTurn: (messageId) => Effect.sync(() => void session.endTurn(messageId, TURN_FAILED)),
		abort: (reason, target) => Effect.sync(() => session.abort(reason, target)),
		// Over RPC like `beginTurn`: the object cannot read its own name, so the caller's id is checked.
		erase: (input) =>
			orgIdFromChatSessionId(input.sessionId) === input.orgId
				? session.erase().pipe(Effect.as(true))
				: Effect.logError("[chat.erase] Refused an erase for another org's session").pipe(
						Effect.as(false),
					),
		alarm: () => Effect.sync(() => session.alarm()),
	}) satisfies ChatSessionRpc

/**
 * The activation's own namespace. Alchemy hands it over as `DurableObjectScope`, typed without the
 * class's shape because a class cannot yield its own tag inside its activation; the name says which
 * class it is.
 */
const isChatSessionNamespace = (
	scope: Cloudflare.DurableObject,
): scope is Cloudflare.DurableObject<ChatSessionObject> => scope.name === "ChatSession"

/**
 * One activation, in alchemy's two phases: the outer Effect resolves the state, env, namespace and
 * migration files (it also runs at plan time, against a mock state, so it must not touch storage),
 * the inner one migrates and builds the session inside the object's `blockConcurrencyWhile`, so the
 * schema is current before the first call reaches it, hibernation wakes included. The turn and
 * apply graphs reach other sessions through the namespace (`ChatSessions`).
 */
export const makeChatSessionActivation = <SE, SR, R>(
	migrations: Effect.Effect<ChatSessionSchema<SE, SR>, never, R>,
	ports: { readonly apply: ProposalApplier; readonly run: TurnRunner } = {
		apply: applyThroughWorker,
		run: runThroughWorker,
	},
) =>
	Effect.map(
		Effect.all([
			Cloudflare.DurableObjectState,
			Cloudflare.WorkerEnvironment,
			WorkersAiGateway,
			BoundAiClients,
			Effect.serviceOption(Cloudflare.DurableObjectScope),
			migrations,
		]),
		([state, env, workersAi, clients, scope, schema]) => {
			// The limiters and the audit queue the Worker bound: a turn's runtime has no init to read them from.
			const bindingPorts = aiSessionPorts(clients)
			// Always there in the isolate; absent only where a test builds the activation by hand.
			const chatSessions: Option.Option<ChatSessionNamespace> = Option.filter(
				scope,
				isChatSessionNamespace,
			)
			const sessionsBinding = Option.match(chatSessions, {
				onNone: () => undefined,
				onSome: (chatSessions) => ({ chatSessions }),
			})
			return Effect.gen(function* () {
				yield* Effect.sync(() => addMissingSessionColumns(state.raw.storage.sql))
				// oxlint-disable-next-line maple/no-effect-or-die -- an object whose schema cannot be brought current cannot serve a single call.
				yield* schema.apply().pipe(Effect.orDie)
				return chatSessionRpc(
					new ChatSession(
						state.raw,
						env,
						(input) => ports.apply({ ...input, ...sessionsBinding, bindingPorts }),
						(input) => ports.run({ ...input, workersAi, ...sessionsBinding, bindingPorts }),
					),
				)
			})
		},
	)

export const activateChatSession = makeChatSessionActivation(
	Cloudflare.SqlMigrations(CHAT_SESSION_MIGRATIONS),
)

/** The activation, as the layer the host Worker provides. */
// The activation's requirements are named rather than inferred: `.make` discharges
// `DurableObjectServices` (all but the gateway) through its own `Exclude`, while inference would widen
// them into the layer's requirements and surface them all the way up in `alchemy.run.ts`.
export const ChatSessionLive = ChatSessionObject.make<
	| Cloudflare.DurableObjectState
	| Cloudflare.WorkerEnvironment
	| Cloudflare.Worker
	| WorkersAiGateway
	| BoundAiClients
	| FileSystem.FileSystem
	| Path.Path
	// The same layer value the init's bindings hold, so the clients are bound once.
>(activateChatSession).pipe(Layer.provide(BoundAiClients.layer))
