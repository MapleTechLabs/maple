/**
 * Reaching a chat session's Durable Object.
 *
 * Every Worker that addresses the object needs these shapes: maple-ai, which hosts the class, and
 * api, alerting and chat-bot, which hold a cross-script binding to it. Keeping them in one place
 * is what keeps those bindings structurally safe.
 */
import { Number as Num, Effect, Option, Predicate, Schema, Stream, Array as Arr } from "effect"
import type {
	ChatEvent,
	ChatEventInput,
	ChatMessage,
	ChatProposalOutcome,
	ChatProposalSettlement,
	ChatTurnOrigin,
	ChatTurnTenantEncoded,
} from "./chat-session"

/** Why a turn was aborted: recorded on its `chat.turn` span as `maple.chat.abort_reason`. */
export const CHAT_ABORT_REASONS = ["user", "superseded", "stale", "evicted", "erased"] as const
export type ChatAbortReason = (typeof CHAT_ABORT_REASONS)[number]

/** The route supplies the permission. The browser supplies only the turn it is displaying. */
export interface ChatAbortTarget {
	readonly messageId: string | null
	readonly mayStopProbe: boolean
}

export const isChatAbortReason = (value: unknown): value is ChatAbortReason =>
	Arr.some(CHAT_ABORT_REASONS, (reason) => reason === value)

/**
 * The `ChatSession` Durable Object's RPC surface, as the object answers it over Workers RPC.
 *
 * The wire contract: `ChatSessionRpc` lifts it to the Effects the host serves, and
 * `ChatSessionClient` is what a caller holds.
 */
export interface ChatSessionStub {
	readonly cursor: () => Promise<number>
	readonly running: () => Promise<boolean>
	readonly history: () => Promise<ReadonlyArray<ChatMessage>>
	/** Read these in one synchronous step so an append cannot advance the cursor past the transcript. */
	readonly historySnapshot: () => Promise<{
		readonly messages: ReadonlyArray<ChatMessage>
		readonly cursor: number
		readonly running: boolean
	}>
	readonly since: (cursor: number) => Promise<ReadonlyArray<ChatEvent>>
	/**
	 * Replay from `cursor` then stay open, as pre-framed SSE bytes.
	 *
	 * One RPC per connection rather than one per batch — see `ChatSession.subscribe`. Workers RPC
	 * carries a `ReadableStream` by reference, so the frames the DO writes reach the client without
	 * another hop through this stub.
	 */
	readonly subscribe: (cursor: number) => Promise<ReadableStream<Uint8Array>>
	readonly append: (event: ChatEventInput) => Promise<number>
	readonly beginTurn: (input: {
		readonly sessionId: string
		readonly messageId: string
		readonly text: string
		readonly tenant: ChatTurnTenantEncoded
		/** Who is driving the turn, stated by whoever raised it. */
		readonly origin: ChatTurnOrigin
		/** When true, refuse starting a turn if `messageId` was already accepted in this session. */
		readonly dedupeMessageId?: boolean
	}) => Promise<
		| {
				cursor: number
				messageId: string
				/**
				 * The assistant message this turn writes, which is not the user message's id.
				 *
				 * Every event the turn emits carries it, so a caller that renders the turn itself — a
				 * chat connector relaying it into a channel — needs it to tell this turn's events from
				 * a replayed earlier one's. A caller that folds the whole transcript does not.
				 */
				turnMessageId: string
				/**
				 * True when `dedupeMessageId` matched an already-accepted user message in this session
				 * so no second turn was started (distinct from `undefined`, which means another turn
				 * currently holds the slot).
				 */
				readonly duplicate?: boolean
		  }
		| undefined
	>
	/**
	 * Apply or decline a mutation the agent proposed, and record the outcome as that call's
	 * `tool-result`.
	 *
	 * By reference: the caller names the call, and the session reads the tool's name and arguments
	 * out of its own log. A caller that could name them would be a second way to run a mutating
	 * tool, reachable by anyone who can reach this object.
	 *
	 * The object is the single writer, so the second click on the same control is answered
	 * `"settled"` rather than racing the first one's execution.
	 */
	readonly settleProposal: (input: ChatProposalSettlement) => Promise<ChatProposalOutcome>
	readonly holdsTurn: (messageId: string) => Promise<boolean>
	readonly endTurn: (messageId: string) => Promise<void>
	/** Abort the running turn; `reason` defaults to `"user"`. */
	readonly abort: (
		reason?: ChatAbortReason,
		target?: ChatAbortTarget,
	) => Promise<void | "forbidden" | "stale">
	/**
	 * Stop the running turn and wipe the object's storage and alarm, for a deleted organization.
	 * Refused (`false`) unless `orgId` is the session's org; erasing an empty object is a no-op.
	 */
	readonly erase: (input: { readonly sessionId: string; readonly orgId: string }) => Promise<boolean>
}

