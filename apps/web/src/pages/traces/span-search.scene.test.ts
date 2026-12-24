import { HtmlScene } from "effect/ui/html/testing"
import { Locator } from "effect/ui/testing"
import { Effect, type Scope } from "effect"
import { expect, it } from "vitest"
import {
	SpanSearchBox,
	SpanSearchBoxEvents,
	SpanSearchBoxMessage,
	WaitSpanSearchDebounce,
} from "./SpanSearchBox"

const TRACE_ID = "4bf92f3577b34da6a3ce929d0e0e4736"

const run = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

/** The box after `text` was typed and the pause ended. */
const typed = (text: string) =>
	Effect.map(HtmlScene.make(SpanSearchBox, { search: {} }), (s) =>
		s
			.type(Locator.attr("id", "traces-span-search"), text)
			.expectExact(WaitSpanSearchDebounce)
			.resolve(WaitSpanSearchDebounce, SpanSearchBoxMessage.CompletedDebounce({ version: 1 })),
	)

it.each([` ${TRACE_ID} `, `00-${TRACE_ID}-00f067aa0ba902b7-01`])("names the trace of %j", (text) =>
	expect(
		run(
			Effect.map(typed(text), (s) => {
				s.emitted(SpanSearchBoxEvents.PastedTraceId({ traceId: TRACE_ID }))
			}),
		),
	).resolves.toBeUndefined(),
)

it("filters the list by any other text", () =>
	expect(
		run(
			Effect.map(typed("checkout"), (s) => {
				s.emitted(SpanSearchBoxEvents.CommittedText({ text: "checkout" }))
			}),
		),
	).resolves.toBeUndefined())
