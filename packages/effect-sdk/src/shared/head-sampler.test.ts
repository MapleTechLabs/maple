import { assert, describe, it } from "@effect/vitest"
import { Effect, Number as Num, Array as Arr, Record as Rec, String as Str } from "effect"

import { makeSpanBuffer } from "./flushable-tracer.js"
import { makeHeadSampler } from "./head-sampler.js"

// The warehouse's `SampleRate` column default (`SAMPLE_RATE_EXPR` in
// packages/domain/src/tinybird/datasources.ts), ported: the first `th:<hex>` in
// TraceState, right-padded to 16 hex digits, is the rejected share of 2^64.
const warehouseSampleRate = (traceState: string): number => {
	const match = /th:([0-9a-f]+)/.exec(traceState)
	if (match === null || match[1] === undefined) return 1
	const rejected = Number(BigInt(`0x${Str.padEnd(16, "0")(match[1])}`)) / 2 ** 64
	return Num.divideUnsafe(1, Num.max(Num.subtract(1, rejected), 0.0001))
}

const traceId = (low56: string) => `${Str.repeat(9)("ab")}${low56}`

const bufferAt = (rate: number | undefined) => makeSpanBuffer({ sampler: makeHeadSampler(() => rate) })

const root = (buffer: ReturnType<typeof makeSpanBuffer>, effect: Effect.Effect<unknown> = Effect.void) =>
	effect.pipe(Effect.withSpan("root", { root: true }), Effect.provide(buffer.tracerLayer))

describe("makeHeadSampler", () => {
	it("keeps a trace whose low 56 bits reach the rejection threshold", () => {
		const half = makeHeadSampler(() => 0.5)
		assert.isTrue(half.decide(traceId("ffffffffffffff")).sampled)
		assert.isTrue(half.decide(traceId("80000000000000")).sampled)
		assert.isFalse(half.decide(traceId("7fffffffffffff")).sampled)
		assert.isFalse(half.decide(traceId("00000000000000")).sampled)
	})

	it("samples everything, with no tracestate, at 1 or when unset", () => {
		for (const rate of [1, undefined]) {
			const decision = makeHeadSampler(() => rate).decide(traceId("00000000000000"))
			assert.deepStrictEqual(decision, { sampled: true, traceState: undefined })
		}
	})
})

describe("head sampling in the tracer", () => {
	it.effect("honours the ratio over many trace ids", () =>
		Effect.gen(function* () {
			const buffer = bufferAt(0.25)
			yield* Effect.forEach(Arr.range(1, 4000), () => root(buffer), { discard: true })
			const kept = buffer.size() / 4000
			assert.isAbove(kept, 0.22)
			assert.isBelow(kept, 0.28)
		}),
	)

	it.effect("a kept trace carries the threshold on the root and every descendant", () =>
		Effect.gen(function* () {
			const buffer = bufferAt(0.5)
			const nested = Effect.void.pipe(Effect.withSpan("grandchild"), Effect.withSpan("child"))
			yield* Effect.forEach(Arr.range(1, 200), () => root(buffer, nested), { discard: true })
			const spans = buffer.drain()
			assert.isAbove(spans.length, 0)
			// Whole traces only: every kept trace id has its root and both descendants.
			const perTrace = Arr.groupBy(spans, (span) => span.traceId)
			assert.isTrue(Arr.every(Rec.values(perTrace), (trace) => trace.length === 3))
			assert.isTrue(Arr.every(spans, (span) => span.traceState === "ot=th:8"))
			assert.strictEqual(warehouseSampleRate("ot=th:8"), 2)
		}),
	)

	it.effect("drops a subtree named in dropSpanSubtrees inside a kept trace", () =>
		Effect.gen(function* () {
			const buffer = makeSpanBuffer({
				sampler: makeHeadSampler(() => 0.5),
				dropSpanSubtrees: ["poll"],
			})
			const nested = Effect.void.pipe(Effect.withSpan("query"), Effect.withSpan("poll"))
			yield* Effect.forEach(Arr.range(1, 64), () => root(buffer, nested), { discard: true })
			const spans = buffer.drain()
			assert.isAbove(spans.length, 0)
			assert.isTrue(Arr.every(spans, (span) => span.name === "root"))
		}),
	)
})
