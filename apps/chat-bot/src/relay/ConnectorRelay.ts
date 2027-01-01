/**
 * `ConnectorRelay` — one Durable Object per conversation, which owns everything an inbound event
 * causes: resolving the org, claiming the turn, and streaming the answer back for as long as it
 * takes.
 *
 * It exists because of where the alternative would run. A socket connector has exactly ONE
 * `ConnectorSocket` for the whole deployment — every org, every workspace, one object holding one
 * connection — and its steps run in arrival order, so a turn relayed there would either block the
 * next frame behind a minutes-long model run or pile every concurrent turn in the system into the
 * object that must not fall over. Addressing a relay by conversation gives each turn its own
 * object, its own memory and its own failure, and leaves the socket doing nothing but the socket.
 *
 * It is also what keeps the I/O honest: a relayed turn's stream, its edits and its database call
 * all happen inside one Durable Object's own context. No promise crosses back into the request
 * that delivered the event — a shared one resumed from another request's I/O context is how this
 * codebase has broken workerd before.
 *
 * It holds two things between events: which conversations the bot opened itself, which is what
 * lets a message in one of them be answered without mentioning the bot, and a checkpoint of the
 * messages each relayed turn has posted, so a turn whose object was evicted still gets its final
 * answer (`./settle.ts`). Everything else — the transcript, the claim on a running turn — is the
 * chat session's.
 */
import { BoundChatSessions, type ChatSessionNamespace } from "@maple/backend-platform/chat-sessions"
import type { ChatConversation, InboundEvent } from "@maple/chat-platform"
import { summarizeCause } from "@maple/backend-platform/describe-cause"
import * as Alchemy from "alchemy"
import * as Cloudflare from "@alchemy.run/cloudflare"
import { Number as Num, DateTime, Array as Arr, Clock, Context, Effect, Result, Schema } from "effect"
import { ConversationNotRecorded, FOLLOW_UP_WINDOW_MS } from "./conversation.ts"
import type { RelayTurnCheckpoint, SettleOutcome } from "./settle.ts"
import { connectorConversationRelayName, connectorRelayByName } from "./stub.ts"

/** What this object reads off its Durable Object state. Turn checkpoints go through the ledger. */
interface ConnectorRelayState {
	readonly storage: {
		get<A>(key: string): Promise<A | undefined>
		put(key: string, value: number): Promise<void>
		list<A>(options: { readonly prefix: string }): Promise<Map<string, A>>
		delete(keys: Array<string>): Promise<number>
	}
	waitUntil(promise: Promise<unknown>): void
}

/**
 * Turn checkpoints and the durable jobs that wake this object, each write committed together with
 * the job it implies. Alchemy callbacks in the isolate (`durableLedger`); a test stands in for them.
 */
export interface ConnectorRelayLedger {
	/** Store the checkpoint and schedule its turn job, in one transaction. */
	readonly record: (
		key: string,
		checkpoint: RelayTurnCheckpoint,
	) => Effect.Effect<void, ConnectorRelayStorageError>
	/** Drop the checkpoint and cancel its turn job, in one transaction. */
	readonly forget: (key: string) => Effect.Effect<void, ConnectorRelayStorageError>
	/** The stored checkpoint, or `undefined` once the turn was forgotten. */
	readonly read: (key: string) => Effect.Effect<unknown, ConnectorRelayStorageError>
	/** Run the turn job again after {@link KEEP_ALIVE_MS}, if the checkpoint is still stored. */
	readonly revisit: (key: string) => Effect.Effect<void, ConnectorRelayStorageError>
	/** Run the keep-alive job after {@link KEEP_ALIVE_MS}. */
	readonly keepAlive: Effect.Effect<void, ConnectorRelayStorageError>
}

/**
 * Where the one durable fact lives, under the conversation it is about.
 *
 * Keyed rather than a bare flag because an object is addressed by CHANNEL: a platform that models
 * a thread as a coordinate inside a channel puts every one of that channel's threads on this
 * object, and a flag would make the first thread the bot opened speak for all of them.
 */
