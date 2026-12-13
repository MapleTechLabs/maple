// SAFETY-FILE: JSON in this test is emitted by the fixture or unit under test before its fields are asserted.
/**
 * `ChatSession` — the durable transcript, against real SQLite.
 *
 * Everything here pins a defect that shipped green: the class typechecked, the branch's suite
 * passed, and chat was still broken end to end. The fold test in particular would have caught the
 * headline one on the first run.
 */
import { ceil } from "@maple/math"
import { afterEach, assert, describe, it, vi } from "vitest"
import { DateTime, Effect, Array as Arr, Option, String as Str } from "effect"
import { encodeChatTurnTenant, type ChatTurnOrigin, type ChatTurnTenant } from "@maple/domain/chat-session"
import {
	ChatSession,
	EVENTS_PAGE_LIMIT,
	MAX_TURN_RESUMES,
	TURN_STALE_MS,
	chatSessionRpc,
} from "./ChatSession"
import type { RunChatSessionTurnInput } from "./turn-runner"
import { interruptOnAbort, makeTurnObservability, turnSpanAttributes } from "./turn-outcome"
import { makeRecordingTracer } from "@maple/backend/testing/recording-tracer"
import { makeFakeDurableObjectState } from "../../test/chat/fake-do-state"

// Encoded, because that is what actually crosses the Durable Object boundary: RPC serializes with
// structured clone, which refuses class instances.
const TENANT = encodeChatTurnTenant({
	orgId: "org_test" as ChatTurnTenant["orgId"],
	userId: "user_test" as ChatTurnTenant["userId"],
	roles: [],
	authMode: "self_hosted",
})

const APP: ChatTurnOrigin = { kind: "app" }

/**
 * A session whose turn never starts.
 *
 * `beginTurn` schedules the real turn through `ctx.waitUntil`, and the real turn dynamic-imports
 * the whole app service graph. These tests are about storage, ordering and the mutex, so the
 * scheduled promise is collected and dropped — which is also what lets a test assert on the state
 * `beginTurn` leaves behind, mid-turn, without racing it.
 */
const makeSession = () => {
	const state = makeFakeDurableObjectState()
	const session = new ChatSession(state, {})
	return { session, state }
}

/** Moves the clock past the staleness ceiling, as a turn that vanished mid-stream leaves its claim. */
const outliveClaim = () => {
	vi.useFakeTimers({ toFake: ["Date"] })
	vi.setSystemTime(DateTime.nowUnsafe().epochMilliseconds + TURN_STALE_MS + 60_000)
}

afterEach(() => {
	vi.useRealTimers()
})

describe("ChatSession.history", () => {
	it("folds a streamed turn into ONE assistant message", () => {
		const { session } = makeSession()
		session.append({ type: "user-message", id: "u1", text: "why is checkout slow?" })
		session.append({ type: "turn-start", messageId: "a1" })
		for (const chunk of ["Check", "ing ", "the ", "traces", "."]) {
			session.append({ type: "text-delta", messageId: "a1", text: chunk })
		}
		session.append({ type: "turn-end", messageId: "a1", reason: "stop" })

		const history = session.history()

		// The regression: each delta after the first used to open a brand-new assistant message,
		// because the fold replaced the array slot and then looked the *old* object up again.
		assert.lengthOf(history, 2)
		assert.deepEqual(
			Arr.map(history, (m) => m.role),
			["user", "assistant"],
		)
		assert.equal(history[1]?.text, "Checking the traces.")
	})

	it("attaches a tool result to the call that issued it", () => {
		const { session } = makeSession()
		session.append({ type: "turn-start", messageId: "a1" })
		session.append({ type: "text-delta", messageId: "a1", text: "Looking." })
		session.append({
			type: "tool-call",
			messageId: "a1",
			callId: "c1",
			name: "find_slow_traces",
			input: { service: "checkout" },
		})
		session.append({ type: "tool-result", messageId: "a1", callId: "c1", output: "3 traces" })
		session.append({ type: "turn-end", messageId: "a1", reason: "stop" })

		const history = session.history()

		assert.lengthOf(history, 1)
		const message = history[0]
		assert.isDefined(message)
		assert.equal(message.text, "Looking.")
		assert.lengthOf(message.toolCalls, 1)
		assert.equal(Arr.getUnsafe(message.toolCalls, 0)?.id, "c1")
		// Dropped silently when the deltas had already shredded the message it belonged to.
		assert.equal(Arr.getUnsafe(message.toolCalls, 0)?.output, "3 traces")
	})

	it("records how much prose had streamed when each call was made", () => {
		const { session } = makeSession()
		session.append({ type: "turn-start", messageId: "a1" })
		session.append({ type: "text-delta", messageId: "a1", text: "Looking." })
		session.append({ type: "tool-call", messageId: "a1", callId: "c1", name: "t", input: {} })
		session.append({ type: "text-delta", messageId: "a1", text: " Now the errors." })
		session.append({ type: "tool-call", messageId: "a1", callId: "c2", name: "t", input: {} })
		session.append({ type: "turn-end", messageId: "a1", reason: "stop" })

		// The two flat fields lose the interleaving; these offsets are what the client
		// rebuilds it from, so a reloaded turn reads the way it was watched.
		const calls = Arr.getUnsafe(session.history(), 0).toolCalls
		assert.deepEqual(
			Arr.map(calls, (call) => call.textOffset),
			["Looking.".length, "Looking. Now the errors.".length],
		)
	})

	it("keeps an approval-gated call marked as proposed and without output", () => {
		const { session } = makeSession()
		session.append({ type: "turn-start", messageId: "a1" })
		session.append({
			type: "tool-call",
			messageId: "a1",
			callId: "c1",
			name: "create_alert_rule",
			input: { name: "p95" },
			proposed: true,
		})
		session.append({ type: "turn-end", messageId: "a1", reason: "stop" })

		const call = session.history()[0]?.toolCalls[0]
		assert.equal(call?.proposed, true)
		assert.equal(call?.output, undefined)
	})

	it("retracts the text of a step that failed and was retried", () => {
		const { session } = makeSession()
		session.append({ type: "turn-start", messageId: "a1" })
		session.append({ type: "text-delta", messageId: "a1", text: "Hello wo" })
		session.append({
			type: "turn-retry",
			messageId: "a1",
			attempt: 2,
			retractChars: 8,
			reason: "Transport",
			delayMs: 1_000,
		})
		session.append({ type: "text-delta", messageId: "a1", text: "Hello world." })
		session.append({ type: "turn-end", messageId: "a1", reason: "stop" })

		// Without the retraction the transcript reads "Hello woHello world." — permanently, since
		// the fold concatenates and the log is durable.
		assert.equal(session.history()[0]?.text, "Hello world.")
	})

	it("clamps an over-retraction instead of producing a negative slice", () => {
		// `Stream.takeWhile(holdsTurn)` can drop appends between a delta and the retraction that
		// accounts for it, so `retractChars` legitimately exceeds what landed.
		const { session } = makeSession()
		session.append({ type: "turn-start", messageId: "a1" })
		session.append({ type: "text-delta", messageId: "a1", text: "hi" })
		session.append({
			type: "turn-retry",
			messageId: "a1",
			attempt: 2,
			retractChars: 999,
			reason: "Transport",
			delayMs: 1_000,
		})

		assert.equal(session.history()[0]?.text, "")
	})

	it("retracts only from the message that retried", () => {
		const { session } = makeSession()
		session.append({ type: "turn-start", messageId: "a1" })
		session.append({ type: "text-delta", messageId: "a1", text: "first turn" })
		session.append({ type: "turn-end", messageId: "a1", reason: "stop" })
		session.append({ type: "turn-start", messageId: "a2" })
		session.append({ type: "text-delta", messageId: "a2", text: "second" })
		session.append({
			type: "turn-retry",
			messageId: "a2",
			attempt: 2,
			retractChars: 6,
			reason: "Transport",
			delayMs: 1_000,
		})

		const history = session.history()
		assert.equal(history[0]?.text, "first turn")
		assert.equal(history[1]?.text, "")
	})

	it("interleaves text around a tool call within one message", () => {
		const { session } = makeSession()
		session.append({ type: "turn-start", messageId: "a1" })
		session.append({ type: "text-delta", messageId: "a1", text: "First. " })
		session.append({ type: "tool-call", messageId: "a1", callId: "c1", name: "t", input: {} })
		session.append({ type: "tool-result", messageId: "a1", callId: "c1", output: "ok" })
		session.append({ type: "text-delta", messageId: "a1", text: "Done." })
		session.append({ type: "turn-end", messageId: "a1", reason: "stop" })

		const history = session.history()
		assert.lengthOf(history, 1)
		assert.equal(history[0]?.text, "First. Done.")
		assert.lengthOf(history[0]?.toolCalls ?? [], 1)
	})
})

