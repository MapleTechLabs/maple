import assert from "node:assert/strict"
import { Clock, Effect, Fiber, Number as Num, Tracer } from "effect"
import { probes } from "./effect-register.ts"
import { charge, quote, skip } from "./effect-app.ts"

const spans: Tracer.NativeSpan[] = []
const tracer = Tracer.make({
	span(options) {
		const span = new Tracer.NativeSpan(options)
		spans.push(span)
		return span
	},
})
const activation = {
	target: "Payment.charge",
	span_name: "Payment.charge",
	parameter: "provider",
	maxEvents: 3,
	expiresAt: Num.sum(Effect.runSync(Clock.currentTimeMillis), 30000),
}
assert.deepEqual(probes.manifest().targets, [
	{ target: "Payment.charge", span_name: "Payment.charge", parameters: ["provider"], bound: true },
	{ target: "Pricing.quote", span_name: "Pricing.quote", parameters: ["plan"], bound: true },
])
const events = () =>
	spans.flatMap((span) =>
		span.events
			.filter(([name]) => name === "maple.probe")
			.map(([, time, attributes]) => {
				assert.equal(span.name, attributes["maple.probe.target"])
				assert.ok(
					span.status._tag === "Ended" &&
						time >= span.status.startTime &&
						time <= span.status.endTime,
				)
				assert.equal(typeof attributes["maple.probe.duration_ms"], "number")
				if (span.name === "Payment.charge")
					assert.equal(span.attributes.get("test.case"), attributes["maple.probe.arg.provider"])
				return attributes
			}),
	)
const call = (provider: string) => charge("private-order", provider, "private-key")
const program = Effect.gen(function* () {
	const saved = call("visa")
	yield* saved
	assert.equal(probes.apply({ ...activation, revision: 1, parameter: "apiKey" }), "unavailable")
	assert.equal(probes.apply({ ...activation, revision: 2, parameter: "orderId" }), "unavailable")
	assert.equal(probes.apply({ ...activation, revision: 3 }), "active")
	yield* call("disabled").pipe(Effect.withTracerEnabled(false))
	yield* skip("blocked")
	const [value, failure] = yield* Effect.all([saved, Effect.flip(call("offline"))], {
		concurrency: "unbounded",
	})
	assert.deepEqual(value, ["private-order", "private-key"])
	assert.equal(failure, "payment offline")
	const pending = yield* Effect.forkChild(call("cancel"), { startImmediately: true })
	yield* Fiber.interrupt(pending)
	yield* call("over-budget")
	assert.deepEqual(
		events()
			.map((event) => event["maple.probe.arg.provider"])
			.sort(),
		["cancel", "offline", "visa"],
	)
	assert.ok(!JSON.stringify(events()).includes("private-"))
	assert.equal(probes.apply({ ...activation, revision: 4 }), "active")
	const stopped = yield* Effect.forkChild(call("late"), { startImmediately: true })
	assert.equal(probes.apply({ target: null, revision: 5 }), "stopped")
	yield* Fiber.join(stopped)
	yield* saved
	assert.equal(events().length, 3)
	assert.equal(
		probes.apply({
			...activation,
			revision: 6,
			maxEvents: 1,
			target: "Pricing.quote",
			span_name: "Pricing.quote",
			parameter: "plan",
		}),
		"active",
	)
	assert.equal(yield* quote("throw"), "throw")
	assert.equal(yield* quote("unexpected"), "unexpected")
	assert.equal(events().length, 3)
	assert.equal(yield* quote("pro"), "pro")
	assert.equal(events().at(-1)?.["maple.probe.arg.plan"], "pro")
})
try {
	await Effect.runPromise(program.pipe(Effect.withTracer(tracer)))
} finally {
	probes.close()
}