const OPENED_PREFIX = "opened:"
const openedKey = (conversationKey: string): string => `${OPENED_PREFIX}${conversationKey}`

/**
 * A marker holds when it was last written and lapses after this long. Reads refresh it, so only a
 * conversation nobody has spoken in unaddressed for a week stops being the bot's.
 */
export const OPENED_MARKER_TTL_MS = Num.multiply(7, FOLLOW_UP_WINDOW_MS)
/** A live marker is rewritten at most this often, so a busy thread is not a write per message. */
const OPENED_MARKER_REFRESH_MS = FOLLOW_UP_WINDOW_MS

/** When a marker was written; `true` is a marker from before markers held a time. */
const markerAge = (marker: unknown, now: number): number | "legacy" | undefined =>
	marker === true ? "legacy" : typeof marker === "number" ? Num.subtract(now, marker) : undefined

/** One checkpoint per turn: a channel whose threads are conversations can relay several at once. */
export const TURN_PREFIX = "turn:"
const turnKey = (checkpoint: RelayTurnCheckpoint): string =>
	`${TURN_PREFIX}${checkpoint.sessionId}:${checkpoint.turnMessageId}`

/**
 * The half of a turn's ports that the relay OBJECT answers, rather than the database or the
 * platform.
 *
 * Declared here, structurally, rather than imported from `./turn.ts`: that module reaches the
 * connector registry and the database, and this file is evaluated when Cloudflare validates the
 * uploaded script. `run.ts` is where the two halves meet.
 */
export interface ConnectorRelayPorts {
	readonly announceUnlinked: Effect.Effect<boolean>
	readonly ownsConversation: (conversationKey: string) => Effect.Effect<boolean>
	readonly rememberConversation: (
		conversation: ChatConversation,
	) => Effect.Effect<void, ConversationNotRecorded>
}

/**
 * How often a relaying object wakes itself.
 *
 * An outbound fetch never keeps a Durable Object alive and an object with no incoming event is
 * evicted inside a couple of minutes, so a turn nobody is streaming FROM this object would be cut
 * off mid-answer. A due job is that incoming event, and it is the same 30 seconds the chat session
 * itself uses for the same reason.
 */
export const KEEP_ALIVE_MS = Num.multiply(30, 1000)

/** The heavy half, loaded on first use (see `run`); a parameter so a test can stand in for it. */
export type ConnectorRelayRuntime = Pick<typeof import("./run.ts"), "runInboundEvent" | "settleInboundTurn">

/** How long a workspace that nobody has linked goes unmentioned in this conversation. */
const UNLINKED_NOTICE_INTERVAL_MS = Num.multiply(Num.multiply(60, 60), 1000)

/** A Durable Object storage call that rejected. */
export class ConnectorRelayStorageError extends Schema.TaggedError<ConnectorRelayStorageError>()(
	"@maple/chat-bot/ConnectorRelayStorageError",
	{ operation: Schema.String, message: Schema.String, cause: Schema.Defect() },
) {}

/** The heavy half could not be loaded. */
class ConnectorRelayRunFailed extends Schema.TaggedError<ConnectorRelayRunFailed>()(
	"@maple/chat-bot/ConnectorRelayRunFailed",
	{ operation: Schema.String, message: Schema.String, cause: Schema.Defect() },
) {}

const STORAGE_ERROR = "@maple/chat-bot/ConnectorRelayStorageError"

const storageCall = <A>(operation: string, call: () => Promise<A>) =>
	Effect.tryPromise({
		try: call,
		catch: (cause) =>
			new ConnectorRelayStorageError({
				operation,
				message: `The relay object's storage ${operation} failed`,
				cause,
			}),
	})

/** A storage failure the relay carries on through: logged, never raised. */
const logStorageFailure = (error: ConnectorRelayStorageError) =>
	Effect.logWarning("Chat relay storage call failed").pipe(
		Effect.annotateLogs({ "error.type": error._tag, "maple.chat.storage_operation": error.operation }),
	)