describe("ChatSession cursor and replay", () => {
	it("assigns a monotonic seq and replays only what follows a cursor", () => {
		const { session } = makeSession()
		const first = session.append({ type: "turn-start", messageId: "a1" })
		const second = session.append({ type: "text-delta", messageId: "a1", text: "hi" })

		assert.equal(first, 1)
		assert.equal(second, 2)
		assert.equal(session.cursor(), 2)

		const tail = session.since(1)
		assert.lengthOf(tail, 1)
		assert.equal(tail[0]?.seq, 2)
		assert.equal(tail[0]?.type, "text-delta")
	})

	it("replays the whole log from cursor 0 with no gap", () => {
		const { session } = makeSession()
		session.append({ type: "user-message", id: "u1", text: "hello" })
		session.append({ type: "turn-start", messageId: "a1" })
		session.append({ type: "turn-end", messageId: "a1", reason: "stop" })

		const all = session.since(0)
		assert.deepEqual(
			Arr.map(all, (event) => event.seq),
			[1, 2, 3],
		)
	})
})

describe("ChatSession turn mutex", () => {
	it("refuses a turn whose tenant is not the session's org, and leaves no trace of it", () => {
		const { session } = makeSession()
		const refused = session.beginTurn({
			sessionId: "org_other:tab",
			messageId: "m1",
			text: "what failed in checkout?",
			tenant: TENANT,
			origin: APP,
		})

		assert.isUndefined(refused)
		assert.isFalse(session.running())
		assert.lengthOf(session.history(), 0)
	})

	it("refuses a turn whose origin is not one the schema knows, and leaves no trace of it", () => {
		const { session } = makeSession()
		const begin = (origin: unknown) =>
			session.beginTurn({
				sessionId: "org_test:tab",
				messageId: "m1",
				text: "what failed in checkout?",
				tenant: TENANT,
				// BOUNDARY: the RPC is typed, and what crosses it is still whatever the caller sent.
				origin: origin as ChatTurnOrigin,
			})
		const refused = [
			begin({ kind: "autonomous", startedBy: { kind: "producer", producer: "anything_i_like" } }),
			begin({ kind: "autonomous", startedBy: { kind: "producer" } }),
			begin({ kind: "autonomous", startedBy: "producer" }),
			begin({ kind: "operator" }),
			begin(undefined),
		]
		assert.deepStrictEqual(refused, [undefined, undefined, undefined, undefined, undefined])
		assert.isFalse(session.running())
		assert.lengthOf(session.history(), 0)
		// A producer's origin as a producer builds it is admitted.
		assert.isDefined(
			begin({ kind: "autonomous", startedBy: { kind: "producer", producer: "incident_triage" } }),
		)
	})

	it("admits one turn and refuses a second", () => {
		const { session } = makeSession()
		const first = session.beginTurn({
			sessionId: "org_test:tab",
			messageId: "m1",
			text: "one",
			tenant: TENANT,
			origin: APP,
		})
		const second = session.beginTurn({
			sessionId: "org_test:tab",
			messageId: "m2",
			text: "two",
			tenant: TENANT,
			origin: APP,
		})

		assert.isDefined(first)
		// Two tabs are one conversation, so the DO is where this has to hold.
		assert.isUndefined(second)
		assert.isTrue(session.running())
	})

	it("marks a repeated kickoff with dedupeMessageId as duplicate without starting a second turn, distinct from busy", () => {
		const { session } = makeSession()
		const first = session.beginTurn({
			sessionId: "org_test:inv-1",
			messageId: "alert-flow-kickoff:inv-1",
			text: "investigate",
			tenant: TENANT,
			origin: { kind: "autonomous", startedBy: { kind: "producer", producer: "incident_triage" } },
			dedupeMessageId: true,
		})
		assert.isDefined(first)
		assert.isUndefined(first.duplicate)
		// Replay while the turn is still running returns the real owning turnMessageId (never messageId).
		const inFlightReplay = session.beginTurn({
			sessionId: "org_test:inv-1",
			messageId: "alert-flow-kickoff:inv-1",
			text: "investigate",
			tenant: TENANT,
			origin: { kind: "autonomous", startedBy: { kind: "producer", producer: "incident_triage" } },
			dedupeMessageId: true,
		})
		assert.isDefined(inFlightReplay)
		assert.isTrue(inFlightReplay.duplicate)
		assert.strictEqual(inFlightReplay.turnMessageId, first.turnMessageId)
		assert.notStrictEqual(inFlightReplay.turnMessageId, inFlightReplay.messageId)
		assert.isTrue(session.holdsTurn(inFlightReplay.turnMessageId))

		session.endTurn(first.turnMessageId, { reason: "stop" })
		assert.isFalse(session.running())

		const replay = session.beginTurn({
			sessionId: "org_test:inv-1",
			messageId: "alert-flow-kickoff:inv-1",
			text: "investigate",
			tenant: TENANT,
			origin: { kind: "autonomous", startedBy: { kind: "producer", producer: "incident_triage" } },
			dedupeMessageId: true,
		})
		assert.isDefined(replay)
		assert.isTrue(replay.duplicate)
		assert.strictEqual(replay.messageId, "alert-flow-kickoff:inv-1")
		assert.strictEqual(replay.turnMessageId, first.turnMessageId)
		assert.notStrictEqual(replay.turnMessageId, replay.messageId)
		assert.isFalse(session.running())

		// Distinct from a different turn holding the slot: returns undefined (`busy`), not duplicate.
		const userTurn = session.beginTurn({
			sessionId: "org_test:inv-1",
			messageId: "user-chat-1",
			text: "hello",
			tenant: TENANT,
			origin: APP,
		})
		assert.isDefined(userTurn)
		const blockedKickoff = session.beginTurn({
			sessionId: "org_test:inv-1",
			messageId: "alert-flow-kickoff:inv-2",
			text: "investigate",
			tenant: TENANT,
			origin: { kind: "autonomous", startedBy: { kind: "producer", producer: "incident_triage" } },
			dedupeMessageId: true,
		})
		assert.isUndefined(blockedKickoff)
	})

	it("gives the assistant turn an id distinct from the user message", () => {
		const { session } = makeSession()
		const claimed = session.beginTurn({
			sessionId: "org_test:tab",
			messageId: "u1",
			text: "Say PONG",
			tenant: TENANT,
			origin: APP,
		})
		// Reusing the user's id made the fold append every delta to the user's own bubble: "Say PONG"
		// came back as "Say PONGPING". Caught only end to end, since unit tests used distinct ids.
		assert.isDefined(claimed)
		assert.notEqual(claimed.turnMessageId, "u1")
		assert.isTrue(session.holdsTurn(claimed.turnMessageId))
		assert.isFalse(session.holdsTurn("u1"), "the user's message id must not own the turn")

		const userMessage = Option.getOrUndefined(
			Arr.findFirst(session.since(0), (event) => event.type === "user-message"),
		)
		assert.equal(userMessage?.type === "user-message" ? userMessage.id : undefined, "u1")

		session.append({ type: "turn-start", messageId: claimed.turnMessageId })
		session.append({ type: "text-delta", messageId: claimed.turnMessageId, text: "PING" })
		assert.deepEqual(
			Arr.map(session.history(), (message) => [message.role, message.text]),
			[
				["user", "Say PONG"],
				["assistant", "PING"],
			],
		)
	})

	it("records the user message and returns the cursor BEFORE it", () => {
		const { session } = makeSession()
		session.append({ type: "user-message", id: "u0", text: "earlier" })

		const claimed = session.beginTurn({
			sessionId: "org_test:tab",
			messageId: "m1",
			text: "hello",
			tenant: TENANT,
			origin: APP,
		})

		// The client tails from this cursor; if it pointed *after* the user message the send's own
		// events would be missed.
		assert.equal(claimed?.cursor, 1)
		assert.equal(session.history().at(-1)?.text, "hello")
	})

	it("abort ends the turn against the message that actually holds it", () => {
		const { session } = makeSession()
		const turn = session.beginTurn({
			sessionId: "org_test:tab",
			messageId: "m1",
			text: "hi",
			tenant: TENANT,
			origin: APP,
		})?.turnMessageId

		session.abort()

		assert.isFalse(session.running())
		const last = session.since(0).at(-1)
		assert.equal(last?.type, "turn-end")
		// The route used to pass a fresh uuid here, so the terminal event named a message that had
		// never existed and no client ever cleared its streaming state.
		assert.equal(last?.type === "turn-end" ? last.messageId : undefined, turn)
		assert.equal(last?.type === "turn-end" ? last.reason : undefined, "aborted")
	})

	it("a straggler cannot release a newer turn's claim", () => {
		const { session } = makeSession()
		const first = session.beginTurn({
			sessionId: "org_test:tab",
			messageId: "m1",
			text: "one",
			tenant: TENANT,
			origin: APP,
		})!.turnMessageId
		session.abort()
		const second = session.beginTurn({
			sessionId: "org_test:tab",
			messageId: "m2",
			text: "two",
			tenant: TENANT,
			origin: APP,
		})!.turnMessageId

		// The aborted turn keeps draining and eventually calls `endTurn` for its own message.
		session.endTurn(first, { reason: "stop" })

		assert.notEqual(first, second)
		assert.isTrue(session.running(), "the second turn still owns the slot")
		assert.isTrue(session.holdsTurn(second))
		assert.isFalse(session.holdsTurn(first))
	})

	it("expires an abandoned claim instead of wedging the conversation forever", () => {
		const { session } = makeSession()
		const turn = session.beginTurn({
			sessionId: "org_test:tab",
			messageId: "m1",
			text: "hi",
			tenant: TENANT,
			origin: APP,
		})?.turnMessageId

		outliveClaim()

		assert.isFalse(session.running(), "a stale claim is not running")
		const reclaimed = session.beginTurn({
			sessionId: "org_test:tab",
			messageId: "m2",
			text: "retry",
			tenant: TENANT,
			origin: APP,
		})
		assert.isDefined(reclaimed, "the conversation recovers on its own")

		// And the abandoned turn is closed out in the log, so a client isn't left streaming.
		const abandoned = Arr.findFirst(
			session.since(0),
			(event) => event.type === "turn-end" && event.messageId === turn,
		)
		assert.isTrue(Option.isSome(abandoned))
	})
})

