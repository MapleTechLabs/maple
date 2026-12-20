import { assert, describe, it } from "@effect/vitest"
import { OrgId } from "@maple/primitives"
import { Clock, Effect, Layer, Number as Num } from "effect"
import { TestRunner } from "effect/cluster"
import { TestClock } from "effect/testing"
import { dispatchOrgErasureTrigger, makeOrgErasureEntityLayer } from "./org-erasure-workflow"

const ORG_DELETED = OrgId.make("org_deleted")
const ORG_LARGE = OrgId.make("org_large")

describe("OrgErasureEntity", () => {
	it.effect("drains an org across multiple scheduled steps and stops when done", () => {
		const seen: Array<OrgId> = []
		const layer = makeOrgErasureEntityLayer((orgId) =>
			Clock.currentTimeMillis.pipe(
				Effect.map((now) => {
					seen.push(orgId)
					return { nextAtMs: seen.length < 3 ? Num.sum(now, 60_000) : null }
				}),
			),
		).pipe(Layer.provideMerge(TestRunner.layer))

		return Effect.gen(function* () {
			yield* dispatchOrgErasureTrigger(ORG_DELETED)
			// Duplicate wake in the same 15s slot coalesces onto the single serialized entity.
			yield* dispatchOrgErasureTrigger(ORG_DELETED)
			yield* TestClock.adjust("1 second")
			assert.strictEqual(seen.length, 1)

			yield* TestClock.adjust("65 seconds")
			assert.strictEqual(seen.length, 2)

			yield* TestClock.adjust("65 seconds")
			assert.strictEqual(seen.length, 3)

			// No further steps after returning nextAtMs: null.
			yield* TestClock.adjust("10 minutes")
			assert.strictEqual(seen.length, 3)

			// Re-seeding later (e.g. from hourly reconcile if rows remained) runs again without getting stuck.
			yield* dispatchOrgErasureTrigger(ORG_DELETED)
			yield* TestClock.adjust("1 second")
			assert.strictEqual(seen.length, 4)
		}).pipe(Effect.provide(layer))
	})

	it.effect("continues draining past 500 steps with no step cap", () => {
		let steps = 0
		const targetSteps = 505
		const layer = makeOrgErasureEntityLayer(() =>
			Clock.currentTimeMillis.pipe(
				Effect.map((now) => {
					steps = Num.increment(steps)
					return { nextAtMs: steps < targetSteps ? Num.sum(now, 15_000) : null }
				}),
			),
		).pipe(Layer.provideMerge(TestRunner.layer))

		return Effect.gen(function* () {
			yield* dispatchOrgErasureTrigger(ORG_LARGE)
			yield* TestClock.adjust("1 second")
			for (let i = 1; i < targetSteps; i = Num.increment(i)) {
				yield* TestClock.adjust("20 seconds")
			}
			assert.strictEqual(steps, targetSteps)
		}).pipe(Effect.provide(layer))
	})
})
