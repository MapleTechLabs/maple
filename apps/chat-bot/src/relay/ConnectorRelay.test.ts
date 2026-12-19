/**
 * The relay object's one durable fact: which conversations the bot opened itself.
 *
 * Worth its own test because the two things that can go wrong here are invisible in review. The
 * marker is keyed by CONVERSATION, not held as a flag on the object, or the first thread the bot
 * opens in a channel would speak for every thread in it on a platform that addresses threads inside
 * their channel. And it is written to the object that will handle the conversation's LATER
 * messages, which is not the object handling the message that opened it — locally when they are the
 * same object, because a Durable Object calling itself deadlocks behind its own input gate.
 */
import type { ChatConversation, InboundMessage } from "@maple/chat-platform"
import { chatConnectorId } from "@maple/chat-platform"
import { ChatConversationKey } from "@maple/domain/chat-session"
import { DateTime, Array as Arr, Effect, Option, Schema, String as Str } from "effect"
import { beforeAll, describe, expect, it } from "vitest"
import {
	ConnectorRelay,
	type ConnectorRelayLedger,
	type ConnectorRelayRuntime,
	ConnectorRelayStorageError,
	OPENED_MARKER_TTL_MS,
} from "./ConnectorRelay.ts"
import { decodeRelayTurnCheckpoint, type RelayTurnCheckpoint, type SettleOutcome } from "./settle.ts"
import type { RelayHost } from "./run.ts"

/**
 * The real heavy half, with every settle it is asked for recorded — and, given them, stand-ins for
 * the turn a delivered event runs and for what a settle answers.
 */
const heavy = (stand?: {
	readonly event?: (host: RelayHost) => Promise<void>
	readonly settle?: SettleOutcome
}) => {
	const settled: Array<unknown> = []
	const load: Effect.Effect<ConnectorRelayRuntime> = Effect.map(
		Effect.promise(() => import("./run.ts")),
		(actual): ConnectorRelayRuntime => ({
			runInboundEvent: (host, inbound) =>
				stand?.event === undefined
					? actual.runInboundEvent(host, inbound)
					: Effect.promise(() => stand.event?.(host) ?? Promise.resolve()),
			settleInboundTurn: (host, stored) => {
				settled.push(stored)
				return stand?.settle === undefined
					? actual.settleInboundTurn(host, stored)
					: Effect.succeed(stand.settle)
			},
		}),
	)
	return { settled, load }
}

const TESTCHAT = chatConnectorId("testchat")
const conversationKey = Schema.decodeSync(ChatConversationKey)

const message: InboundMessage = {
	type: "message",
	connector: TESTCHAT,
	workspaceId: "workspace-1",
	channelId: "channel-1",
	messageId: "message-1",
	author: { id: "author-1", displayName: "Ada", isBot: false },
	text: "why is checkout slow?",
	mentionsBot: true,
}

/** A conversation the connector opened for that message, at whatever address it gave it. */
const conversation = (channelId: string, key = channelId): ChatConversation => ({
	conversationKey: conversationKey(key),
	target: { workspaceId: message.workspaceId, channelId },
	opened: true,
})

/**
 * One object's storage and its pending jobs — enough of the platform to drive the class. The
 * ledger keeps checkpoints in the same store, as the isolate's does; a test runs a job by calling
 * `turnDue` / `keepAliveDue` itself.
 */
const objectState = () => {
	const stored = new Map<string, unknown>()
	const pending: Array<Promise<unknown>> = []
	/** Pending turn jobs by checkpoint key, and how often each was scheduled. */
	const turnJobs = new Map<string, number>()
	const keepAlive = { scheduled: 0 }
	const schedule = (key: string) => turnJobs.set(key, (turnJobs.get(key) ?? 0) + 1)
	const ledger: ConnectorRelayLedger = {
		record: (key, checkpoint) =>
			Effect.sync(() => {
				stored.set(key, checkpoint)
				schedule(key)
			}),
		forget: (key) =>
			Effect.sync(() => {
				stored.delete(key)
				turnJobs.delete(key)
			}),
		read: (key) => Effect.sync(() => stored.get(key)),
		revisit: (key) =>
			Effect.sync(() => {
				if (stored.has(key)) schedule(key)
			}),
		keepAlive: Effect.sync(() => {
			keepAlive.scheduled += 1
		}),
	}
	return {
		stored,
		pending,
		turnJobs,
		keepAlive,
		ledger,
		waitUntil: (promise: Promise<unknown>) => void pending.push(promise),
		storage: {
			get: <A>(key: string) => Promise.resolve(stored.get(key) as A | undefined),
			put: (key: string, value: number) => {
				stored.set(key, value)
				return Promise.resolve()
			},
			list: <A>({ prefix }: { readonly prefix: string }) =>
				Promise.resolve(
					new Map(
						Arr.filter(Array.from(stored), ([key]) => Str.startsWith(prefix)(key)) as Array<
							[string, A]
						>,
					),
				),
			delete: (keys: Array<string>) =>
				Promise.resolve(Arr.filter(keys, (key) => stored.delete(key)).length),
		},
	}
}

/** A relay over `state`, with the heavy half `load` stands in for. */
const relayOn = (state: ReturnType<typeof objectState>, load?: Effect.Effect<ConnectorRelayRuntime>) =>
	new ConnectorRelay(state, {}, state.ledger, load)