describe("ChatSession turn slot transitions", () => {
	const begin = (session: ChatSession, messageId = "m1") =>
		session.beginTurn({ sessionId: "org_test:tab", messageId, text: "hi", tenant: TENANT, origin: APP })
	const turnEnds = (session: ChatSession, messageId: string | undefined) =>
		Arr.filter(session.since(0), (event) => event.type === "turn-end" && event.messageId === messageId)

	it("reads a stale claim without expiring it; only a transition does", () => {
		const { state, session: evicted } = makeSession()
		const turn = begin(evicted)!.turnMessageId
		// A fresh activation: no fiber backs the claim, so its age is what judges it.
		const session = new ChatSession(state, {})
		outliveClaim()

		assert.isFalse(session.running())
		assert.isFalse(session.holdsTurn(turn))
		assert.lengthOf(turnEnds(session, turn), 0, "a read appends nothing")

		session.alarm()
		assert.lengthOf(turnEnds(session, turn), 1)
		// The alarm released the slot: a new turn finds nothing stale left to expire.
		assert.isDefined(begin(session, "m2"))
		assert.lengthOf(turnEnds(session, turn), 1)
	})

	it("treats a legacy claim with no start time as stale, so a new turn is admitted", () => {
		const { session, state } = makeSession()
		state.storage.sql.exec(
			"UPDATE session SET running = 1, running_since = NULL, running_message_id = NULL WHERE id = 1",
		)

		assert.isFalse(session.running())
		assert.isDefined(begin(session), "the legacy claim no longer wedges the conversation")
	})

	it("stops the heartbeat on a legacy claim instead of re-arming it forever", () => {
		const { session, state } = makeSession()
		state.storage.sql.exec(
			"UPDATE session SET running = 1, running_since = NULL, running_message_id = 'legacy' WHERE id = 1",
		)

		session.alarm()

		assert.lengthOf(state.alarms, 0)
		assert.lengthOf(turnEnds(session, "legacy"), 1)
		assert.isFalse(session.running())
	})

	it("writes one turn-end when the turn ends and is aborted at once", () => {
		const { session } = makeSession()
		const turn = begin(session)!.turnMessageId

		session.abort("user")
		const ended = session.endTurn(turn, { reason: "stop" })

		assert.isFalse(ended)
		const ends = turnEnds(session, turn)
		assert.lengthOf(ends, 1)
		assert.strictEqual(ends[0]?.type === "turn-end" ? ends[0].reason : undefined, "aborted")
	})

	it("writes one turn-end when an ended turn is then aborted or ended again", () => {
		const { session } = makeSession()
		const turn = begin(session)!.turnMessageId

		assert.isTrue(session.endTurn(turn, { reason: "max-steps" }))
		session.abort("user")
		assert.isFalse(session.endTurn(turn, { reason: "error", error: "late" }))

		const ends = turnEnds(session, turn)
		assert.lengthOf(ends, 1)
		assert.strictEqual(ends[0]?.type === "turn-end" ? ends[0].reason : undefined, "max-steps")
	})
})

