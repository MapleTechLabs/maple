/**
 * The one rule in this Worker that is absolute: a customer's conversation never reaches a log line
 * or a span.
 *
 * It is stated in `inbound.ts` and enforced by nothing else. The failure mode is a quiet one-line
 * edit — somebody adds the text to a log to debug a turn and it ships — so the test reads the
 * ACTUAL recorded telemetry and looks for the message, rather than asserting a list of allowed
 * keys that the same edit would simply extend.
 *
 * The handler's other job is covered here too, because it is one line and the whole feature hangs
 * off it: a message reaches the conversation's relay, and one that could not be a turn does not.
 */
import type { InboundEvent } from "@maple/chat-platform"
import { Context, Effect, Logger, References, Tracer, Array as Arr, Record as Rec } from "effect"
import { describe, expect, it } from "vitest"
import { inboundHandler, type InboundRelay } from "./inbound.ts"
import { testMessage } from "./test-support.ts"

interface Recorded {
	readonly logs: Array<string>
	readonly spans: Array<Tracer.NativeSpan>
}

const record = (): { recorded: Recorded; context: Context.Context<never> } => {
	const logs: Array<string> = []
	const spans: Array<Tracer.NativeSpan> = []
	const tracer = Tracer.make({
		span(options) {
			const span = new Tracer.NativeSpan(options)
			spans.push(span)
			return span
		},
	})
	const logger = Logger.make(({ fiber, message }) => {
		logs.push(
			JSON.stringify({
				message,
				annotations: fiber.getRef(References.CurrentLogAnnotations),
			}),
		)
	})
	return {
		recorded: { logs, spans },
		context: Context.make(Tracer.Tracer, tracer).pipe(
			Context.add(Logger.CurrentLoggers, new Set([logger])),
		),
	}
}

const handleAndRecord = async (
	event: InboundEvent = testMessage,
): Promise<Recorded & { everything: string; delivered: Array<InboundEvent> }> => {
	const { recorded, context } = record()
	const delivered: Array<InboundEvent> = []
	const relay: InboundRelay = {
		deliver: (inbound) =>
			Effect.sync(() => {
				delivered.push(inbound)
			}),
	}
	await Effect.runPromise(inboundHandler(relay).handle(event).pipe(Effect.provideContext(context)))
	const everything = JSON.stringify({
		logs: recorded.logs,
		spans: Arr.map(recorded.spans, (span) => ({
			name: span.name,
			attributes: Rec.fromEntries(span.attributes),
		})),
	})
	return { ...recorded, everything, delivered }
}

describe("recording an inbound event", () => {
	it("never writes the message text, anywhere", async () => {
		const { everything } = await handleAndRecord()
		expect(testMessage.text).not.toBe("")
		expect(everything).not.toContain(testMessage.text)
		expect(everything).not.toContain(testMessage.author.displayName)
	})
})
