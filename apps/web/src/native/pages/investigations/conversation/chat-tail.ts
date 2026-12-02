// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The thread's live turn as a Subscription, while one runs. */
import { Subscription } from "@effect/ui"
import { Clock, Effect, Stream } from "effect"
import { tailEvents } from "./chat-api"
import { ChatMessage, type ChatModel } from "./chat-model"

/** `[sessionId, generation, cursor]` of the running turn, or `false` with none. */
const tailOf = (model: ChatModel | null): readonly [string, number, number] | false =>
	model === null || model.stream === null
		? false
		: [model.sessionId, model.stream.generation, model.stream.cursor]

/**
 * Each tail event batch as a chat message, stamped with the clock (a new assistant turn's
 * `createdAt`). A restarted tail reconnects from its cursor; the fold drops events it already saw.
 */
export const chatTail = <M>(model: ChatModel | null, toMessage: (message: ChatMessage) => M) =>
	Subscription.make("chatTail", tailOf(model), (tail) =>
		tail === false
			? Stream.empty
			: tailEvents(tail[0], tail[2]).pipe(
					Stream.mapEffect((output) =>
						Effect.map(Clock.currentTimeMillis, (nowMs) =>
							toMessage(
								output._tag === "Events"
									? ChatMessage.ReceivedChatEvents({
											generation: tail[1],
											events: output.events,
											nowMs,
										})
									: ChatMessage.FailedChatStream({
											generation: tail[1],
											message: output.message,
										}),
							),
						),
					),
				),
	)