describe("ChatSession turn heartbeat", () => {
	/**
	 * An outbound fetch never keeps a Durable Object alive, so an autonomous turn nobody was watching
	 * was evicted about two minutes in. The alarm is the incoming event that prevents it.
	 */
	it("arms the alarm when a turn starts, and re-arms it while that turn runs", () => {
		const { session, state } = makeSession()
		session.beginTurn({
			sessionId: "org_test:tab",
			messageId: "u1",
			text: "hi",
			tenant: TENANT,
			origin: APP,
		})
		assert.lengthOf(state.alarms, 1)

		session.alarm()
		assert.lengthOf(state.alarms, 2)
		assert.isTrue(session.running())
	})

	it("stops re-arming once no turn holds the slot", () => {
		const { session, state } = makeSession()
		const claimed = session.beginTurn({
			sessionId: "org_test:tab",
			messageId: "u1",
			text: "hi",
			tenant: TENANT,
			origin: APP,
		})
		session.endTurn(claimed!.turnMessageId, { reason: "stop" })

		session.alarm()
		assert.lengthOf(state.alarms, 1)
	})

	/** A fresh activation holds the claim but not the fiber: the object was evicted mid-turn. */
	it("releases a slot whose turn did not survive an eviction", () => {
		const { session, state } = makeSession()
		const orphaned = session.beginTurn({
			sessionId: "org_test:tab",
			messageId: "u1",
			text: "hi",
			tenant: TENANT,
			origin: APP,
		})!.turnMessageId

		const revived = new ChatSession(state, {})
		revived.alarm()

		assert.isFalse(revived.running())
		const last = revived.since(0).at(-1)
		assert.strictEqual(last?.type, "turn-end")
		assert.strictEqual(last?.type === "turn-end" ? last.messageId : undefined, orphaned)
		assert.strictEqual(last?.type === "turn-end" ? last.reason : undefined, "error")
	})
})