/** The stub's surface with each method's Promise lifted to an Effect. */
type EffectSurface<Stub, E> = {
	readonly [K in keyof Stub]: Stub[K] extends (...args: infer Args) => Promise<infer Result>
		? (...args: Args) => Effect.Effect<Result, E>
		: never
}

/**
 * What the object serves, one Effect per method, which alchemy's bridge runs per RPC call, plus the
 * heartbeat alarm it dispatches as the object's `alarm`. Also the shape alchemy's namespace client
 * types its stubs with, so it is typed for the caller's side too: a call can fail across the RPC
 * boundary, and alchemy decodes the subscription's `ReadableStream` into an Effect `Stream`.
 * `E` is what a call fails with: `never` where the object serves it, untyped across alchemy's RPC.
 */
export type ChatSessionRpc<E = never> = Omit<EffectSurface<ChatSessionStub, E>, "subscribe"> & {
	readonly subscribe: (
		cursor: number,
	) => Effect.Effect<ReadableStream<Uint8Array> | Stream.Stream<Uint8Array, E>, E>
	readonly alarm: () => Effect.Effect<void>
}

export class ChatSessionCallError extends Schema.TaggedError<ChatSessionCallError>()(
	"@maple/domain/chat/ChatSessionCallError",
	{
		method: Schema.String,
		message: Schema.String,
		cause: Schema.Defect(),
	},
) {}

/** Cloudflare's verdict on a failed Durable Object call, read off the error it threw. */
export interface DurableObjectFailure {
	/** Safe to retry on a fresh stub: a reset after a deploy, a dropped connection. */
	readonly retryable: boolean
	/** The object is overloaded; retrying only adds load. */
	readonly overloaded: boolean
	/** The innermost error's own message, for telemetry only. */
	readonly detail: string
}

const flagOf = (value: unknown, key: "retryable" | "overloaded"): boolean =>
	Predicate.hasProperty(value, key) && value[key] === true

/**
 * Walk a failure's `cause` chain (ours wraps alchemy's `RpcCallError`, which wraps the runtime's
 * error) for the `retryable` and `overloaded` flags the Workers runtime sets on a DO exception.
 */
export const durableObjectFailure = (cause: unknown): DurableObjectFailure => {
	// Bounded by depth, so a cyclic chain cannot spin.
	const chain = Arr.unfold<readonly [unknown, number], unknown>([cause, 0], ([current, depth]) =>
		current === undefined || current === null || depth >= 5
			? Option.none()
			: Option.some([
					current,
					[
						Predicate.hasProperty(current, "cause") ? current.cause : undefined,
						Num.increment(depth),
					],
				]),
	)
	const innermost = chain[Num.decrement(chain.length)]
	return {
		retryable: Arr.some(chain, (link) => flagOf(link, "retryable")),
		overloaded: Arr.some(chain, (link) => flagOf(link, "overloaded")),
		detail:
			innermost instanceof Error
				? innermost.message
				: Predicate.hasProperty(innermost, "message") && typeof innermost.message === "string"
					? innermost.message
					: String(innermost),
	}
}

