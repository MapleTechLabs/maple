// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// The span name search keeps its typing: only the text standing when the pause after the last
// keystroke ends reaches the page, and a filter picked elsewhere meanwhile drops it.
import { Story } from "@effect/ui/testing"
import { Effect, type Scope } from "effect"
import { assert, describe, it } from "vitest"
import {
	SpanSearchBox,
	SpanSearchBoxEvents,
	SpanSearchBoxMessage,
	spanSearchShown,
	WaitSpanSearchDebounce,
} from "./SpanSearchBox"

const story = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

describe("span search box", () => {
	it("typed text reaches the page once the pause ends, and the box keeps showing it", () =>
		story(
			Effect.gen(function* () {
				const s = yield* Story.make(SpanSearchBox, { search: {} })
				s.send(SpanSearchBoxMessage.ChangedText({ text: "checkout" }))
				s.resolve(
					WaitSpanSearchDebounce,
					SpanSearchBoxMessage.CompletedDebounce({ version: 1 }),
				).emitted(SpanSearchBoxEvents.CommittedText({ text: "checkout" }))
				// The URL takes the text: the draft still shows over it.
				s.props(() => ({ search: { spanNames: ["checkout"], spanNameMatchMode: "contains" } }))
				assert.strictEqual(
					spanSearchShown(s.current.model, {
						spanNames: ["checkout"],
						spanNameMatchMode: "contains",
					}),
					"checkout",
				)
			}),
		))

	it("a pause from an earlier keystroke sends nothing; the last one sends the last text", () =>
		story(
			Effect.gen(function* () {
				const s = yield* Story.make(SpanSearchBox, { search: {} })
				s.send(SpanSearchBoxMessage.ChangedText({ text: "che" })).keepPending(WaitSpanSearchDebounce)
				s.send(SpanSearchBoxMessage.ChangedText({ text: "check" }))
				s.resolve(WaitSpanSearchDebounce, SpanSearchBoxMessage.CompletedDebounce({ version: 1 }))
				assert.lengthOf(s.current.emitted, 0)
				s.resolve(
					WaitSpanSearchDebounce,
					SpanSearchBoxMessage.CompletedDebounce({ version: 2 }),
				).emitted(SpanSearchBoxEvents.CommittedText({ text: "check" }))
			}),
		))

	it("a rail pick inside the pause cancels the typed text instead of being undone by it", () =>
		story(
			Effect.gen(function* () {
				const s = yield* Story.make(SpanSearchBox, { search: {} })
				s.send(SpanSearchBoxMessage.ChangedText({ text: "check" }))
				s.props(() => ({ search: { spanNames: ["GET /cart"] } }))
				s.resolve(WaitSpanSearchDebounce, SpanSearchBoxMessage.CompletedDebounce({ version: 1 }))
				assert.lengthOf(s.current.emitted, 0)
				assert.strictEqual(spanSearchShown(s.current.model, { spanNames: ["GET /cart"] }), "")
			}),
		))

	it("a pause pending across another filter still sends its text", () =>
		story(
			Effect.gen(function* () {
				const s = yield* Story.make(SpanSearchBox, { search: {} })
				s.send(SpanSearchBoxMessage.ChangedText({ text: "check" }))
				s.props(() => ({ search: { hasError: true } }))
				s.resolve(WaitSpanSearchDebounce, SpanSearchBoxMessage.CompletedDebounce({ version: 1 }))
				assert.deepStrictEqual(s.current.emitted, [
					SpanSearchBoxEvents.CommittedText({ text: "check" }),
				])
				s.emitted(SpanSearchBoxEvents.CommittedText({ text: "check" }))
			}),
		))

	it("text the URL already holds sends nothing", () =>
		story(
			Effect.gen(function* () {
				const s = yield* Story.make(SpanSearchBox, {
					search: { spanNames: ["check"], spanNameMatchMode: "contains" },
				})
				s.send(SpanSearchBoxMessage.ChangedText({ text: "check " }))
				s.resolve(WaitSpanSearchDebounce, SpanSearchBoxMessage.CompletedDebounce({ version: 1 }))
				assert.lengthOf(s.current.emitted, 0)
			}),
		))
})
