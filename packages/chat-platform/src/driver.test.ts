/**
 * The driver, against a connector that is nobody's platform.
 *
 * `testchat` exists so these tests cannot accidentally encode one vendor's behaviour: it records
 * what it was asked to post and edit, and nothing else. Timing is `TestClock`, so throttling is
 * asserted rather than waited for.
 */
import { describe, expect, it } from "@effect/vitest"
import {
	decodeChatEventPayload,
	encodeChatEventPayload,
	makeChatSessionId,
	type ChatEvent,
	type ChatEventInput,
} from "@maple/domain/chat-session"
import { Duration, Effect, Fiber, Option, Stream, Array as Arr, String as Str } from "effect"
import { TestClock } from "effect/testing"
import { chatConnectorId } from "./connector"
import { driveChatTurn } from "./driver"
import { ChatOutboundError } from "./outbound"
import type { ChatMessageRef, ChatOutbound, ChatTarget, ChatWritePhase } from "./outbound"
import type { ChatBlock, ChatRenderContext } from "./render"

const sessionId = makeChatSessionId("org_1", "bot-42")

const context: ChatRenderContext = {
	appBaseUrl: "https://app.maple.dev",
	sessionId,
	chartImageUrl: () => null,
}

const target: ChatTarget = { workspaceId: "guild_1", channelId: "chan_1" }

const EDIT_INTERVAL = Duration.seconds(1)

/** Nobody's platform: the driver must not be testable only against a real vendor's behaviour. */
const TESTCHAT = chatConnectorId("testchat")

interface Recorder {
	readonly outbound: ChatOutbound
	/** Every post and edit, in order, as `<verb> <messageId>` plus the blocks it carried. */
	readonly calls: Array<{
		verb: "post" | "edit"
		ref: ChatMessageRef
		blocks: ReadonlyArray<ChatBlock>
		phase: ChatWritePhase | undefined
	}>
	readonly typing: Array<string>
}

/** Counted from 1: `failingEdits` the platform refuses, `lostPosts` arrive but lose their answer. */
const recorder = (
	maxMessageChars = 500,
	liveMessages = false,
	failingEdits: ReadonlyArray<number> = [],
	lostPosts: ReadonlyArray<number> = [],
	refusal: Pick<ChatOutboundError, "status" | "reason"> = {},
): Recorder => {
	let edits = 0
	const calls: Recorder["calls"] = []
	const typing: Array<string> = []
	let posted = 0
	return {
		calls,
		typing,
		outbound: {
			connectorId: TESTCHAT,
			limits: { maxMessageChars, minEditInterval: EDIT_INTERVAL },
			liveMessages,
			requiredConfig: [],
			transport: Effect.sync(() => ({
				post: (postTarget, blocks, phase) =>
					Effect.suspend(() => {
						const ref = { target: postTarget, messageId: `m${++posted}` }
						calls.push({ verb: "post", ref, blocks, phase })
						return lostPosts.includes(posted)
							? Effect.fail(
									new ChatOutboundError({
										connectorId: TESTCHAT,
										operation: "post",
										message: "No answer",
									}),
								)
							: Effect.succeed(ref)
					}),
				edit: (ref, blocks, phase) =>
					Effect.suspend(() => {
						if (failingEdits.includes(++edits))
							return Effect.fail(
								new ChatOutboundError({
									connectorId: TESTCHAT,
									operation: "edit",
									message: "Refused",
									...refusal,
								}),
							)
						calls.push({ verb: "edit", ref, blocks, phase })
						return Effect.void
					}),
				whisper: () => Effect.die("the driver answered a click"),
				typing: (typingTarget) => Effect.sync(() => void typing.push(typingTarget.channelId)),
				// A platform where a thread is just replies to a message opens one without any I/O.
				openThread: (request) => Effect.succeed(request.anchorMessageId),
				directMessage: () => Effect.die("the driver opened a direct message"),
				// Neither is the driver's concern: by the time a turn is being rendered, the conversation
				// it belongs to has been decided and the model has already been given it.
				conversation: () => Effect.die("the driver asked which conversation this is"),
				history: () => Effect.die("the driver asked what was said earlier"),
				destinations: () => Effect.die("the driver asked where alerts can go"),
			})),
		},
	}
}

/** Through the real codec, so the driver folds exactly what the wire would hand it. */
const event = (seq: number, input: ChatEventInput): ChatEvent =>
	decodeChatEventPayload(encodeChatEventPayload(input), seq)

/** A stream that makes the clock wait `delay` before each event, so throttling is observable. */
const timeline = (steps: ReadonlyArray<readonly [Duration.Duration, ChatEvent]>) =>
	Stream.fromIterable(steps).pipe(Stream.mapEffect(([delay, next]) => Effect.as(Effect.sleep(delay), next)))

const NOW = Duration.zero

/** Whatever the status line names, if a message is carrying one at all. */
const working = (blocks: ReadonlyArray<ChatBlock>): ReadonlyArray<string> =>
	Arr.flatMap(blocks, (block) =>
		block.kind === "activity" ? Arr.map(block.tools, (tool) => tool.label) : [],
	)