/** The heavy half, imported on first use. `import()` is the one Promise here; it fails typed. */
const loadRuntime: Effect.Effect<ConnectorRelayRuntime, ConnectorRelayRunFailed> = Effect.tryPromise({
	try: () => import("./run.ts"),
	catch: (cause) =>
		new ConnectorRelayRunFailed({
			operation: "load",
			message: "The relay's run module failed to load",
			cause,
		}),
})

/** Drop lapsed `opened:` markers; stamp legacy `true` ones now so they lapse a TTL from here. */
const sweepOpened = (storage: ConnectorRelayState["storage"]): Effect.Effect<void> =>
	Effect.gen(function* () {
		const now = yield* Clock.currentTimeMillis
		const markers = yield* storageCall("list", () => storage.list<unknown>({ prefix: OPENED_PREFIX }))

		const entries = Array.from(markers)
		const lapsed = Arr.filterMap(entries, ([key, marker]) => {
			const age = markerAge(marker, now)
			return age === undefined || (age !== "legacy" && age > OPENED_MARKER_TTL_MS)
				? Result.succeed(key)
				: Result.failVoid
		})
		const legacy = Arr.filterMap(entries, ([key, marker]) =>
			marker === true ? Result.succeed(key) : Result.failVoid,
		)
		// A storage delete takes at most 128 keys.
		yield* Effect.forEach(
			Arr.chunksOf(lapsed, 128),
			(keys) => storageCall("delete", () => storage.delete(keys)),
			{ discard: true },
		)
		yield* Effect.forEach(legacy, (key) => storageCall("put", () => storage.put(key, now)), {
			discard: true,
		})
	}).pipe(Effect.catchTag(STORAGE_ERROR, logStorageFailure))

export class ConnectorRelay {
	/** How many events this activation is still working on. Zero lets the keep-alive lapse. */
	private live = 0
	/** Whether a keep-alive job is pending; set once per lapse so a busy channel never postpones it. */
	private keepingAlive = false
	/** Checkpoints this activation is relaying; one stored but not here is an evicted turn's. */
	private readonly relaying = new Set<string>()
	/** Turns that ended while a job was between its checkpoint read and its decision. */
	private readonly ended = new Set<string>()
	/** Jobs between their checkpoint read and their decision. */
	private deciding = 0
	private unlinkedNoticeAt: number | undefined

	constructor(
		private readonly ctx: ConnectorRelayState,
		private readonly env: Record<string, unknown>,
		private readonly ledger: ConnectorRelayLedger,
		private readonly runtime: Effect.Effect<ConnectorRelayRuntime, ConnectorRelayRunFailed> = loadRuntime,
		/** maple-ai's `ChatSession` namespace, which the Worker binds cross-script. */
		private readonly chatSessions?: ChatSessionNamespace,
	) {}

	/**
	 * Take the event and answer at once.
	 *
	 * The caller is the socket, which must be back to reading frames in milliseconds; the work runs
	 * on this object's own context and outlives the call, exactly as a chat turn outlives the
	 * request that begins it.
	 */
	deliver(event: InboundEvent): Effect.Effect<void> {
		return Effect.sync(() => {
			this.live = Num.increment(this.live)
			if (!this.keepingAlive) {
				this.keepingAlive = true
				this.ctx.waitUntil(Effect.runPromise(this.armKeepAlive))
			}
			this.ctx.waitUntil(Effect.runPromise(this.run(event)))
		})
	}

	/** The keep-alive job: re-armed while this activation has work, left to lapse once it has none. */
	keepAliveDue(): Effect.Effect<void> {
		return Effect.suspend(() => {
			if (this.live > 0) return this.armKeepAlive
			this.keepingAlive = false
			return this.sweepOpened
		})
	}

