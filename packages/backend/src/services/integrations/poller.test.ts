import { assert, describe, it } from "@effect/vitest"
import { Deferred, Effect, Exit, Fiber, Option, Ref } from "effect"
import { type LeaseSpec, pollFailureHoldUntil, pollFailureOutcome, withLease } from "./poller"

interface Row {
	readonly id: string
	readonly leaseUntil: number | null
	readonly holdUntil: number | null
}

type RowSet = Partial<Pick<Row, "leaseUntil" | "holdUntil">>

const NOW = 1_000_000
const MINUTE = 60_000

/** One in-memory row with the claim and compare-and-set a Postgres spec writes. */
const makeRow = Effect.gen(function* () {
	const row = yield* Ref.make<Row>({ id: "row_1", leaseUntil: null, holdUntil: null })
	const spec: LeaseSpec<Row, RowSet, never> = {
		leaseMs: 4 * MINUTE,
		claim: (leaseUntil, now) =>
			Ref.modify(row, (current) => {
				const free =
					(current.leaseUntil === null || current.leaseUntil < now) &&
					(current.holdUntil === null || current.holdUntil <= now)
				if (!free) return [null, current]
				const claimed = { ...current, leaseUntil }
				return [claimed, claimed]
			}),
		write: (claimed, set) =>
			Ref.modify(row, (current) =>
				current.leaseUntil === claimed.leaseUntil ? [true, { ...current, ...set }] : [false, current],
			),
		release: (holdUntil) => ({ leaseUntil: null, holdUntil }),
	}
	return { row, spec }
})

describe("withLease", () => {
	it.effect("releases with the longest hold asked for, even when the body fails", () =>
		Effect.gen(function* () {
			const { row, spec } = yield* makeRow
			const exit = yield* Effect.exit(
				withLease(spec, NOW, (lease) =>
					Effect.gen(function* () {
						yield* lease.holdFor({ _tag: "IngestRefused", message: "over the plan limit" })
						yield* lease.holdFor({ _tag: "RateLimited", message: "slow down" })
						return yield* Effect.fail("boom")
					}),
				),
			)
			assert.isTrue(Exit.isFailure(exit))
			const released = yield* Ref.get(row)
			assert.isNull(released.leaseUntil)
			assert.strictEqual(
				released.holdUntil,
				pollFailureHoldUntil({ _tag: "IngestRefused", message: "" }, NOW),
			)
			// The hold keeps the next tick out until it runs out.
			const held = yield* withLease(spec, NOW + MINUTE, () => Effect.succeed("ran"))
			assert.isTrue(Option.isNone(held))
		}),
	)

	it.effect("releases the lease even when interrupted while claim is completing", () =>
		Effect.gen(function* () {
			const { row, spec } = yield* makeRow
			const claimStarted = yield* Deferred.make<void>()
			const allowClaimFinish = yield* Deferred.make<void>()
			const bodyRan = yield* Ref.make(false)

			const gatedSpec: LeaseSpec<Row, RowSet, never> = {
				...spec,
				claim: (leaseUntil, now) =>
					Effect.gen(function* () {
						yield* Deferred.succeed(claimStarted, undefined)
						yield* Deferred.await(allowClaimFinish)
						return yield* spec.claim(leaseUntil, now)
					}),
			}

			const fiber = yield* Effect.forkChild(
				withLease(gatedSpec, NOW, () => Ref.set(bodyRan, true)),
				{ startImmediately: true },
			)
			yield* Deferred.await(claimStarted)

			// Queue an interrupt while claim is in flight, then allow claim to commit.
			const interrupting = yield* Effect.forkChild(Fiber.interrupt(fiber), { startImmediately: true })
			yield* Effect.yieldNow
			yield* Deferred.succeed(allowClaimFinish, undefined)
			yield* Fiber.join(interrupting)

			// Claim finished uninterruptibly, body was interrupted before running, and release still ran.
			assert.isFalse(yield* Ref.get(bodyRan))
			assert.isNull((yield* Ref.get(row)).leaseUntil)
			const next = yield* withLease(spec, NOW, () => Effect.succeed("reclaimed"))
			assert.deepStrictEqual(next, Option.some("reclaimed"))
		}),
	)
})

describe("PollFailure", () => {
	it("reports a refused credential as disconnected and leaves a rate limit unreported", () => {
		assert.deepStrictEqual(pollFailureOutcome({ _tag: "Rejected", reason: "token revoked" }), {
			_tag: "Disconnected",
			reason: "token revoked",
		})
		assert.isNull(pollFailureOutcome({ _tag: "RateLimited", message: "slow down" }))
		assert.isNull(pollFailureHoldUntil({ _tag: "Upstream", message: "502" }, NOW))
	})
})
