/**
 * `ConnectorSocket` — one Durable Object per socket-ingress connector, holding
 * that connector's single long-lived connection.
 *
 * It is generic on purpose. It owns a socket, a timer and a little storage, and
 * every decision about what to write, what an incoming frame meant and when to
 * give up belongs to the connector's own state machine. Adding a platform that
 * also needs a socket adds a directory to `@maple/chat-platform`, not a second
 * Durable Object.
 *
 * **It stays resident, and that is the cost of the feature.** Hibernation only
 * covers sockets the platform hands the object (`state.acceptWebSocket`); a
 * socket the object dials out itself keeps the object in memory for as long as
 * it is open. One resident object per socket connector is what a mention
 * costs — a chat platform that delivers events by webhook needs none of this,
 * which is why the ingress contract has two kinds.
 *
 * What one step of a connector's protocol CAUSES lives in `./driver.ts`, where a
 * fake connector drives it without workerd. What is left here is the socket, the
 * alarm and the storage keys. The lifecycle this class owns on top of that
 * (when to dial, how long a dial may take to open, when a heartbeat is due) is
 * covered by `./ConnectorSocket.test.ts` against a fake state and socket.
 *
 * All socket I/O happens inside this object: the socket is created here, its
 * handlers run here under the object's own `waitUntil`, and no promise crosses
 * back into whichever request asked for the connection. A shared promise
 * resolved from another request's I/O context is how this codebase has broken
 * workerd before.
 */
import type {
	ChatConnectorId,
	ConnectorConfig,
	SocketDirective,
	SocketIngress,
	SocketStep,
} from "@maple/chat-platform"
import { connectors } from "@maple/chat-platform/connectors"
import { summarizeCause } from "@maple/backend/platform/describe-cause"
import { workerEnvLayer } from "@maple/infra/worker-runtime"
import * as Cloudflare from "@alchemy.run/cloudflare"
import {
	Number as Num,
	DateTime,
	Clock,
	Effect,
	Layer,
	Option,
	Schema,
	Semaphore,
	Array as Arr,
} from "effect"
import { FetchHttpClient } from "effect/http"
import { resolveConnectorConfig, type IngressConnector } from "../config.ts"
import { InboundHandler } from "../inbound.ts"
import { ConnectorRelayObject } from "../relay/ConnectorRelay.ts"
import type { ConnectorRelayClient } from "../relay/stub.ts"
import { applyStep, reconnectDelayMs, SocketStateNotWritten } from "./driver.ts"

/** What this object reads off its Durable Object state. */
interface ConnectorSocketState {
	readonly storage: {
		get<T>(key: string): Promise<T | undefined>
		put<T>(key: string, value: T): Promise<void>
		delete(key: string): Promise<boolean>
		setAlarm(scheduledTime: number): Promise<void>
	}
	waitUntil(promise: Promise<unknown>): void
	blockConcurrencyWhile<T>(callback: () => Promise<T>): Promise<T>
}

/**
 * Storage keys. `connectorId` is here because a Durable Object cannot recover
 * its own name, and the alarm has to know which connector it is waking up for.
 */
const KEY = {
	connectorId: "connectorId",
	/** The connector's own state, opaque to this object. */
	protocol: "protocol",
	/** When the connector last asked to be called back. */
	heartbeatAt: "heartbeatAt",
	/** Not before this instant, after a failed connection. */
	reconnectAt: "reconnectAt",
	/** Set by a fatal directive; nothing is attempted until it passes. */
	stoppedUntil: "stoppedUntil",
	attempt: "attempt",
} as const

/**
 * The alarm is also a watchdog. Even with no heartbeat due and no reconnect
 * pending it fires every minute, which is what brings the connection back after
 * the object is evicted or a deploy replaces it.
 */
const WATCHDOG_MS = 60_000

/** Never schedule an alarm closer than this, so a misbehaving step cannot spin. */
const MIN_ALARM_MS = 1_000

/**
 * How long a dialled socket may take to open. A connector's own handshake timer
 * starts in `onOpen`, so without this a socket that never opens is never noticed.
 */
export const OPEN_TIMEOUT_MS = 30_000

/** A connection that stayed up this long counts as established, and resets the backoff. */
const ESTABLISHED_MS = 60_000