	/**
	 * A turn's job. A turn this activation relays is only looked at again later; one it does not is
	 * an evicted activation's, and is settled here. A forgotten turn's job has nothing left to do.
	 */
	turnDue(key: string): Effect.Effect<void> {
		const decide = Effect.suspend(() => {
			this.deciding = Num.increment(this.deciding)
			return this.ledger.read(key).pipe(
				Effect.map((checkpoint) => ({ checkpoint, live: this.relaying.has(key) })),
				Effect.ensuring(Effect.sync(() => this.decided())),
			)
		})
		return decide.pipe(
			Effect.flatMap(({ checkpoint, live }) =>
				checkpoint === undefined
					? Effect.void
					: live
						? this.ledger.revisit(key)
						: this.settle(key, checkpoint),
			),
			Effect.catchTag(STORAGE_ERROR, logStorageFailure),
		)
	}

	/** With no job left holding a checkpoint it read, no ended turn can be taken for an evicted one. */
	private decided(): void {
		this.deciding = Num.decrement(this.deciding)
		if (this.deciding > 0) return
		this.ended.forEach((key) => this.relaying.delete(key))
		this.ended.clear()
	}

	/**
	 * What this object gives the turn it is running: the three answers only the object can give.
	 *
	 * Named and public so it can be driven without the heavy half — everything the turn itself
	 * needs is behind a dynamic import, and these are the part of it this class owns.
	 */
	relayPorts(event: InboundEvent): ConnectorRelayPorts {
		return {
			announceUnlinked: Effect.sync(() => this.takeUnlinkedNotice()),
			ownsConversation: (conversationKey) => this.opened(conversationKey),
			rememberConversation: (conversation) => this.rememberOpened(event, conversation),
		}
	}

	/** Called on the conversation's own object, by whichever object opened it. */
	remember(conversationKey: string): Effect.Effect<void, ConnectorRelayStorageError> {
		return Effect.flatMap(Clock.currentTimeMillis, (now) =>
			storageCall("put", () => this.ctx.storage.put(openedKey(conversationKey), now)),
		)
	}

	/**
	 * A store that cannot be read answers "not ours", which is mention-only, never a failed event.
	 * A lapsed marker is not ours either; a live one older than a day is stamped again.
	 */
	private opened(conversationKey: string): Effect.Effect<boolean> {
		const storage = this.ctx.storage
		const refresh = this.remember(conversationKey)
		return Effect.gen(function* () {
			const now = yield* Clock.currentTimeMillis
			const marker = yield* storageCall("get", () => storage.get<unknown>(openedKey(conversationKey)))
			const age = markerAge(marker, now)
			if (age === undefined || (age !== "legacy" && age > OPENED_MARKER_TTL_MS)) return false
			if (age === "legacy" || age > OPENED_MARKER_REFRESH_MS) {
				yield* refresh.pipe(Effect.catchTag(STORAGE_ERROR, logStorageFailure))
			}
			return true
		}).pipe(Effect.catchTag(STORAGE_ERROR, (error) => logStorageFailure(error).pipe(Effect.as(false))))
	}

	/**
	 * Drop the markers that lapsed, once this activation has gone idle. A marker from before markers
	 * held a time is stamped now, so it lapses a TTL from here rather than never.
	 */
	private readonly sweepOpened: Effect.Effect<void> = Effect.suspend(() => sweepOpened(this.ctx.storage))