describe("driveChatTurn", () => {
	it.effect("leaves the streaming render on interrupt, with the ending on the last posted message", () =>
		Effect.gen(function* () {
			const chat = recorder(40)
			const fiber = yield* Effect.forkChild(
				driveChatTurn({
					events: Stream.concat(
						timeline([
							[NOW, event(1, { type: "turn-start", messageId: "a1" })],
							[NOW, event(2, { type: "text-delta", messageId: "a1", text: "First part." })],
							[
								Duration.millis(1500),
								event(3, {
									type: "text-delta",
									messageId: "a1",
									text: " A much longer second part that needs another message.",
								}),
							],
						]),
						Stream.never,
					),
					messageId: "a1",
					outbound: chat.outbound,
					target,
					context,
				}),
			)
			yield* TestClock.adjust("1 second")
			const posts = Arr.filter(chat.calls, (call) => call.verb === "post").length
			yield* TestClock.adjust("600 millis")
			yield* Fiber.interrupt(fiber)

			// No message is posted on the way out: the turn may not grow once nobody follows it.
			expect(Arr.filter(chat.calls, (call) => call.verb === "post").length).toBe(posts)
			const last = Arr.getUnsafe(chat.calls, chat.calls.length - 1)
			expect(last.phase).toBe("final")
			expect(Arr.filter(last.blocks, (block) => block.kind === "notice")).toEqual([
				{
					kind: "notice",
					tone: "info",
					text: "Still working on this. The full answer will replace this message when it is ready.",
				},
			])
		}),
	)

	it.effect.each([{ status: 502 }, { status: 429, reason: "rate_limited" as const }])(
		"an edit refused with $status neither stops the updates nor leaves the answer unfinished",
		(refusal) =>
			Effect.gen(function* () {
				// The first update, then the first two tries at the finished answer.
				const chat = recorder(500, false, [1, 3, 4], [], refusal)
				const fiber = yield* Effect.forkChild(
					driveChatTurn({
						events: timeline([
							[NOW, event(1, { type: "turn-start", messageId: "a1" })],
							[NOW, event(2, { type: "text-delta", messageId: "a1", text: "One." })],
							[
								Duration.millis(1500),
								event(3, { type: "text-delta", messageId: "a1", text: " Two." }),
							],
							[
								Duration.millis(1000),
								event(4, { type: "text-delta", messageId: "a1", text: " Three." }),
							],
							[NOW, event(5, { type: "turn-end", messageId: "a1", reason: "stop" })],
						]),
						messageId: "a1",
						outbound: chat.outbound,
						target,
						context,
					}),
				)
				yield* TestClock.adjust("20 seconds")
				yield* Fiber.join(fiber)
				const edits = Arr.filter(chat.calls, (call) => call.verb === "edit")
				expect(Arr.map(edits, (call) => call.phase)).toEqual(["streaming", "final"])
				expect(Arr.map(edits, (call) => Str.includes("Three.")(JSON.stringify(call.blocks)))).toEqual(
					[false, true],
				)
			}),
	)

	it.effect("a post that lost its answer is not posted again by each update", () =>
		Effect.gen(function* () {
			const chat = recorder(40, false, [], [2, 3])
			const text = (seq: number) =>
				event(seq, { type: "text-delta", messageId: "a1", text: "\n\nAnother paragraph of text." })
			const fiber = yield* Effect.forkChild(
				driveChatTurn({
					events: timeline([
						[NOW, event(1, { type: "turn-start", messageId: "a1" })],
						[NOW, event(2, { type: "text-delta", messageId: "a1", text: "First part." })],
						[Duration.millis(1500), text(3)],
						[Duration.seconds(2), text(4)],
						[Duration.seconds(2), text(5)],
						[
							Duration.seconds(2),
							event(6, { type: "turn-end", messageId: "a1", reason: "stop" }),
						],
					]),
					messageId: "a1",
					outbound: chat.outbound,
					target,
					context,
				}).pipe(Effect.exit),
			)
			yield* TestClock.adjust("20 seconds")
			yield* Fiber.join(fiber)
			// The placeholder, the lost post, and the final write's one try.
			expect(Arr.filter(chat.calls, (call) => call.verb === "post")).toHaveLength(3)
		}),
	)

	it.effect("names a sub-agent by the agent it delegates to on the status line", () =>
		Effect.gen(function* () {
			const chat = recorder()
			const fiber = yield* Effect.forkChild(
				driveChatTurn({
					events: timeline([
						[NOW, event(1, { type: "turn-start", messageId: "a1" })],
						[
							NOW,
							event(2, {
								type: "tool-call",
								messageId: "a1",
								callId: "t1",
								name: "task_reviewer",
								input: {},
							}),
						],
						[
							NOW,
							event(3, {
								type: "turn-start",
								messageId: "s1",
								task: { id: "t1", agent: "reviewer", parentMessageId: "a1" },
							}),
						],
						[
							Duration.millis(1500),
							event(4, { type: "turn-end", messageId: "a1", reason: "stop" }),
						],
					]),
					messageId: "a1",
					outbound: chat.outbound,
					target,
					context,
				}),
			)

			yield* TestClock.adjust("3 seconds")
			yield* Fiber.join(fiber)

			// The delegation is a line on the same status block, named for the agent it runs.
			expect(
				Arr.findFirst(chat.calls, (call) => working(call.blocks).length > 0).pipe(
					Option.map((call) => call.blocks),
					Option.getOrUndefined,
				),
			).toEqual([
				{
					kind: "activity",
					tools: [{ label: "Delegating to reviewer", status: "running", detail: "1 step" }],
				},
			])
		}),
	)
})