/**
 * How long a fatal directive holds the connector down.
 *
 * A fatal close is a configuration problem — a rejected token, an intent the
 * application was never granted — so retrying it in seconds is a loop against
 * someone else's rate limiter. It is not permanent either: once the credential
 * is fixed, nobody should have to know that a Durable Object is holding a flag.
 * Four attempts a day is a signal in the logs rather than a flood, and it heals
 * itself.
 */
const STOP_RETRY_MS = Num.multiply(Num.multiply(Num.multiply(6, 60), 60), 1_000)

/** Close code for a directive that is not a reconnect: an ordinary, final close. */
const NORMAL_CLOSE = 1_000

/** The services one step needs. Rebuilt per step, and both are a value each. */
const stepLayer = (relays: ConnectorRelayClient) =>
	Layer.mergeAll(FetchHttpClient.layer, InboundHandler.layerFromRelays(relays))

/** A call into the object that rejected: the RPC caller (the cron) sees it as a typed failure. */
export class ConnectorSocketCallFailed extends Schema.TaggedError<ConnectorSocketCallFailed>()(
	"@maple/chat-bot/ConnectorSocketCallFailed",
	{ operation: Schema.String, message: Schema.String, cause: Schema.Defect() },
) {}

/** A socket that threw on `close`; it is dropped all the same. */
class ConnectorSocketCloseRefused extends Schema.TaggedError<ConnectorSocketCloseRefused>()(
	"@maple/chat-bot/ConnectorSocketCloseRefused",
	{ message: Schema.String, cause: Schema.Defect() },
) {}

const socketCall = <A>(operation: string, call: () => Promise<A>) =>
	Effect.tryPromise({
		try: call,
		catch: (cause) =>
			new ConnectorSocketCallFailed({
				operation,
				message: `The connector socket's ${operation} failed`,
				cause,
			}),
	})

/**
 * The frame, if it is one this host can carry.
 *
 * The socket contract is text frames: a binary one belongs to an encoding the
 * connector did not ask for, and passing it on as a string would corrupt it.
 */
// BOUNDARY: a socket message's payload, narrowed here before it reaches a connector.
const textFrame = (data: unknown): string | undefined => (typeof data === "string" ? data : undefined)

/**
 * The URL to dial, if it is one this host will carry a credential over.
 *
 * Two things are being refused. A connector's connect URL is wire-influenced —
 * a resumable session's host comes back from the platform — and `new WebSocket`
 * THROWS on a URL it cannot parse; thrown inside `blockConcurrencyWhile` that
 * resets the object, and the alarm would bring it straight back to the same
 * value, so parsing here turns a bad URL into one backed-off reconnect rather
 * than a reset loop.
 *
 * And `wss:` only. Every socket connector authenticates over its connection —
 * that is what its `requiredConfig` secrets are for — so a `ws:` URL arriving
 * in persisted state would put a token on the wire in the clear. A connector
 * that genuinely needs plaintext should have to argue for it here.
 */
const socketUrl = (url: string): string | undefined => {
	if (!URL.canParse(url)) return undefined
	return new URL(url).protocol === "wss:" ? url : undefined
}

interface ResolvedConnector {
	readonly connector: IngressConnector
	readonly ingress: SocketIngress
	readonly config: ConnectorConfig
}

/** One step of the connector's protocol, named by which input produced it. */
type RunStep = (
	ingress: SocketIngress,
	state: string,
	now: number,
	config: ConnectorConfig,
) => SocketStep<string>

export class ConnectorSocket {
	private socket: WebSocket | undefined
	/**
	 * Which connection the object is on.
	 *
	 * A socket the object closed deliberately still delivers a close event, and
	 * the reconnect it would ask for has already happened. Stamping every
	 * listener with the generation it was registered under is what makes those
	 * events cheap to drop.
	 */
	private generation = 0
	private connectedAt: number | undefined
	/** Whether this connection has lasted `ESTABLISHED_MS` and cleared the failure count. */
	private backoffCleared = false
	/** When a dialled socket that has not opened yet is given up on. */
	private openBy: number | undefined