	/**
	 * Record a conversation the bot just opened, wherever it belongs.
	 *
	 * A conversation the platform gave its own address — a thread that is a channel — is another
	 * object's, and is reached by RPC. One that lives inside the channel this event arrived in is
	 * this object's own, and writing it here rather than through a stub is not an optimization: a
	 * Durable Object calling itself is how a request deadlocks behind its own input gate.
	 *
	 * A write that fails reaches the turn as `ConversationNotRecorded` rather than being reported
	 * here: it costs the follow-ups AFTER this answer and must never cost the answer, and the turn
	 * is where a log carries the org, the session and the span it belongs to.
	 */
	private rememberOpened(
		event: InboundEvent,
		conversation: ChatConversation,
	): Effect.Effect<void, ConversationNotRecorded> {
		const here = "channelId" in event ? event.channelId : undefined
		const name = connectorConversationRelayName(event.connector, conversation.target)
		const write: Effect.Effect<void, ConnectorRelayStorageError> =
			here === conversation.target.channelId
				? this.remember(conversation.conversationKey)
				: Effect.try({
						try: () => connectorRelayByName(this.env, name),
						catch: (cause) =>
							new ConnectorRelayStorageError({
								operation: "resolveConversationRelay",
								message: "The conversation's relay object could not be resolved",
								cause,
							}),
					}).pipe(
						// No namespace bound: nothing to write to, and the answer still goes out.
						Effect.flatMap((relay) =>
							relay === undefined
								? Effect.void
								: relay.remember(conversation.conversationKey).pipe(
										Effect.mapError(
											(cause) =>
												new ConnectorRelayStorageError({
													operation: "rememberRemoteConversation",
													message:
														"The conversation's relay object could not record it",
													cause,
												}),
										),
									),
						),
					)
		return write.pipe(
			Effect.mapError(
				(cause) =>
					new ConversationNotRecorded({
						conversationKey: conversation.conversationKey,
						message: "The conversation's relay object did not record that the bot opened it",
						cause,
					}),
			),
		)
	}

	/** A failed schedule leaves no job to clear the flag, so it falls here and the next event re-arms. */
	private readonly armKeepAlive: Effect.Effect<void> = Effect.suspend(() => this.ledger.keepAlive).pipe(
		Effect.catchTag(STORAGE_ERROR, (error) =>
			logStorageFailure(error).pipe(
				Effect.andThen(Effect.sync(() => void (this.keepingAlive = false))),
			),
		),
	)

	/**
	 * Everything below this line is behind a dynamic import: it reaches the connector registry, the
	 * agent's wire contract and the database, and none of that should be evaluated when Cloudflare
	 * validates the uploaded script.
	 */
	private run(event: InboundEvent): Effect.Effect<void> {
		// The run that recorded a checkpoint is the one that clears it, whatever ended the turn.
		let recorded: string | undefined
		const recordTurn = (checkpoint: RelayTurnCheckpoint) =>
			Effect.suspend(() => {
				recorded = turnKey(checkpoint)
				return this.recordTurn(checkpoint)
			})
		// A handed-off turn keeps its checkpoint and leaves `relaying`, so its next job settles it.
		const handOffTurn = (checkpoint: RelayTurnCheckpoint) =>
			Effect.sync(() => {
				const key = turnKey(checkpoint)
				if (recorded === key) recorded = undefined
				this.relaying.delete(key)
			})
		return this.runtime.pipe(
			Effect.flatMap(({ runInboundEvent }) =>
				runInboundEvent(
					{
						env: this.env,
						chatSessions: this.chatSessions,
						...this.relayPorts(event),
						recordTurn,
						handOffTurn,
					},
					event,
				),
			),
			// Summarized, never rendered: the cause can carry the conversation.
			Effect.catchCause((cause) =>
				Effect.logError("Chat relay event failed").pipe(
					Effect.annotateLogs({ "error.type": summarizeCause(cause) }),
				),
			),
			Effect.ensuring(
				Effect.suspend(() => (recorded === undefined ? Effect.void : this.forgetTurn(recorded))).pipe(
					Effect.andThen(Effect.sync(() => (this.live = Num.decrement(this.live)))),
				),
			),
		)
	}