describe("ChatSession eviction recovery", () => {
	const REVIEW_SESSION = "org_test:pr-rev_1"
	const KICKOFF = "Review pull request #7"

	/** A session whose turns are recorded rather than run: a run never settles, like a live one. */
	const recording = (state = makeFakeDurableObjectState()) => {
		const runs: Array<RunChatSessionTurnInput> = []
		const session = new ChatSession(state, {}, undefined, (input) =>
			Effect.suspend(() => {
				runs.push(input)
				return Effect.never
			}),
		)
		return { session, state, runs }
	}

	const beginReview = (session: ChatSession) =>
		session.beginTurn({
			sessionId: REVIEW_SESSION,
			messageId: "kickoff",
			text: KICKOFF,
			tenant: TENANT,
			origin: { kind: "autonomous" },
		})

	/** A deploy resets the object; the alarm is what reaches the new activation. */
	it("starts an evicted autonomous review again from its kickoff", () => {
		const { session, state } = recording()
		const orphaned = beginReview(session)!.turnMessageId

		const revived = recording(state)
		revived.session.alarm()

		assert.isTrue(revived.session.running())
		assert.lengthOf(revived.runs, 1)
		const restarted = revived.runs[0]!.messageId
		assert.notStrictEqual(restarted, orphaned)
		assert.isTrue(revived.session.holdsTurn(restarted))
		assert.deepEqual(revived.runs[0]?.resume, { userMessageId: "kickoff", text: KICKOFF, attempt: 1 })
		assert.strictEqual(revived.runs[0]?.sessionId, REVIEW_SESSION)
		// The dead attempt's message is closed, so a reader does not see it streaming forever.
		const closed = Option.getOrUndefined(
			Arr.findFirst(
				revived.session.since(0),
				(event) => event.type === "turn-end" && event.messageId === orphaned,
			),
		)
		assert.strictEqual(closed?.type === "turn-end" ? closed.reason : undefined, "error")
		// The restarted turn keeps the object alive like the first one did.
		assert.lengthOf(state.alarms, 2)
		// And a heartbeat on the activation that runs it is just a heartbeat.
		revived.session.alarm()
		assert.isTrue(revived.session.holdsTurn(restarted))
		assert.lengthOf(revived.runs, 1)
	})

	it("spends its attempts, files what they found with the slot held, then gives the review up", () => {
		const first = recording()
		beginReview(first.session)
		const startedAt = first.runs[0]?.kickoff.startedAt
		assert.isNumber(startedAt)
		let state = first.state
		for (let attempt = 1; attempt <= MAX_TURN_RESUMES; attempt++) {
			const revived = recording(state)
			revived.session.alarm()
			assert.strictEqual(revived.runs[0]?.resume?.attempt, attempt)
			// Every restart answers the same kickoff, so it reads the same checkpoint and clock.
			assert.deepEqual(revived.runs[0]?.kickoff, {
				userMessageId: "kickoff",
				...(startedAt === undefined ? undefined : { startedAt }),
			})
			state = revived.state
		}

		// Attempts spent: one more run only files what they found, still holding the slot and alarm.
		const settling = recording(state)
		settling.session.alarm()
		assert.isTrue(settling.session.running())
		assert.deepEqual(settling.runs[0]?.abandoned, { attempts: MAX_TURN_RESUMES + 1, fileFindings: true })
		assert.isUndefined(settling.runs[0]?.resume)
		const settleRun = settling.runs[0]!.messageId
		assert.isTrue(settling.session.holdsTurn(settleRun))

		// Reset during that filing too: the review is failed without filing again.
		const final = recording(settling.state)
		final.session.alarm()
		assert.isFalse(final.session.running())
		assert.lengthOf(final.runs, 1)
		assert.deepEqual(final.runs[0]?.abandoned, { attempts: MAX_TURN_RESUMES + 1, fileFindings: false })
		assert.strictEqual(final.runs[0]?.messageId, settleRun)
		// A later turn on the same session starts from a clean count.
		beginReview(final.session)
		const again = recording(final.state)
		again.session.alarm()
		assert.strictEqual(again.runs[0]?.resume?.attempt, 1)
	})

	it("keeps a review's checkpoint by kickoff through a reset, until it is cleared", () => {
		const { session, state } = recording()
		beginReview(session)
		session.saveReviewCheckpoint("kickoff", "first")
		session.saveReviewCheckpoint("kickoff", "second")

		const revived = recording(state)
		assert.strictEqual(revived.session.reviewCheckpoint("kickoff"), "second")
		assert.isUndefined(revived.session.reviewCheckpoint("another-kickoff"))
		revived.session.clearReviewCheckpoint("kickoff")
		assert.isUndefined(revived.session.reviewCheckpoint("kickoff"))
	})

	/** Nothing else moves a reply's row off `running` or tells the pull request it went unanswered. */
	it("gives an evicted pull request reply up without running it again, and says so", () => {
		const { session, state } = recording()
		const orphaned = session.beginTurn({
			sessionId: "org_test:prr-reply_1",
			messageId: "kickoff",
			text: "Answer the comment",
			tenant: TENANT,
			origin: { kind: "autonomous" },
		})!.turnMessageId

		const revived = recording(state)
		revived.session.alarm()

		assert.isFalse(revived.session.running())
		assert.lengthOf(revived.runs, 1)
		assert.deepEqual(revived.runs[0]?.abandoned, { attempts: 1, fileFindings: false })
		assert.isUndefined(revived.runs[0]?.resume)
		assert.strictEqual(revived.runs[0]?.messageId, orphaned)
		assert.strictEqual(revived.runs[0]?.sessionId, "org_test:prr-reply_1")
	})

	/** A missed heartbeat leaves the claim to go stale; expiring it must still settle the row. */
	it("settles a pull request reply whose claim went stale before the alarm found it", () => {
		const { session, state } = recording()
		const orphaned = session.beginTurn({
			sessionId: "org_test:prr-reply_1",
			messageId: "kickoff",
			text: "Answer the comment",
			tenant: TENANT,
			origin: { kind: "autonomous" },
		})!.turnMessageId

		const revived = recording(state)
		outliveClaim()
		revived.session.alarm()

		assert.isFalse(revived.session.running())
		assert.lengthOf(revived.runs, 1)
		assert.deepEqual(revived.runs[0]?.abandoned, { attempts: 1, fileFindings: false })
		assert.strictEqual(revived.runs[0]?.messageId, orphaned)
	})

	/** The new kickoff serves the same (requeued) review row; settling the old claim would fail it. */
	it("leaves a stale review's row to the new review kickoff that expires its claim", () => {
		const { session, state } = recording()
		beginReview(session)

		const revived = recording(state)
		outliveClaim()
		const next = beginReview(revived.session)

		assert.isDefined(next)
		assert.lengthOf(
			Arr.filter(revived.runs, (run) => run.abandoned !== undefined),
			0,
		)
	})

	it("settles a stale review's row when a person's turn expires its claim", () => {
		const { session, state } = recording()
		const orphaned = beginReview(session)!.turnMessageId

		const revived = recording(state)
		outliveClaim()
		const next = revived.session.beginTurn({
			sessionId: REVIEW_SESSION,
			messageId: "u1",
			text: "why this finding?",
			tenant: TENANT,
			origin: APP,
		})

		assert.isDefined(next)
		const settled = Arr.filter(revived.runs, (run) => run.abandoned !== undefined)
		assert.lengthOf(settled, 1)
		assert.strictEqual(settled[0]?.messageId, orphaned)
		assert.deepEqual(settled[0]?.abandoned, { attempts: 1, fileFindings: false })
	})

	it("retries arming the heartbeat when setAlarm fails", async () => {
		const base = makeFakeDurableObjectState()
		let failures = 1
		const state = {
			...base,
			storage: {
				...base.storage,
				setAlarm: (scheduledTime: number) =>
					failures-- > 0
						? Promise.reject(new Error("storage busy"))
						: base.storage.setAlarm(scheduledTime),
			},
		}
		const { session } = recording(state)
		beginReview(session)
		// The turn itself never settles, so wait on the alarm rather than on everything pending.
		await vi.waitFor(() => assert.lengthOf(base.alarms, 1, "armed after one failed attempt"))
	})

	/** A person writing into a reply's session retries their own message, like any chat turn. */
	it("does not record a person's evicted turn on a reply session as abandoned", () => {
		const { session, state } = recording()
		session.beginTurn({
			sessionId: "org_test:prr-reply_1",
			messageId: "u1",
			text: "and the other file?",
			tenant: TENANT,
			origin: APP,
		})

		const revived = recording(state)
		revived.session.alarm()

		assert.isFalse(revived.session.running())
		assert.lengthOf(revived.runs, 0)
	})

	/** A person's chat turn is theirs to retry: released, not re-run. */
	it("does not start an evicted chat turn again", () => {
		const { session, state } = recording()
		session.beginTurn({
			sessionId: "org_test:tab",
			messageId: "u1",
			text: "hi",
			tenant: TENANT,
			origin: APP,
		})

		const revived = recording(state)
		revived.session.alarm()

		assert.isFalse(revived.session.running())
		assert.lengthOf(revived.runs, 0)
	})
})

