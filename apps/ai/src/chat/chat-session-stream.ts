import { Array as Arr, Effect, Schema } from "effect"
import { endsChatStream, type ChatEvent } from "@maple/domain/chat-session"
import { attempt, EVENTS_PAGE_LIMIT } from "./chat-session-schema"

/**
 * How long a subscription sits silent before the connection is recycled. Cloudflare caps a request
 * at a few minutes; 25s keeps it well inside that and inside typical proxy idle timeouts.
 *
 * This is a *silence* budget, not a connection lifetime: every batch that goes out resets it, so a
 * turn that streams for two minutes streams over one connection.
 */
const SUBSCRIBE_IDLE_MS = 25_000

/**
 * One SSE frame per event.
 *
 * Framed inside the Durable Object rather than at the route: the DO writes bytes straight into the
 * stream the route hands back, so the route does no per-event work at all.
 *
 * `id:` carries the seq so a client that drops mid-stream resumes from exactly where it stopped
 * rather than re-reading the whole log.
 */
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))
export const frameChatEvent = (event: ChatEvent): string => `id: ${event.seq}\ndata: ${encodeJson(event)}\n\n`

/** Sent once per connection so a browser falling back to its own reconnect logic paces itself. */
const RETRY_HINT = "retry: 1000\n\n"

export interface PumpChatEventsDeps {
	readonly since: (cursor: number, limit: number) => ReadonlyArray<ChatEvent>
	readonly appends: () => number
	readonly waitForAppend: (seen: number, timeoutMs: number) => Effect.Effect<boolean>
}

export const pumpChatEvents = (
	deps: PumpChatEventsDeps,
	writable: WritableStream<Uint8Array>,
	cursor: number,
): Promise<void> => {
	const encoder = new TextEncoder()
	const writer = writable.getWriter()
	const write = (frame: string) =>
		attempt("Could not write to the subscription", () => writer.write(encoder.encode(frame)))
	const pumpFrom = (position: number): Effect.Effect<void, Effect.Error<ReturnType<typeof write>>> =>
		Effect.gen(function* () {
			const seen = deps.appends()
			const events = deps.since(position, EVENTS_PAGE_LIMIT)
			yield* Effect.forEach(events, (event) => write(frameChatEvent(event)), { discard: true })
			if (Arr.some(events, endsChatStream)) return
			const nextPosition = events.at(-1)?.seq ?? position
			// A full page means more rows may already be waiting in SQLite: drain the next page
			// immediately rather than waiting for a new append.
			if (events.length === EVENTS_PAGE_LIMIT) return yield* pumpFrom(nextPosition)
			// The idle budget is spent on silence only: a batch that went out resets it, so a
			// long turn streams over one connection instead of being recycled mid-answer.
			if (!(yield* deps.waitForAppend(seen, SUBSCRIBE_IDLE_MS))) return
			return yield* pumpFrom(nextPosition)
		})
	const stream = write(RETRY_HINT).pipe(Effect.andThen(pumpFrom(cursor)))
	return Effect.runPromise(
		stream.pipe(
			Effect.ensuring(Effect.ignore(attempt("Could not close the subscription", () => writer.close()))),
			// The reader went away, or the stream was already closed. Either way the client resumes
			// from its own cursor, so a dropped subscription costs a reconnect, not the conversation.
			Effect.ignoreCause,
		),
	)
}