	/** Kept only while the session is still running the turn; cleared however else it ends. */
	private settle(key: string, checkpoint: unknown): Effect.Effect<void, ConnectorRelayStorageError> {
		return this.runtime.pipe(
			Effect.flatMap(({ settleInboundTurn }) =>
				settleInboundTurn(
					{
						env: this.env,
						chatSessions: this.chatSessions,
						recordTurn: (next) => this.recordTurn(next),
					},
					checkpoint,
				),
			),
			// A settle that failed is cleared like a finished one, as it always was.
			Effect.catchCause((cause) =>
				Effect.logError("Chat relay settle failed").pipe(
					Effect.annotateLogs({ "error.type": summarizeCause(cause) }),
					Effect.as<SettleOutcome>("done"),
				),
			),
			Effect.flatMap((outcome) =>
				outcome === "done" ? this.ledger.forget(key) : this.ledger.revisit(key),
			),
			// A settle that re-records the turn marks it live; it is not, once the settle returns.
			Effect.ensuring(Effect.sync(() => void this.relaying.delete(key))),
		)
	}

	/** Marked before the write, so a job meanwhile does not take a live turn for an evicted one. */
	private recordTurn(checkpoint: RelayTurnCheckpoint): Effect.Effect<void> {
		const key = turnKey(checkpoint)
		return Effect.suspend(() => {
			this.relaying.add(key)
			return this.ledger.record(key, checkpoint)
		}).pipe(Effect.catchTag(STORAGE_ERROR, logStorageFailure))
	}

	/**
	 * The checkpoint and its job go together. The key stays in `relaying` while a job is deciding:
	 * one that read the checkpoint before this delete must still see a live turn. A forget that
	 * failed rolled both back, so the key leaves and the surviving job settles the turn.
	 */
	private forgetTurn(key: string): Effect.Effect<void> {
		return this.ledger.forget(key).pipe(
			Effect.andThen(
				Effect.sync(() => {
					if (this.deciding > 0) this.ended.add(key)
					else this.relaying.delete(key)
				}),
			),
			Effect.catchTag(STORAGE_ERROR, (error) =>
				logStorageFailure(error).pipe(
					Effect.andThen(Effect.sync(() => void this.relaying.delete(key))),
				),
			),
		)
	}

	/**
	 * Whether this conversation should be told its workspace is not linked, and record that it was.
	 *
	 * In memory rather than in storage: the point is not to repeat it on every mention in a busy
	 * channel, and an evicted object costing one extra notice an hour is cheaper than a write per
	 * mention.
	 */
	private takeUnlinkedNotice(): boolean {
		const now = DateTime.nowUnsafe().epochMilliseconds
		if (
			this.unlinkedNoticeAt !== undefined &&
			Num.subtract(now, this.unlinkedNoticeAt) < UNLINKED_NOTICE_INTERVAL_MS
		) {
			return false
		}
		this.unlinkedNoticeAt = now
		return true
	}
}

export interface ConnectorRelayApi {
	readonly deliver: (event: InboundEvent) => Effect.Effect<void>
	readonly remember: (conversationKey: string) => Effect.Effect<void, ConnectorRelayStorageError>
}

const storageFailed = (operation: string) => (cause: unknown) =>
	new ConnectorRelayStorageError({
		operation,
		message: `The relay object's storage ${operation} failed`,
		cause,
	})

/**
 * The ledger on alchemy's callbacks: a checkpoint and its job commit in one storage transaction, and
 * the job store keeps the native alarm on the earliest one. `runtime` is the instance's own context,
 * captured at activation, because the turns run detached on `waitUntil`.
 */