/**
 * A deployment of relay objects, addressed the way the Worker env addresses them.
 *
 * `ports` is what the object hands the turn — the same two Effects `RelayPorts` declares — so a
 * test drives the real routing rather than a description of it.
 */
const deployment = () => {
	const objects = new Map<string, ReturnType<typeof objectState>>()
	const env: Record<string, unknown> = {}
	const relays = new Map<string, ConnectorRelay>()
	const at = (name: string) => {
		const existing = relays.get(name)
		if (existing !== undefined) return existing
		const state = objectState()
		objects.set(name, state)
		const relay = new ConnectorRelay(state, env, state.ledger)
		relays.set(name, relay)
		return relay
	}
	// What workerd hands back for an RPC call: the method's Effect, run on the target object.
	env.ConnectorRelay = {
		idFromName: (name: string) => name,
		get: (name: unknown) => ({
			remember: (conversationKey: string) =>
				Effect.runPromise(at(String(name)).remember(conversationKey)),
		}),
	}
	return {
		objects,
		/** The ports the object handling `event` builds for the turn it runs. */
		ports: (name: string, event: InboundMessage) => at(name).relayPorts(event),
	}
}

describe("remembering the conversations the bot opened", () => {
	it("records a thread the platform gave its own address on the object that will answer in it", () =>
		Effect.gen(function* () {
			const fleet = deployment()
			// The mention arrived in the channel, and the connector opened `thread_7` for it.
			const ports = fleet.ports("testchat:workspace-1:channel-1", message)

			yield* ports.rememberConversation(conversation("thread_7"))

			// Not on the channel's object, where nothing will ever ask about it…
			expect([...(fleet.objects.get("testchat:workspace-1:channel-1")?.stored ?? [])]).toEqual([])
			// …but on the thread's, which is where the follow-up will arrive.
			expect([...(fleet.objects.get("testchat:workspace-1:thread_7")?.stored ?? [])]).toEqual([
				["opened:thread_7", expect.any(Number)],
			])
		}).pipe(Effect.runPromise))

	it("survives a deployment that binds no relay namespace at all", () =>
		Effect.gen(function* () {
			// Nothing to write to, and the turn this rides on is somebody's question: the answer must
			// still be given, at the cost of the follow-ups after it.
			const relay = relayOn(objectState())
			const ports = relay.relayPorts(message)

			yield* ports.rememberConversation(conversation("thread_7"))

			expect(yield* ports.ownsConversation(conversationKey("thread_7"))).toBe(false)
		}).pipe(Effect.runPromise))
})

describe("opened markers lapse", () => {
	const lapsedAt = () => DateTime.nowUnsafe().epochMilliseconds - OPENED_MARKER_TTL_MS - 60_000

	it("deletes lapsed markers once the keep-alive lapses, and keeps live ones", async () => {
		const state = objectState()
		state.stored.set("opened:thread_old", lapsedAt())
		state.stored.set("opened:thread_new", DateTime.nowUnsafe().epochMilliseconds)
		state.stored.set("opened:thread_legacy", true)

		await Effect.runPromise(relayOn(state).keepAliveDue())

		expect(state.stored.has("opened:thread_old")).toBe(false)
		expect(state.stored.has("opened:thread_new")).toBe(true)
		expect(state.stored.get("opened:thread_legacy")).toEqual(expect.any(Number))
	})
})

/** A turn's checkpoint as the relay writes it. */
const checkpoint = (): RelayTurnCheckpoint =>
	Option.getOrThrow(
		decodeRelayTurnCheckpoint({
			connector: TESTCHAT,
			sessionId: "org_1:bot-testchat-thread_7",
			turnMessageId: "a1",
			cursor: 0,
			target: { workspaceId: "workspace-1", channelId: "thread_7" },
			messages: [{ target: { workspaceId: "workspace-1", channelId: "thread_7" }, messageId: "m1" }],
			recordedAt: 0,
		}),
	)
const TURN_KEY = "turn:org_1:bot-testchat-thread_7:a1"

// The cases that reach the real heavy half pay its import (the whole backend graph) here, under its
// own timeout, rather than inside whichever test touches it first.
beforeAll(() => import("./run.ts"), 60_000)

describe("a job racing the end of its turn", () => {
	it("settles a turn whose forget failed, rather than revisiting it forever", async () => {
		const state = objectState()
		let recordedTurn = () => {}
		const recorded = new Promise<void>((resolve) => {
			recordedTurn = resolve
		})
		const run = heavy({
			event: async (host) => {
				await Effect.runPromise(host.recordTurn(checkpoint()))
				recordedTurn()
			},
			settle: "done",
		})
		const forget = state.ledger.forget
		Object.assign(state.ledger, {
			forget: () =>
				Effect.fail(
					new ConnectorRelayStorageError({
						operation: "forget",
						message: "down",
						cause: undefined,
					}),
				),
		})
		const relay = relayOn(state, run.load)
		await Effect.runPromise(relay.deliver(message))
		await recorded
		await Promise.all(state.pending)
		Object.assign(state.ledger, { forget })

		await Effect.runPromise(relay.turnDue(TURN_KEY))

		expect(run.settled).toEqual([checkpoint()])
		expect([...state.stored]).toEqual([])
	})
})
