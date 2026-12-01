// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { describe, expect, it } from "@effect/vitest"
import { Effect, Option, Array as Arr } from "effect"
import { makeSpanBuffer } from "../shared/flushable-tracer.js"
import { makeArgsScrubber } from "../foldkit/args.js"
import { makeEffectUiTracing } from "./tracing.js"

const setup = () => {
	const buffer = makeSpanBuffer()
	const tracing = makeEffectUiTracing({
		keepCommands: new Set(),
		scrubArgs: makeArgsScrubber(),
		captureException: () => undefined,
	})
	// What the observe Layer does: wrap the tracer already in context.
	Effect.runSync(Effect.map(Effect.provide(Effect.tracer, buffer.tracerLayer), tracing.wrap))
	return { buffer, tracing }
}

const attributes = (span: {
	readonly attributes: ReadonlyArray<{ readonly key: string; readonly value: unknown }>
}) => Arr.map(span.attributes, (kv) => [kv.key, kv.value])

describe("Effect UI slow phases", () => {
	it("records a slow update as a span with its message tag and a keyless path", () => {
		const { buffer, tracing } = setup()
		tracing.recordSlow({
			phase: "update",
			path: "/Recommendations[org_1|42]/Row[svc-checkout]",
			component: "Row",
			message: { _tag: "ClickedRow", serviceName: "checkout" },
			duration: 21.5,
			budget: 16,
		})
		const span = Option.getOrUndefined(Arr.head(buffer.drain()))
		expect(span?.name).toBe("effect_ui.update")
		expect(span === undefined ? [] : attributes(span)).toEqual([
			["maple.effect_ui.phase", { stringValue: "Update" }],
			["maple.effect_ui.duration_ms", { doubleValue: 21.5 }],
			["maple.effect_ui.threshold_ms", { intValue: 16 }],
			["maple.effect_ui.component", { stringValue: "Row" }],
			["maple.effect_ui.path", { stringValue: "/Recommendations/Row" }],
			["maple.effect_ui.message", { stringValue: "ClickedRow" }],
		])
	})

	it("records a slow flush without instance attributes", () => {
		const { buffer, tracing } = setup()
		tracing.recordSlow({ phase: "flush", duration: 40, budget: 16 })
		const span = Option.getOrUndefined(Arr.head(buffer.drain()))
		expect(span?.name).toBe("effect_ui.flush")
		expect(Arr.map(span?.attributes ?? [], (kv) => kv.key)).toEqual([
			"maple.effect_ui.phase",
			"maple.effect_ui.duration_ms",
			"maple.effect_ui.threshold_ms",
		])
	})
})