describe("ChatSession abort interrupts the running turn", () => {
	const recording = (state = makeFakeDurableObjectState()) => {
		const runs: Array<RunChatSessionTurnInput> = []
		const session = new ChatSession(state, {}, undefined, (input) =>
			Effect.suspend(() => {
				runs.push(input)
				return Effect.never
			}),
		)
		return { session, state, runs }
	}

	const begin = (session: ChatSession, messageId: string) =>
		session.beginTurn({ sessionId: "org_test:tab", messageId, text: "hi", tenant: TENANT, origin: APP })

	/** The span a turn records when its run is interrupted by the session's signal. */
	const interruptedSpan = async (signal: AbortSignal | undefined) => {
		const { spans, tracer } = makeRecordingTracer()
		await Effect.runPromise(
			Effect.never.pipe(
				interruptOnAbort(signal, makeTurnObservability()),
				Effect.withSpan("chat.turn"),
				Effect.withTracer(tracer),
			),
		)
		return Option.getOrUndefined(Arr.findFirst(spans, (span) => span.name === "chat.turn"))
	}

	for (const reason of ["user", "superseded"] as const) {
		it(`interrupts the run and records why on an abort by ${reason}`, async () => {
			const { session, runs } = recording()
			begin(session, "u1")
			const signal = runs[0]?.signal

			const span = interruptedSpan(signal)
			session.abort(reason)

			assert.strictEqual(signal?.reason, reason)
			const turn = await span
			assert.strictEqual(turn?.attributes.get("maple.chat.outcome"), "aborted")
			assert.strictEqual(turn?.attributes.get("maple.chat.abort_reason"), reason)
		})
	}

	it("calls an abort from an older caller, with no reason, a user's", () => {
		const { session, runs } = recording()
		begin(session, "u1")
		session.abort()
		assert.strictEqual(runs[0]?.signal?.reason, "user")
	})

	it("never expires a turn this activation is still running, however long it runs", () => {
		const { session, runs, state } = recording()
		const turn = begin(session, "u1")!.turnMessageId
		vi.useFakeTimers({ toFake: ["Date"] })
		const heartbeats = ceil(TURN_STALE_MS / 30_000) + 10
		Arr.forEach(Arr.range(1, heartbeats), () => {
			vi.setSystemTime(DateTime.nowUnsafe().epochMilliseconds + 30_000)
			session.alarm()
		})

		assert.isTrue(session.holdsTurn(turn), "the run keeps writing past the ceiling")
		assert.isFalse(runs[0]?.signal?.aborted)
		assert.lengthOf(state.alarms, heartbeats + 1, "the heartbeat keeps re-arming")
		assert.isFalse(
			Arr.some(session.since(0), (event) => event.type === "turn-end"),
			"no turn-end for a live turn",
		)
	})

	it("still expires a claim no live fiber backs once it outlives the ceiling", () => {
		const { session, state } = recording()
		const turn = begin(session, "u1")!.turnMessageId
		const revived = recording(state)
		outliveClaim()

		revived.session.alarm()

		assert.isFalse(revived.session.running())
		assert.lengthOf(revived.runs, 0, "a stale claim is released, not resumed")
		const last = revived.session.since(0).at(-1)
		assert.strictEqual(last?.type === "turn-end" ? last.messageId : undefined, turn)
	})

	it("never interrupts a newer turn on behalf of an older one", () => {
		const { session, runs } = recording()
		begin(session, "u1")
		session.abort("superseded")
		begin(session, "u2")

		assert.isFalse(runs[1]?.signal?.aborted)
		session.abort("user")
		assert.strictEqual(runs[0]?.signal?.reason, "superseded")
		assert.strictEqual(runs[1]?.signal?.reason, "user")
	})

	it("records an evicted turn's abandonment as an eviction", () => {
		const attributes = turnSpanAttributes({ outcome: "abandoned" }, undefined)
		assert.strictEqual(attributes["maple.chat.abort_reason"], "evicted")
	})

	it("leaves a turn that finished on its own without an abort reason", async () => {
		const { session, runs } = recording()
		begin(session, "u1")
		const { spans, tracer } = makeRecordingTracer()
		await Effect.runPromise(
			Effect.void.pipe(
				interruptOnAbort(runs[0]?.signal, makeTurnObservability()),
				Effect.withSpan("chat.turn"),
				Effect.withTracer(tracer),
			),
		)
		assert.isFalse(spans[0]?.attributes.has("maple.chat.abort_reason"))
	})
})

describe("ChatSession.subscribe", () => {
	/** Read the whole subscription, which ends at `turn-end`. */
	const drain = async (stream: ReadableStream<Uint8Array>): Promise<string> => {
		const reader = stream.getReader()
		const decoder = new TextDecoder()
		let text = ""
		for (;;) {
			const { value, done } = await reader.read()
			if (done) return text
			text += decoder.decode(value, { stream: true })
		}
	}

	/** Frames as `[seq, event]` pairs, skipping the leading `retry:` hint. */
	const framesOf = (text: string): Array<{ seq: number; type: string }> =>
		Arr.map(
			Arr.filter(Str.split("\n\n")(text), (frame) => Str.startsWith("id:")(frame)),
			(frame) => {
				const data = Str.trimStart(
					Str.slice(5)(
						Option.getOrThrow(
							Arr.findFirst(Str.split("\n")(frame), (line) => Str.startsWith("data:")(line)),
						),
					),
				)
				const event = JSON.parse(data) as { seq: number; type: string }
				return { seq: event.seq, type: event.type }
			},
		)

	it("replays from the cursor as SSE frames and closes on turn-end", async () => {
		const { session } = makeSession()
		session.append({ type: "turn-start", messageId: "a1" })
		session.append({ type: "text-delta", messageId: "a1", text: "hi" })
		session.append({ type: "turn-end", messageId: "a1", reason: "stop" })

		const text = await drain(session.subscribe(1))

		// The `retry:` hint is what keeps a browser's own reconnect logic from hammering the DO.
		assert.isTrue(Str.startsWith("retry: 1000\n\n")(text))
		assert.deepEqual(framesOf(text), [
			{ seq: 2, type: "text-delta" },
			{ seq: 3, type: "turn-end" },
		])
	})

	it("pushes an event that lands AFTER the subscription, without waiting out a poll", async () => {
		// The regression this pins: `tail` slept 40ms between SELECTs, so nothing could reach a
		// reader faster than that. With timers frozen, a poll never wakes and only a push delivers;
		// Effect's scheduler runs on `setImmediate`, which stays real.
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] })
		const turns = async (count: number) => {
			for (let turn = 0; turn < count; turn++) await new Promise((resolve) => setImmediate(resolve))
		}
		const { session } = makeSession()
		const collected = drain(session.subscribe(0))
		await turns(10)

		session.append({ type: "turn-start", messageId: "a1" })
		session.append({ type: "turn-end", messageId: "a1", reason: "stop" })

		const delivered = await Promise.race([
			collected.then((text) => Arr.map(framesOf(text), (frame) => frame.type)),
			turns(200).then(() => "still waiting on a timer"),
		])
		assert.deepEqual(delivered, ["turn-start", "turn-end"])
	})

	it("stays open on an idle conversation rather than closing instantly", async () => {
		const { session } = makeSession()
		// Closing on "nothing pending" made the route read the stream as finished, so every idle tab
		// reconnected in a tight loop — and a client that opened the stream just before posting
		// missed the whole turn.
		const stream = session.subscribe(0)
		const outcome = await Promise.race([
			drain(stream).then(() => "closed" as const),
			new Promise<"still-open">((resolve) => setTimeout(() => resolve("still-open"), 300)),
		])

		assert.equal(outcome, "still-open")
	})

	it("removes a timed-out waiter before the next idle reconnect", async () => {
		const { session } = makeSession()
		// Element access reaches the private waiter lifecycle this test pins, without a cast.
		for (let reconnect = 0; reconnect < 3; reconnect++) {
			assert.isFalse(await Effect.runPromise(session["waitForAppend"](session["appends"], 0)))
			assert.equal(session["waiters"].size, 0)
		}
	})
})