	/**
	 * Steps run one at a time, in arrival order.
	 *
	 * A step reads the connector's state, transitions it and writes it back, with
	 * I/O in between — so two frames arriving together would both read the same
	 * state and the second would overwrite the first's. On this protocol that
	 * silently loses a sequence number or a session id. One permit, taken in
	 * registration order and before a step's first I/O, also keeps events reaching
	 * the handler in the order the socket delivered them.
	 */
	private readonly steps = Semaphore.makeUnsafe(1)

	/** The Worker env's `ConfigProvider`, which connector configuration resolves through. */
	private readonly configLayer: ReturnType<typeof workerEnvLayer>

	constructor(
		private readonly ctx: ConnectorSocketState,
		env: Record<string, unknown>,
		private readonly relays: ConnectorRelayClient,
		/** The connectors this object can be; the registry unless a test hands it a fake. */
		private readonly registry: ReadonlyArray<IngressConnector> = connectors,
	) {
		this.configLayer = workerEnvLayer(env)
	}

	private readonly storage = {
		get: <T>(key: string) => socketCall(`storage.get(${key})`, () => this.ctx.storage.get<T>(key)),
		put: <T>(key: string, value: T) =>
			socketCall(`storage.put(${key})`, () => this.ctx.storage.put(key, value)),
		delete: (key: string) => socketCall(`storage.delete(${key})`, () => this.ctx.storage.delete(key)),
		setAlarm: (at: number) => socketCall("storage.setAlarm", () => this.ctx.storage.setAlarm(at)),
	}

	/**
	 * Bring the connection up if it is not up, and make sure a timer is armed.
	 *
	 * Idempotent and cheap: this is called on every cron tick, for every
	 * socket-ingress connector that has its configuration.
	 */
	ensureConnected(connectorId: string): Effect.Effect<void, ConnectorSocketCallFailed> {
		return Effect.andThen(this.storage.put(KEY.connectorId, connectorId), this.tick)
	}

	/** The timer. Serves the heartbeat, the reconnect backoff and the watchdog. */
	alarm(): Effect.Effect<void, ConnectorSocketCallFailed> {
		return this.tick
	}

	/** The one place that decides what should be happening right now. */
	private readonly tick: Effect.Effect<void, ConnectorSocketCallFailed> = Effect.suspend(() => {
		return Effect.gen({ self: this }, function* () {
			const now = yield* Clock.currentTimeMillis
			const stoppedUntil = yield* this.storage.get<number>(KEY.stoppedUntil)
			if (stoppedUntil !== undefined && stoppedUntil > now) {
				yield* this.storage.setAlarm(stoppedUntil)
				return
			}
			if (stoppedUntil !== undefined) yield* this.storage.delete(KEY.stoppedUntil)

			if (this.socket === undefined) {
				const reconnectAt = yield* this.storage.get<number>(KEY.reconnectAt)
				if (reconnectAt === undefined || reconnectAt <= now) yield* this.connect
			} else if (this.connectedAt === undefined) {
				// Dialled and not open: no heartbeat is this connection's yet, only the open deadline.
				if (this.openBy !== undefined && this.openBy <= now) {
					yield* this.enqueue(this.generation, (_ingress, state) => ({
						state,
						directive: { _tag: "reconnect", closeCode: NORMAL_CLOSE },
					}))
				}
			} else {
				// Cleared here, not only on a directive: a connection lost to eviction or a deploy
				// sends none, and the next quick failure would back off from a stale count.
				if (!this.backoffCleared && Num.subtract(now, this.connectedAt) >= ESTABLISHED_MS) {
					this.backoffCleared = true
					yield* this.storage.delete(KEY.attempt)
				}
				const heartbeatAt = yield* this.storage.get<number>(KEY.heartbeatAt)
				if (heartbeatAt !== undefined && heartbeatAt <= now) {
					// Through the queue like any frame, so a heartbeat cannot interleave
					// with the state a frame arriving at the same moment is rewriting.
					yield* this.enqueue(this.generation, (ingress, state, at) => ingress.heartbeat(state, at))
				}
			}
			const armedAt = yield* Clock.currentTimeMillis
			yield* this.armAlarm(armedAt)
		})
	})