/** A session as a caller holds it: every method an Effect that fails with `ChatSessionCallError`. */
export type ChatSessionClient = EffectSurface<ChatSessionStub, ChatSessionCallError>

const callFailed = (method: string) => (cause: unknown) =>
	new ChatSessionCallError({ method, message: `ChatSession.${method} failed`, cause })

/** `subscribe`'s value as a byte stream, whichever form it crossed the RPC boundary in. */
const subscription = <E>(body: ReadableStream<Uint8Array> | Stream.Stream<Uint8Array, E>) =>
	body instanceof ReadableStream
		? body
		: Stream.toReadableStream(Stream.mapError(body, callFailed("subscribe")))

/**
 * A client over one of alchemy's RPC stubs: a call that failed across the RPC boundary is kept as
 * a `ChatSessionCallError`.
 */
export const chatSessionClient = <E>(rpc: ChatSessionRpc<E>): ChatSessionClient => ({
	cursor: () => rpc.cursor().pipe(Effect.mapError(callFailed("cursor"))),
	running: () => rpc.running().pipe(Effect.mapError(callFailed("running"))),
	historySnapshot: () => rpc.historySnapshot().pipe(Effect.mapError(callFailed("historySnapshot"))),
	history: () => rpc.history().pipe(Effect.mapError(callFailed("history"))),
	since: (cursor) => rpc.since(cursor).pipe(Effect.mapError(callFailed("since"))),
	subscribe: (cursor) =>
		rpc
			.subscribe(cursor)
			.pipe(Effect.mapBoth({ onSuccess: subscription, onFailure: callFailed("subscribe") })),
	append: (event) => rpc.append(event).pipe(Effect.mapError(callFailed("append"))),
	beginTurn: (input) => rpc.beginTurn(input).pipe(Effect.mapError(callFailed("beginTurn"))),
	settleProposal: (input) => rpc.settleProposal(input).pipe(Effect.mapError(callFailed("settleProposal"))),
	holdsTurn: (messageId) => rpc.holdsTurn(messageId).pipe(Effect.mapError(callFailed("holdsTurn"))),
	endTurn: (messageId) => rpc.endTurn(messageId).pipe(Effect.mapError(callFailed("endTurn"))),
	abort: (reason, target) => rpc.abort(reason, target).pipe(Effect.mapError(callFailed("abort"))),
	erase: (input) => rpc.erase(input).pipe(Effect.mapError(callFailed("erase"))),
})

/** A client over a Promise-shaped stub: an in-process session, or a test's fake. */
export const chatSessionClientFromStub = (stub: ChatSessionStub): ChatSessionClient => {
	const call =
		<Args extends ReadonlyArray<unknown>, A>(method: string, run: (...args: Args) => Promise<A>) =>
		(...args: Args) =>
			Effect.tryPromise({ try: () => run(...args), catch: callFailed(method) })
	return {
		cursor: call("cursor", () => stub.cursor()),
		running: call("running", () => stub.running()),
		historySnapshot: call("historySnapshot", () => stub.historySnapshot()),
		history: call("history", () => stub.history()),
		since: call("since", (cursor: number) => stub.since(cursor)),
		subscribe: call("subscribe", (cursor: number) => stub.subscribe(cursor)),
		append: call("append", (event: Parameters<ChatSessionStub["append"]>[0]) => stub.append(event)),
		beginTurn: call("beginTurn", (input: Parameters<ChatSessionStub["beginTurn"]>[0]) =>
			stub.beginTurn(input),
		),
		settleProposal: call("settleProposal", (input: ChatProposalSettlement) => stub.settleProposal(input)),
		holdsTurn: call("holdsTurn", (messageId: string) => stub.holdsTurn(messageId)),
		endTurn: call("endTurn", (messageId: string) => stub.endTurn(messageId)),
		abort: call("abort", (reason?: ChatAbortReason, target?: ChatAbortTarget) =>
			stub.abort(reason, target),
		),
		erase: call("erase", (input: Parameters<ChatSessionStub["erase"]>[0]) => stub.erase(input)),
	}
}