describe("ChatSession.history — sub-agent transcripts", () => {
	/** The parent announces the `task` call before the sub-agent's own events arrive. */
	const withTask = (session: ReturnType<typeof makeSession>["session"], callId = "t1") => {
		session.append({ type: "turn-start", messageId: "a1" })
		session.append({
			type: "tool-call",
			messageId: "a1",
			callId,
			name: "task",
			input: { subagent_type: "explore", description: "trace checkout latency" },
		})
	}

	const ref = (callId = "t1") => ({ id: callId, agent: "explore", parentMessageId: "a1" }) as const

	it("nests a sub-agent's turn under the tool call that started it", () => {
		const { session } = makeSession()
		withTask(session)
		session.append({ type: "turn-start", messageId: "c1", task: ref() })
		session.append({ type: "text-delta", messageId: "c1", text: "p99 is 4.2s in ", task: ref() })
		session.append({ type: "text-delta", messageId: "c1", text: "checkout-api.", task: ref() })
		session.append({
			type: "tool-call",
			messageId: "c1",
			callId: "x1",
			name: "search_traces",
			input: {},
			task: ref(),
		})
		session.append({
			type: "tool-result",
			messageId: "c1",
			callId: "x1",
			output: "40k rows",
			task: ref(),
		})
		session.append({ type: "turn-end", messageId: "c1", reason: "stop", task: ref() })
		session.append({ type: "turn-end", messageId: "a1", reason: "stop" })

		const history = session.history()

		// One top-level assistant message, not one per sub-agent event.
		assert.lengthOf(history, 1)
		const task = history[0]?.toolCalls[0]?.task
		assert.equal(task?.agent, "explore")
		assert.equal(task?.status, "completed")
		assert.lengthOf(task?.messages ?? [], 1)
		assert.equal(task?.messages[0]?.text, "p99 is 4.2s in checkout-api.")
		// The child's own tool call rides in the nested transcript, not the parent's.
		assert.equal(task?.messages[0]?.toolCalls[0]?.output, "40k rows")
		assert.lengthOf(Arr.getUnsafe(history, 0).toolCalls, 1)
	})

	it("shows a sub-agent still running before its turn ends", () => {
		const { session } = makeSession()
		withTask(session)
		session.append({ type: "turn-start", messageId: "c1", task: ref() })
		session.append({ type: "text-delta", messageId: "c1", text: "looking", task: ref() })

		assert.equal(session.history()[0]?.toolCalls[0]?.task?.status, "running")
	})

	it("carries a failed sub-agent's status through", () => {
		const { session } = makeSession()
		withTask(session)
		session.append({ type: "turn-start", messageId: "c1", task: ref() })
		session.append({ type: "turn-end", messageId: "c1", reason: "error", error: "boom", task: ref() })

		assert.equal(session.history()[0]?.toolCalls[0]?.task?.status, "error")
	})

	it("drops an orphaned sub-agent event rather than corrupting the transcript", () => {
		// Deny by default. A child event whose parent message or tool call is missing must not
		// materialise a stray top-level assistant message — that is what would leak into both the
		// browser and the next turn's replay.
		const { session } = makeSession()
		session.append({ type: "user-message", id: "u1", text: "hi" })
		session.append({
			type: "text-delta",
			messageId: "c1",
			text: "orphan",
			task: { id: "nope", agent: "explore", parentMessageId: "a-missing" },
		})

		const history = session.history()
		assert.lengthOf(history, 1)
		assert.equal(history[0]?.role, "user")
	})

	it("keeps two sibling sub-agents' transcripts apart", () => {
		const { session } = makeSession()
		session.append({ type: "turn-start", messageId: "a1" })
		for (const callId of ["t1", "t2"]) {
			session.append({ type: "tool-call", messageId: "a1", callId, name: "task", input: {} })
		}
		session.append({ type: "text-delta", messageId: "c1", text: "first", task: ref("t1") })
		session.append({ type: "text-delta", messageId: "c2", text: "second", task: ref("t2") })

		const calls = Arr.getUnsafe(session.history(), 0).toolCalls
		assert.equal(calls[0]?.task?.messages[0]?.text, "first")
		assert.equal(calls[1]?.task?.messages[0]?.text, "second")
	})

	it("retracts inside a sub-agent transcript, not the parent's", () => {
		const { session } = makeSession()
		session.append({ type: "turn-start", messageId: "a1" })
		session.append({ type: "text-delta", messageId: "a1", text: "parent text" })
		session.append({ type: "tool-call", messageId: "a1", callId: "t1", name: "task", input: {} })
		session.append({ type: "text-delta", messageId: "c1", text: "partial", task: ref() })
		session.append({
			type: "turn-retry",
			messageId: "c1",
			attempt: 2,
			retractChars: 7,
			reason: "Transport",
			delayMs: 1_000,
			task: ref(),
		})
		session.append({ type: "text-delta", messageId: "c1", text: "the answer", task: ref() })

		const message = session.history()[0]
		assert.isDefined(message)
		assert.equal(message.text, "parent text")
		assert.equal(message.toolCalls[0]?.task?.messages[0]?.text, "the answer")
	})
})

describe("ChatSession.erase", () => {
	const running = () => {
		const state = makeFakeDurableObjectState()
		const runs: Array<RunChatSessionTurnInput> = []
		const session = new ChatSession(state, {}, undefined, (input) =>
			Effect.suspend(() => {
				runs.push(input)
				return Effect.never
			}),
		)
		session.beginTurn({
			sessionId: "org_test:tab",
			messageId: "u1",
			text: "hi",
			tenant: TENANT,
			origin: APP,
		})
		return { session, state, runs }
	}

	const tables = (state: ReturnType<typeof makeFakeDurableObjectState>) =>
		state.storage.sql
			.exec<{ name: string }>(
				"SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'",
			)
			.toArray()

	it("stops the running turn and wipes the transcript and the heartbeat", async () => {
		const { session, state, runs } = running()
		assert.isAbove(session.history().length, 0)
		assert.isAbove(state.alarms.length, 0)

		await Effect.runPromise(session.erase())

		assert.strictEqual(runs[0]?.signal?.reason, "erased")
		assert.deepStrictEqual(state.alarms, [])
		assert.deepStrictEqual(tables(state), [])
	})

	it("lets a turn still draining write nothing, and erases again without failing", async () => {
		const { session, state } = running()
		await Effect.runPromise(session.erase())

		assert.strictEqual(session.append({ type: "text-delta", messageId: "a1", text: "late" }), 0)
		session.alarm()
		await Effect.runPromise(session.erase())
		assert.deepStrictEqual(tables(state), [])
	})

	it("refuses an erase that names another org over RPC", async () => {
		const { session } = running()
		const rpc = chatSessionRpc(session)

		assert.isFalse(await Effect.runPromise(rpc.erase({ sessionId: "org_test:tab", orgId: "org_other" })))
		assert.isAbove(session.history().length, 0)
		assert.isTrue(await Effect.runPromise(rpc.erase({ sessionId: "org_test:tab", orgId: "org_test" })))
	})
})