	/**
	 * Dial.
	 *
	 * Under `blockConcurrencyWhile` so a cron tick and an alarm arriving together
	 * cannot open two connections, and so the socket is created while the object
	 * holds its own context rather than in the middle of whichever call got here
	 * first. The runtime's callback takes a promise, so the dial runs to one there.
	 */
	private readonly connect: Effect.Effect<void, ConnectorSocketCallFailed> = Effect.suspend(() => {
		return Effect.gen({ self: this }, function* () {
			const resolved = yield* this.resolve
			if (Option.isNone(resolved)) return
			const context = yield* Effect.context()
			yield* socketCall("blockConcurrencyWhile", () =>
				this.ctx.blockConcurrencyWhile(() =>
					Effect.runPromiseWith(context)(this.dial(resolved.value)),
				),
			)
		})
	})

	private dial(resolved: ResolvedConnector): Effect.Effect<void, ConnectorSocketCallFailed> {
		return Effect.gen({ self: this }, function* () {
			if (this.socket !== undefined) return
			const state = yield* this.protocolState(resolved.ingress)
			const url = socketUrl(resolved.ingress.connectUrl(state, resolved.config))
			if (url === undefined) {
				yield* Effect.logError("Chat socket connect URL is not a WebSocket URL").pipe(
					Effect.annotateLogs({ "maple.chat.connector": resolved.connector.id }),
				)
				const at = yield* Clock.currentTimeMillis
				yield* this.applyDirective({ _tag: "reconnect", closeCode: NORMAL_CLOSE }, at)
				return
			}
			// A heartbeat stored by an evicted activation belongs to the dead connection: due
			// before this one's `onOpen` resets the protocol, it would judge the new socket stale.
			yield* this.storage.delete(KEY.heartbeatAt)
			this.open(url)
		})
	}

	/** Create the socket and wire its events into the step queue. */
	private open(url: string): void {
		const generation = (this.generation = Num.increment(this.generation))
		const socket = new WebSocket(url)
		this.socket = socket
		this.connectedAt = undefined
		this.backoffCleared = false
		this.openBy = Num.sum(DateTime.nowUnsafe().epochMilliseconds, OPEN_TIMEOUT_MS)
		socket.addEventListener("open", () => {
			if (generation !== this.generation) return
			this.connectedAt = DateTime.nowUnsafe().epochMilliseconds
			this.openBy = undefined
			this.ctx.waitUntil(this.ctx.storage.delete(KEY.reconnectAt))
			this.dispatch(generation, (ingress, current, now) => ingress.onOpen(current, now))
		})
		socket.addEventListener("message", (event) => {
			const frame = textFrame(event.data)
			if (frame === undefined) return
			this.dispatch(generation, (ingress, current, now, config) =>
				ingress.onFrame(current, frame, now, config),
			)
		})
		socket.addEventListener("close", (event) => {
			this.dispatch(generation, (ingress, current) =>
				ingress.onClose(current, event.code, event.reason),
			)
		})
		// An error event carries no code. `1006` is what an abnormally closed
		// connection reports, which is what this is.
		socket.addEventListener("error", () => {
			this.dispatch(generation, (ingress, current) => ingress.onClose(current, 1006, "socket error"))
		})
	}

	/**
	 * Queue a step on the object's own context, dropping it if the connection has
	 * already moved on — checked again inside `step`, because the generation can
	 * change while this one waits its turn. A socket event is the runtime's
	 * callback, so the step runs to a promise the object keeps alive.
	 */
	private dispatch(generation: number, run: RunStep): void {
		if (generation !== this.generation) return
		this.ctx.waitUntil(Effect.runPromise(this.enqueue(generation, run)))
	}

	/**
	 * Run a step once every step queued before it has run.
	 *
	 * A failed step is logged and never fails the queue: a step that took the
	 * queue down would leave every later one unrun, which is a connection that
	 * goes quiet rather than one that reconnects.
	 */
	private enqueue(generation: number, run: RunStep): Effect.Effect<void> {
		return this.step(generation, run).pipe(
			(effect) => this.steps.withPermit(effect),
			Effect.catchCause((cause) => Effect.logError("Chat socket step failed", cause)),
		)
	}

