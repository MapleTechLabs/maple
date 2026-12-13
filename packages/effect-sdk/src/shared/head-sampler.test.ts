import { assert, describe, it } from "@effect/vitest"
import { Effect, Number as Num, Tracer, Array as Arr, Record as Rec, String as Str } from "effect"
import { vi } from "vitest"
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

	it("emits the threshold the warehouse turns into the inverse of the rate", () => {
		// 0.99 has a threshold with leading zeros, which must survive the encoding.
		for (const rate of [0.99, 0.5, 0.25, 0.1, 0.01, 0.001]) {
			const decision = makeHeadSampler(() => rate).decide(traceId("ffffffffffffff"))
			assert.isTrue(decision.sampled)
			assert.match(decision.traceState ?? "", /^ot=th:[0-9a-f]{1,14}$/)
			const weight = warehouseSampleRate(decision.traceState ?? "")
			assert.closeTo(weight, 1 / rate, (1 / rate) * 1e-6)
		}
	})

	it("samples everything, with no tracestate, at 1 or when unset", () => {
		for (const rate of [1, undefined]) {
			const decision = makeHeadSampler(() => rate).decide(traceId("00000000000000"))
			assert.deepStrictEqual(decision, { sampled: true, traceState: undefined })
		}
	})

	it("drops every root at 0", () => {
		const off = makeHeadSampler(() => 0)
		assert.isFalse(off.decide(traceId("ffffffffffffff")).sampled)
	})

	it("clamps a rate that is out of range or not a number, with a warning", () => {
		const warnings: Array<unknown> = []
		const warn = vi.spyOn(console, "warn").mockImplementation((message) => void warnings.push(message))
		assert.isFalse(makeHeadSampler(() => -0.5).decide(traceId("ffffffffffffff")).sampled)
		assert.isTrue(makeHeadSampler(() => Number.NaN).decide(traceId("00000000000000")).sampled)
		assert.isTrue(makeHeadSampler(() => 25).decide(traceId("00000000000000")).sampled)
		warn.mockRestore()
		assert.strictEqual(warnings.length, 3)
	})

	it("reads the rate once, at the first decision", () => {
		let reads = 0
		const sampler = makeHeadSampler(() => {
			reads += 1
			return 0.5
		})
		assert.strictEqual(reads, 0)
		sampler.decide(traceId("ffffffffffffff"))
		sampler.decide(traceId("ffffffffffffff"))
		assert.strictEqual(reads, 1)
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

	it.effect("follows a sampled remote parent even at rate 0", () =>
		Effect.gen(function* () {
			const buffer = bufferAt(0)
			const parent = Tracer.externalSpan({
				traceId: traceId("00000000000000"),
				spanId: Str.repeat(16)("a"),
			})
			yield* Effect.void.pipe(Effect.withSpan("joined", { parent }), Effect.provide(buffer.tracerLayer))
			const [span] = buffer.drain()
			assert.strictEqual(span?.traceId, parent.traceId)
			// The remote sampler's weight is unknown here, so none is claimed.
			assert.isUndefined(span?.traceState)
		}),
	)

	it.effect("follows an unsampled remote parent even at rate 1", () =>
		Effect.gen(function* () {
			const buffer = bufferAt(1)
			const parent = Tracer.externalSpan({
				traceId: traceId("ffffffffffffff"),
				spanId: Str.repeat(16)("a"),
				sampled: false,
			})
			yield* Effect.void.pipe(Effect.withSpan("joined", { parent }), Effect.provide(buffer.tracerLayer))
			assert.strictEqual(buffer.size(), 0)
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

	it.effect("leaves spans untouched without a sampler", () =>
		Effect.gen(function* () {
			const buffer = makeSpanBuffer()
			yield* root(buffer)
			const [span] = buffer.drain()
			assert.isDefined(span)
			// `undefined` is left out of the JSON body, so the default wire format does not change.
			assert.isFalse(Str.includes("traceState")(JSON.stringify(span)))
		}),
	)
})
