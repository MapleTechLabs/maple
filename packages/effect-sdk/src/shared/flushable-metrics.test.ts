import { assert, describe, it } from "@effect/vitest"
import { Array as Arr, Effect, Metric, String as Str } from "effect"
import { makeMetricBuffer } from "./flushable-metrics.js"

const contextOf = (buffer: ReturnType<typeof makeMetricBuffer>) =>
	Effect.runSync(Effect.context().pipe(Effect.provide(buffer.layer)))

const observe = (buffer: ReturnType<typeof makeMetricBuffer>, read: () => number) =>
	Metric.registerUnsafe(Metric.gauge("queue.size"), contextOf(buffer), {
		get: () => ({ value: read() }),
		update: () => {},
		modify: () => {},
	})

const gaugeValues = (buffer: ReturnType<typeof makeMetricBuffer>) =>
	Arr.map(buffer.drain(), (snapshot) => snapshot.state)

describe("makeMetricBuffer observable metrics", () => {
	it("drains a registered observable without any update", () => {
		const buffer = makeMetricBuffer()
		observe(buffer, () => 2)
		assert.deepStrictEqual(gaugeValues(buffer), [{ value: 2 }])
	})

	it("reads the observable again on every drain", () => {
		const buffer = makeMetricBuffer()
		let size = 1
		observe(buffer, () => size)
		gaugeValues(buffer)
		size = 5
		assert.deepStrictEqual(gaugeValues(buffer), [{ value: 5 }])
	})

	it("stops draining once the observable is removed", () => {
		const buffer = makeMetricBuffer()
		const registration = observe(buffer, () => 1)
		gaugeValues(buffer)
		registration.remove()
		assert.deepStrictEqual(buffer.drain(), [])
	})

	it("keeps metrics working when consent is revoked before the first sample", () => {
		const buffer = makeMetricBuffer()
		observe(buffer, () => 4)
		buffer.setDisabled(true)
		assert.deepStrictEqual(buffer.drain(), [])
		buffer.setDisabled(false)
		Effect.runSync(Metric.update(Metric.counter("requests"), 1).pipe(Effect.provide(buffer.layer)))
		const drained = Arr.sortWith(buffer.drain(), (snapshot) => snapshot.id, Str.Order)
		assert.deepStrictEqual(
			Arr.map(drained, (snapshot) => [snapshot.id, snapshot.state]),
			[
				["queue.size", { value: 4 }],
				["requests", { count: 1, incremental: false }],
			],
		)
	})

	it("waits for consent, then drains an observable registered before it", () => {
		const buffer = makeMetricBuffer()
		buffer.setDisabled(true)
		observe(buffer, () => 3)
		assert.deepStrictEqual(buffer.drain(), [])
		buffer.setDisabled(false)
		assert.deepStrictEqual(gaugeValues(buffer), [{ value: 3 }])
	})

	it("still skips a drain when only updated metrics are unchanged", () => {
		const buffer = makeMetricBuffer()
		Effect.runSync(Metric.update(Metric.counter("requests"), 1).pipe(Effect.provide(buffer.layer)))
		assert.strictEqual(buffer.drain().length, 1)
		assert.deepStrictEqual(buffer.drain(), [])
	})

	it("never drains an observable sealed before consent was given", () => {
		const buffer = makeMetricBuffer()
		buffer.setDisabled(true)
		observe(buffer, () => 4)
		buffer.seal()
		assert.deepStrictEqual(buffer.drain(), [])
	})

	it("drains an observable once more after the seal, then stops", () => {
		const buffer = makeMetricBuffer()
		observe(buffer, () => 6)
		gaugeValues(buffer)
		buffer.seal()
		assert.deepStrictEqual(gaugeValues(buffer), [{ value: 6 }])
		assert.deepStrictEqual(buffer.drain(), [])
	})
})