	private step(generation: number, run: RunStep): Effect.Effect<void, ConnectorSocketCallFailed> {
		return Effect.gen({ self: this }, function* () {
			const found = yield* this.resolve
			if (Option.isNone(found) || generation !== this.generation) return
			const resolved = found.value
			const now = yield* Clock.currentTimeMillis
			const state = yield* this.protocolState(resolved.ingress)
			const step = run(resolved.ingress, state, now, resolved.config)
			yield* applyStep(
				{
					connectorId: resolved.connector.id,
					// Guarded on the socket being open: workerd THROWS on a send to a
					// closed one, and a throw here would abort the step before the
					// state write below — losing the session to a race the protocol
					// notices anyway, at its next unacknowledged heartbeat.
					sink: {
						send: (frame) => {
							if (this.socket?.readyState === WebSocket.OPEN) this.socket.send(frame)
						},
					},
					store: {
						write: (next) =>
							Effect.tryPromise({
								try: () => this.ctx.storage.put(KEY.protocol, next),
								catch: (cause) =>
									new SocketStateNotWritten({
										connector: resolved.connector.id,
										message: "The connector's socket state could not be stored",
										cause,
									}),
							}),
					},
				},
				step,
			).pipe(
				// This object is the entry point for everything a socket frame causes:
				// nothing above it provides these services, so they are provided here.
				// oxlint-disable-next-line effecttsgo/strict-effect-provide -- the Durable Object step is the entry point (see above)
				Effect.provide(stepLayer(this.relays)),
				// A failed step is logged and the object carries on, exactly as it always did.
				Effect.catchCause((cause) =>
					Effect.logError("Chat socket step failed").pipe(
						Effect.annotateLogs({
							"maple.chat.connector": resolved.connector.id,
							"error.type": summarizeCause(cause),
						}),
					),
				),
			)
			if (step.heartbeatAt !== undefined) {
				yield* this.storage.put(KEY.heartbeatAt, step.heartbeatAt)
			}
			if (step.directive !== undefined) yield* this.applyDirective(step.directive, now)
			const armedAt = yield* Clock.currentTimeMillis
			yield* this.armAlarm(armedAt)
		})
	}

	private applyDirective(
		directive: SocketDirective,
		now: number,
	): Effect.Effect<void, ConnectorSocketCallFailed> {
		return Effect.gen({ self: this }, function* () {
			const established =
				this.connectedAt !== undefined && Num.subtract(now, this.connectedAt) >= ESTABLISHED_MS
			// Bump first: the close below delivers an event this object no longer wants.
			this.generation = Num.increment(this.generation)
			const closing = this.socket
			this.socket = undefined
			this.connectedAt = undefined
			this.openBy = undefined
			// Forgotten before the close: a socket that refuses it (one still connecting) is dropped anyway.
			yield* Effect.try({
				try: () =>
					closing?.close(directive._tag === "reconnect" ? directive.closeCode : NORMAL_CLOSE),
				catch: (cause) =>
					new ConnectorSocketCloseRefused({ message: "The socket refused a close", cause }),
			}).pipe(
				Effect.catch((error) =>
					Effect.logWarning(error.message).pipe(
						Effect.annotateLogs({
							"error.type": error._tag,
							"error.message": String(error.cause),
						}),
					),
				),
			)
			yield* this.storage.delete(KEY.heartbeatAt)

			if (directive._tag === "stop") {
				yield* this.storage.put(KEY.stoppedUntil, Num.sum(now, STOP_RETRY_MS))
				const connectorId = yield* this.storage.get<string>(KEY.connectorId)
				yield* Effect.logError(`Chat socket stopped: ${directive.reason}`).pipe(
					Effect.annotateLogs({ "maple.chat.connector": connectorId ?? "connector" }),
				)
				return
			}
			// Consecutive failures. A connection that stayed up past `ESTABLISHED_MS`
			// clears the count, so a long-lived socket dropping once retries promptly
			// rather than at whatever delay it reached months ago.
			const failures = established
				? 0
				: Num.increment((yield* this.storage.get<number>(KEY.attempt)) ?? 0)
			yield* this.storage.put(KEY.attempt, failures)
			// `failures - 1`, so the FIRST failure waits `RECONNECT_BASE_MS` — the
			// delay is indexed from zero, the count from one.
			yield* this.storage.put(KEY.reconnectAt, Num.sum(now, reconnectDelayMs(Num.decrement(failures))))
		})
	}

