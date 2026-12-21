// SAFETY-FILE: JSON in this test is emitted by the fixture or unit under test before its fields are asserted.
/**
 * `ChatSession` — the durable transcript, against real SQLite.
 *
 * Everything here pins a defect that shipped green: the class typechecked, the branch's suite
 * passed, and chat was still broken end to end. The fold test in particular would have caught the
 * headline one on the first run.
 */
import { afterEach, assert, describe, it, vi } from "vitest"
import { DateTime, Effect, Array as Arr, Option, String as Str } from "effect"
import { encodeChatTurnTenant, type ChatTurnOrigin, type ChatTurnTenant } from "@maple/domain/chat-session"
import { ChatSession, MAX_TURN_RESUMES, TURN_STALE_MS, chatSessionRpc } from "./ChatSession"
import type { RunChatSessionTurnInput } from "./turn-runner"
import { annotateConversationExit, interruptOnAbort, makeTurnObservability } from "./turn-outcome"
import { makeRecordingTracer } from "@maple/backend-testing/recording-tracer"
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

	it("treats a legacy claim with no start time as stale, so a new turn is admitted", () => {
		const { session, state } = makeSession()
		state.storage.sql.exec(
			"UPDATE session SET running = 1, running_since = NULL, running_message_id = NULL WHERE id = 1",
		)

		assert.isFalse(session.running())
		assert.isDefined(begin(session), "the legacy claim no longer wedges the conversation")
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

	it.each(["success", "assessment", "failed write", "failed turn-start"] as const)(
		"hands off an approved revision or stops it on %s",
		async (scenario) => {
			const state = makeFakeDurableObjectState()
			const probe = {
				service: "api",
				environment: "prod",
				target: "charge",
				parameter: "provider",
				span_name: "payments.charge",
				root_operation: "POST /checkout",
				trace_id: "0123456789abcdef0123456789abcdef",
				if_supported: "Check upstream latency",
				if_refuted: "Review the retry policy",
				question: "Which path is slower?",
				revision: 7,
				expires_at_ms: DateTime.nowUnsafe().epochMilliseconds + 60000,
			}
			const calls: Array<{ tool: string; input: unknown }> = []
			const first = new ChatSession(
				state,
				{},
				({ tool, input }) => {
					calls.push({ tool, input })
					return Effect.succeed({
						output: "Applied",
						isError: false,
						...(tool === "investigate_probe" ? { probe } : undefined),
					})
				},
				() => Effect.never,
			)
			first.append({ type: "turn-start", messageId: "a1" })
			first.append({
				type: "tool-call",
				messageId: "a1",
				callId: "p",
				name: "investigate_probe",
				input: probe,
				proposed: true,
			})
			first.append({ type: "turn-end", messageId: "a1", reason: "stop" })
			const decision = {
				sessionId: "org_test:inv-1",
				toolCallId: "p",
				decision: "approve",
				approver: APP,
				tenant: TENANT,
			} as const
			if (scenario === "failed write" || scenario === "failed turn-start") {
				const append = first.append.bind(first)
				const failure = scenario === "failed write" ? "tool-result" : "turn-start"
				vi.spyOn(first, "append").mockImplementation((event) => {
					if (event.type === failure) throw new Error("INSERT failed")
					return append(event)
				})
				const exit = await Effect.runPromiseExit(first.settleProposal(decision))
				assert.equal(exit._tag, "Failure")
				assert.deepEqual(calls, [
					{ tool: "investigate_probe", input: probe },
					{
						tool: "stop_probe",
						input: { service: probe.service, environment: probe.environment, revision: 7 },
					},
				])
				assert.isFalse(first.running())
				if (scenario === "failed turn-start") {
					assert.equal(await Effect.runPromise(first.settleProposal(decision)), "settled")
					assert.isDefined(
						first.beginTurn({
							sessionId: decision.sessionId,
							messageId: "next",
							tenant: TENANT,
							origin: APP,
							text: "Continue",
						}),
					)
				}
				return
			}
			assert.equal(await Effect.runPromise(first.settleProposal(decision)), "decided")
			assert.lengthOf(calls, 1)
			const { cursor, messages, running } = await Effect.runPromise(
				chatSessionRpc(first).historySnapshot(),
			)
			assert.isTrue(running)
			assert.deepEqual(messages, first.history())
			assert.equal(cursor, first.cursor())
			const revived = recording(state)
			revived.session.alarm()
			assert.deepEqual(revived.runs[0]?.probe, probe)
			const resumed = revived.runs[0]!.messageId
			const [closed, started] = revived.session.since(cursor, 2)
			assert.include(closed, { type: "turn-end", nextMessageId: resumed })
			assert.include(started, { type: "turn-start", messageId: resumed })
			assert.equal(revived.session.abort("user"), "forbidden")
			assert.equal(
				revived.session.abort("user", { messageId: resumed, mayStopProbe: false }),
				"forbidden",
			)
			assert.equal(revived.session.abort("user", { messageId: null, mayStopProbe: true }), "stale")
			assert.equal(
				revived.session.abort("user", { messageId: messages.at(-1)!.id, mayStopProbe: true }),
				"stale",
			)
			assert.isTrue(revived.session.holdsTurn(resumed))
			if (scenario === "assessment") {
				revived.session.beginProbeAssessment(messages.at(-1)!.id)
				assert.equal(
					revived.session.abort("user", { messageId: resumed, mayStopProbe: false }),
					"forbidden",
				)
				revived.session.beginProbeAssessment(resumed)
				assert.equal(revived.session.abort("user", { messageId: null, mayStopProbe: false }), "stale")
				revived.session.abort("user", { messageId: resumed, mayStopProbe: false })
			} else {
				revived.session.abort("user", { messageId: resumed, mayStopProbe: true })
			}
			assert.isFalse(revived.session.running())
			assert.equal(await Effect.runPromise(revived.session.settleProposal(decision)), "settled")
		},
	)

	const beginReview = (session: ChatSession) =>
		session.beginTurn({
			sessionId: REVIEW_SESSION,
			messageId: "kickoff",
			text: KICKOFF,
			tenant: TENANT,
			origin: { kind: "autonomous" },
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
				...Option.match(Option.fromUndefinedOr(startedAt), {
					onNone: () => undefined,
					onSome: (startedAt) => ({ startedAt }),
				}),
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
})

describe("ChatSession abort interrupts the running turn", () => {
	it.each([
		{ phase: "collecting probe evidence", recordedTerminal: false, compactions: undefined },
		{ phase: "assessing probe evidence", recordedTerminal: false, compactions: 1 },
		{ phase: "after the terminal event", recordedTerminal: true, compactions: 1 },
	])("records the outcome when the claim is released $phase", async ({ recordedTerminal, compactions }) => {
		const { spans, tracer } = makeRecordingTracer()
		const observation = makeTurnObservability()
		if (recordedTerminal) observation.outcome = "stop"
		if (compactions !== undefined) observation.compactions = compactions
		await Effect.runPromise(
			annotateConversationExit(observation, AbortSignal.abort("user"), {
				recordedTerminal,
				holdsTurn: () => false,
			}).pipe(Effect.withSpan("chat.turn"), Effect.withTracer(tracer)),
		)
		const attributes = spans[0]?.attributes
		assert.strictEqual(attributes?.get("maple.chat.outcome"), recordedTerminal ? "stop" : "aborted")
		assert.strictEqual(attributes?.get("maple.chat.abort_reason"), recordedTerminal ? undefined : "user")
		assert.strictEqual(attributes?.get("maple.chat.compactions"), compactions)
	})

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

	it("never expires a turn this activation is still running, however long it runs", () => {
		const { session, runs, state } = recording()
		const turn = begin(session, "u1")!.turnMessageId
		vi.useFakeTimers({ toFake: ["Date"] })
		const heartbeats = Math.ceil(TURN_STALE_MS / 30_000) + 10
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

	it("refuses an erase that names another org over RPC", async () => {
		const { session } = running()
		const rpc = chatSessionRpc(session)

		assert.isFalse(await Effect.runPromise(rpc.erase({ sessionId: "org_test:tab", orgId: "org_other" })))
		assert.isAbove(session.history().length, 0)
		assert.isTrue(await Effect.runPromise(rpc.erase({ sessionId: "org_test:tab", orgId: "org_test" })))
	})
})

describe("ChatSession pagination and history snapshots", () => {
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
})