describe("ChatSession pagination and history snapshots", () => {
	it("bounds since(cursor) to EVENTS_PAGE_LIMIT and drains all pages in subscribe(0)", async () => {
		const { session } = makeSession()
		const totalDeltas = EVENTS_PAGE_LIMIT + 75
		session.append({ type: "turn-start", messageId: "a1" })
		for (let i = 0; i < totalDeltas; i++) {
			session.append({ type: "text-delta", messageId: "a1", text: "x" })
		}
		session.append({ type: "turn-end", messageId: "a1", reason: "stop" })

		// `since(0)` is bounded to one page.
		const firstPage = session.since(0)
		assert.lengthOf(firstPage, EVENTS_PAGE_LIMIT)
		assert.strictEqual(firstPage[0]?.seq, 1)
		assert.strictEqual(firstPage.at(-1)?.seq, EVENTS_PAGE_LIMIT)

		// `subscribe(0)` loops across pages without dropping or duplicating any frame.
		const stream = session.subscribe(0)
		const reader = stream.getReader()
		const decoder = new TextDecoder()
		let raw = ""
		for (;;) {
			const chunk = await reader.read()
			if (chunk.done) break
			raw += decoder.decode(chunk.value, { stream: true })
		}
		raw += decoder.decode()
		const ids = Arr.flatMap(Str.split("\n")(raw), (line) =>
			Str.startsWith("id: ")(line) ? [Number(Str.slice(4)(line))] : [],
		)
		assert.lengthOf(ids, totalDeltas + 2)
		assert.strictEqual(ids[0], 1)
		assert.strictEqual(ids.at(-1), totalDeltas + 2)
	})

	it("persists a history snapshot on turn completion and folds only newer events after cold start", async () => {
		const { session, state } = makeSession()
		session.append({ type: "user-message", id: "u1", text: "first question" })
		session.append({ type: "turn-start", messageId: "a1" })
		session.append({ type: "text-delta", messageId: "a1", text: "first answer" })
		session.append({
			type: "tool-call",
			messageId: "a1",
			callId: "p1",
			name: "create_alert_rule",
			input: { name: "high p99" },
			proposed: true,
		})
		const endSeq = session.append({ type: "turn-end", messageId: "a1", reason: "stop" })

		const snap = state.storage.sql
			.exec<{ last_seq: number; messages: string }>(
				"SELECT last_seq, messages FROM history_snapshot WHERE id = 1",
			)
			.toArray()[0]
		assert.isDefined(snap)
		assert.strictEqual(snap?.last_seq, endSeq)

		// Cold-start a new ChatSession over the same SQLite state, and settle the proposal + add a turn.
		const revived = new ChatSession(state, {}, () =>
			Effect.succeed({ output: "Created rule.", isError: false }),
		)
		const outcome = await Effect.runPromise(
			revived.settleProposal({
				sessionId: "org_test:tab",
				toolCallId: "p1",
				decision: "approve",
				approver: { kind: "app" },
				tenant: TENANT,
			}),
		)
		assert.strictEqual(outcome, "decided")

		// Snapshot advances through the proposal settlement.
		const afterSettle = state.storage.sql
			.exec<{ last_seq: number }>("SELECT last_seq FROM history_snapshot WHERE id = 1")
			.one()
		assert.isAbove(afterSettle.last_seq, endSeq)

		// Appending a new in-flight turn folds incrementally on top of the persisted snapshot.
		revived.append({ type: "user-message", id: "u2", text: "second question" })
		revived.append({ type: "turn-start", messageId: "a2" })
		revived.append({ type: "text-delta", messageId: "a2", text: "second answer" })

		const history = revived.history()
		assert.lengthOf(history, 4)
		assert.strictEqual(history[0]?.text, "first question")
		assert.strictEqual(history[1]?.text, "first answer")
		assert.strictEqual(history[1]?.toolCalls[0]?.output, "Created rule.")
		assert.strictEqual(history[2]?.text, "second question")
		assert.strictEqual(history[3]?.text, "second answer")

		// Cold-starting again before `turn-end` replays only the events after `afterSettle.last_seq`.
		const revivedAgain = new ChatSession(state, {})
		const historyAgain = revivedAgain.history()
		assert.deepStrictEqual(
			Arr.map(historyAgain, (m) => ({
				id: m.id,
				text: m.text,
				callOutput: m.toolCalls[0]?.output,
			})),
			[
				{ id: "u1", text: "first question", callOutput: undefined },
				{ id: "a1", text: "first answer", callOutput: "Created rule." },
				{ id: "u2", text: "second question", callOutput: undefined },
				{ id: "a2", text: "second answer", callOutput: undefined },
			],
		)
	})

	it("skips oversized history snapshots without breaking turn completion, notify, or proposal settlement", async () => {
		const { session, state } = makeSession()
		session.append({ type: "user-message", id: "u1", text: "small" })
		session.append({ type: "turn-start", messageId: "a1" })
		session.append({ type: "text-delta", messageId: "a1", text: "ok" })
		const firstEndSeq = session.append({ type: "turn-end", messageId: "a1", reason: "stop" })

		// Build a second turn whose folded transcript exceeds MAX_HISTORY_SNAPSHOT_BYTES (1.5 MB).
		session.append({ type: "user-message", id: "u2", text: "large" })
		session.append({ type: "turn-start", messageId: "a2" })
		const chunk = Str.repeat(200_000)("x")
		for (let i = 0; i < 8; i++) {
			session.append({ type: "text-delta", messageId: "a2", text: chunk })
		}
		session.append({
			type: "tool-call",
			messageId: "a2",
			callId: "p-big",
			name: "create_alert_rule",
			input: { name: "big" },
			proposed: true,
		})
		const secondEndSeq = session.append({ type: "turn-end", messageId: "a2", reason: "stop" })
		assert.isAbove(secondEndSeq, firstEndSeq)

		// Snapshot stayed at the last valid size-safe seq instead of throwing or writing >1.5 MB.
		const snap = state.storage.sql
			.exec<{ last_seq: number }>("SELECT last_seq FROM history_snapshot WHERE id = 1")
			.one()
		assert.strictEqual(snap.last_seq, firstEndSeq)

		// Proposal settlement still succeeds and cold-start history still replays all events after firstEndSeq.
		const revived = new ChatSession(state, {}, () =>
			Effect.succeed({ output: "Approved.", isError: false }),
		)
		const outcome = await Effect.runPromise(
			revived.settleProposal({
				sessionId: "org_test:tab",
				toolCallId: "p-big",
				decision: "approve",
				approver: { kind: "app" },
				tenant: TENANT,
			}),
		)
		assert.strictEqual(outcome, "decided")

		const cold = new ChatSession(state, {})
		const messages = cold.history()
		assert.lengthOf(messages, 4)
		assert.strictEqual(messages[3]?.text.length, 1_600_000)
		assert.strictEqual(messages[3]?.toolCalls[0]?.output, "Approved.")
	})

	it("returns a detached snapshot from history() that later events cannot mutate", () => {
		const { session } = makeSession()
		session.append({ type: "user-message", id: "u1", text: "hi" })
		session.append({ type: "turn-start", messageId: "a1" })
		session.append({ type: "text-delta", messageId: "a1", text: "hel" })

		const snap = session.history()
		assert.lengthOf(snap, 2)
		assert.strictEqual(snap[1]?.text, "hel")

		// Subsequent events must not mutate the previously returned snapshot array or message objects.
		session.append({ type: "text-delta", messageId: "a1", text: "lo" })
		session.append({ type: "tool-call", messageId: "a1", callId: "c1", name: "lookup", input: {} })
		session.append({ type: "user-message", id: "u2", text: "next" })

		assert.lengthOf(snap, 2)
		assert.strictEqual(snap[1]?.text, "hel")
		assert.lengthOf(snap[1]?.toolCalls ?? [], 0)

		const latest = session.history()
		assert.lengthOf(latest, 3)
		assert.strictEqual(latest[1]?.text, "hello")
		assert.lengthOf(latest[1]?.toolCalls ?? [], 1)
	})
})