	/** The earliest thing the object is waiting for, never sooner than `MIN_ALARM_MS`. */
	private armAlarm(now: number): Effect.Effect<void, ConnectorSocketCallFailed> {
		return Effect.gen({ self: this }, function* () {
			const heartbeatAt = yield* this.storage.get<number>(KEY.heartbeatAt)
			const reconnectAt =
				this.socket === undefined ? yield* this.storage.get<number>(KEY.reconnectAt) : undefined
			const pending = Arr.filter(
				[Num.sum(now, WATCHDOG_MS), heartbeatAt, reconnectAt, this.openBy],
				(at): at is number => at !== undefined,
			)
			yield* this.storage.setAlarm(
				Num.ReducerMax.combine(Num.ReducerMin.combineAll(pending), Num.sum(now, MIN_ALARM_MS)),
			)
		})
	}

	private protocolState(ingress: SocketIngress): Effect.Effect<string, ConnectorSocketCallFailed> {
		return Effect.map(this.storage.get<string>(KEY.protocol), (stored) => stored ?? ingress.initialState)
	}

	/**
	 * Which connector this object is, and whether it can run.
	 *
	 * Missing configuration is not reported here: the trigger already skips a
	 * connector it has no credentials for, with one log line, so reaching this
	 * without them means the credentials were removed under a live connection.
	 */
	private readonly resolve: Effect.Effect<Option.Option<ResolvedConnector>, ConnectorSocketCallFailed> =
		Effect.suspend(() => {
			return Effect.gen({ self: this }, function* () {
				const connectorId = yield* this.storage.get<string>(KEY.connectorId)
				if (connectorId === undefined) return Option.none()
				const found = Arr.findFirst(this.registry, (candidate) => candidate.id === connectorId)
				if (Option.isNone(found)) return Option.none()
				const connector = found.value
				if (connector.ingress.kind !== "socket") return Option.none()
				const config = yield* resolveConnectorConfig(connector).pipe(
					// oxlint-disable-next-line effecttsgo/strict-effect-provide -- the env's ConfigProvider is this object's own
					Effect.provide(this.configLayer),
				)
				if (config._tag === "missing") return Option.none()
				return Option.some({ connector, ingress: connector.ingress, config: config.config })
			})
		})
}

export interface ConnectorSocketApi {
	readonly ensureConnected: (connectorId: ChatConnectorId) => Effect.Effect<void, ConnectorSocketCallFailed>
	// @effect-diagnostics-next-line lazyEffect:off -- mirrors the Durable Object's RPC method
	readonly alarm: () => Effect.Effect<void, ConnectorSocketCallFailed>
}

/**
 * One activation, in alchemy's two phases: the outer Effect resolves the state
 * and env — it also runs at plan time against a mock state, so it must not touch
 * storage — and the inner one returns the object's methods as Effects, which
 * alchemy's bridge runs per RPC call.
 */
export const activateConnectorSocket = Effect.map(
	// The relay namespace is alchemy's client, provided by the Worker's layer (`worker.ts`).
	Effect.all([Cloudflare.DurableObjectState, Cloudflare.WorkerEnvironment, ConnectorRelayObject]),
	([state, env, relays]) =>
		Effect.sync(() => {
			const socket = new ConnectorSocket(state.raw, env, relays)
			return {
				ensureConnected: (connectorId) => socket.ensureConnected(connectorId),
				alarm: () => socket.alarm(),
			} satisfies ConnectorSocketApi
		}),
)

/** The Durable Object: one per socket-ingress connector id, hosted by this Worker. */
export class ConnectorSocketObject extends Cloudflare.DurableObject<
	ConnectorSocketObject,
	ConnectorSocketApi
>()("ConnectorSocket") {}

// The activation's requirements are named rather than inferred, exactly as
// `ChatSessionObject`'s are: `.make` discharges `DurableObjectServices` (both of
// these) through its own `Exclude`, while inference would widen them into the
// layer's requirements and surface them all the way up in `alchemy.run.ts`.
// `Worker` and `ConnectorRelayObject` come with yielding the relay class: the first is discharged
// the same way, the second the Worker provides (`worker.ts`).
export const ConnectorSocketLive = ConnectorSocketObject.make<
	Cloudflare.DurableObjectState | Cloudflare.WorkerEnvironment | Cloudflare.Worker | ConnectorRelayObject
>(activateConnectorSocket)