const durableLedger = (
	state: Cloudflare.DurableObjectState["Service"],
	turnJob: Alchemy.Callback<string>,
	keepAliveJob: Alchemy.Callback<null>,
	runtime: Context.Context<Alchemy.RuntimeContext>,
): ConnectorRelayLedger => {
	const inContext = <A, E>(operation: string, effect: Effect.Effect<A, E, Alchemy.RuntimeContext>) =>
		effect.pipe(Effect.mapError(storageFailed(operation)), Effect.provideContext(runtime))
	const again = { after: KEEP_ALIVE_MS }
	// A re-arm from inside a job inherits its retry budget, so without a rising `progress` cursor
	// alchemy backs every successful re-arm off and parks the job after eight.
	const rearm = <P>(job: Alchemy.Callback<P>, id: string, payload: P) =>
		Effect.flatMap(Clock.currentTimeMillis, (progress) =>
			job.schedule(id, { ...again, payload, progress }),
		)
	return {
		record: (key, checkpoint) =>
			inContext(
				"record",
				state.storage.transaction(
					state.storage
						.put(key, checkpoint)
						.pipe(Effect.andThen(turnJob.schedule(key, { ...again, payload: key }))),
				),
			),
		forget: (key) =>
			inContext(
				"forget",
				state.storage.transaction(
					state.storage.delete(key).pipe(Effect.andThen(turnJob.cancel(key))),
				),
			),
		read: (key) => inContext("get", state.storage.get(key)),
		revisit: (key) =>
			inContext(
				"revisit",
				state.storage.transaction(
					state.storage
						.get(key)
						.pipe(
							Effect.flatMap((stored) =>
								stored === undefined ? Effect.void : rearm(turnJob, key, key),
							),
						),
				),
			),
		keepAlive: inContext("keepAlive", rearm(keepAliveJob, "keep-alive", null)),
	}
}

/**
 * One activation, in alchemy's two phases: the outer Effect resolves the state, env and the chat
 * session namespace (the Worker provides it, `worker.ts`) — it also runs at plan time against a
 * mock state, so it must not touch storage — and the inner one registers the jobs and returns the
 * object's methods as Effects, which alchemy's bridge runs per RPC call.
 */
export const activateConnectorRelay = Effect.map(
	Effect.all([Cloudflare.DurableObjectState, Cloudflare.WorkerEnvironment, BoundChatSessions]),
	([state, env, chatSessions]) =>
		Effect.gen(function* () {
			// The handlers reach `relay` only when a job runs, after it is built below.
			const turnJob = yield* Alchemy.makeCallback("relay-turn", (key: string) =>
				Effect.suspend(() => relay.turnDue(key)),
			)
			const keepAliveJob = yield* Alchemy.makeCallback("relay-keep-alive", (_: null) =>
				Effect.suspend(() => relay.keepAliveDue()),
			)
			const runtime = yield* Effect.context<Alchemy.RuntimeContext>()
			const ledger = durableLedger(state, turnJob, keepAliveJob, runtime)
			const relay = new ConnectorRelay(state.raw, env, ledger, loadRuntime, chatSessions)
			// Every checkpoint stored at activation is a dead activation's. Scheduling each one covers
			// the ones written before checkpoints had jobs; for the rest it only brings the job forward.
			const stored = yield* state.storage.list({ prefix: TURN_PREFIX })
			yield* Effect.forEach(stored.keys(), (key) => turnJob.schedule(key, { after: 0, payload: key }), {
				discard: true,
			}).pipe(
				Effect.catchTag("CallbackError", (error) =>
					logStorageFailure(storageFailed("schedule")(error)),
				),
			)
			return {
				deliver: (event) => relay.deliver(event),
				remember: (conversationKey) => relay.remember(conversationKey),
			} satisfies ConnectorRelayApi
		}).pipe(
			// The per-instance activation is this object's entry point; jobs live in its SQLite and alarm.
			// oxlint-disable-next-line effecttsgo/strict-effect-provide -- alchemy's documented DO callbacks wiring
			Effect.provide(Cloudflare.DurableObjectCallbacks),
		),
)

/** The Durable Object: one per conversation, hosted by this Worker. */
export class ConnectorRelayObject extends Cloudflare.DurableObject<ConnectorRelayObject, ConnectorRelayApi>()(
	"ConnectorRelay",
) {}

// The activation's requirements are named rather than inferred, exactly as `ConnectorSocket`'s
// are: `.make` discharges `DurableObjectServices` through its own `Exclude`, while inference would
// widen them into the layer's requirements and surface them in `alchemy.run.ts`.
export const ConnectorRelayLive = ConnectorRelayObject.make<
	Cloudflare.DurableObjectState | Cloudflare.WorkerEnvironment | BoundChatSessions
>(activateConnectorRelay)
