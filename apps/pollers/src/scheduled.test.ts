import { describe, expect, it } from "@effect/vitest"
import { FIRST_DATA_SWEEP_INTERVAL } from "@maple/backend-core/org/FirstDataSweepService"
import { DigestService } from "@maple/backend-observability/digest/DigestService"
import { SecretResealService } from "@/services/secrets/SecretResealService"
import { Cause, Context, Duration, Effect, Exit, Fiber, Layer, Option, Order, Array as Arr } from "effect"
import { TestClock } from "effect/testing"
import { env as workerEnv } from "../test/stubs/cloudflare-workers"
import {
	clampDeadlineMs,
	deadlineMsFor,
	isLaneOf,
	MAX_CONCURRENT_HOPS,
	POLLERS_CRONS,
	POLLERS_SCHEDULE,
	remainingDeadlineMs,
	scheduleFor,
	type PollerTickLane,
} from "./schedule"
import {
	catchPollerTickFailure,
	isActivePollSummary,
	layerPollerTick,
	pollerTickNames,
	selectLaneProgram,
	tickProgramsFrom,
	type PollerTickPrograms,
} from "./scheduled"

const recordingTicks = (
	calls: Array<string>,
	overrides: Partial<PollerTickPrograms> = {},
): PollerTickPrograms => ({
	...tickProgramsFrom((name) => Effect.sync(() => calls.push(name)).pipe(Effect.asVoid)),
	...overrides,
})

const ALL_LANES: ReadonlyArray<PollerTickLane> = Arr.flatMap(
	POLLERS_CRONS,
	(cron): ReadonlyArray<PollerTickLane> => POLLERS_SCHEDULE[cron].lanes,
)

const buildLane = <L extends PollerTickLane>(lane: L) =>
	Effect.scoped(Layer.build(layerPollerTick(lane, workerEnv) as Layer.Layer<unknown, unknown>)).pipe(
		Effect.asVoid,
	)

describe("pollers Effect root", () => {
	it.effect("acquires every remaining cron lane's partitioned production layer graph", () =>
		Effect.gen(function* () {
			yield* Effect.forEach(ALL_LANES, buildLane, { discard: true })

			// partitions each poller lane from unrelated sweep services
			yield* Effect.scoped(
				Effect.gen(function* () {
					const ctx = yield* Layer.build(layerPollerTick("digest", workerEnv))
					expect(Option.isSome(Context.getOption(ctx, DigestService))).toBe(true)
					expect(Option.isNone(Context.getOption(ctx, SecretResealService))).toBe(true)
				}),
			)

			// runs every tick in exactly one lane of one cron, and no lane idle
			const perLane: Array<Array<string>> = []
			for (const cron of POLLERS_CRONS) {
				for (const lane of scheduleFor(cron)?.lanes ?? []) {
					const calls: Array<string> = []
					yield* selectLaneProgram(cron, lane, recordingTicks(calls))
					perLane.push(calls)
				}
			}
			expect(Arr.sort(Arr.flatten(perLane), Order.String)).toEqual(
				Arr.sort(pollerTickNames, Order.String),
			)
			expect(Arr.every(perLane, (calls) => calls.length > 0)).toBe(true)
		}),
	)

	it("keeps integration polling off the crons, only first_data on five minutes, and hops <= 6", () => {
		expect.soft(POLLERS_CRONS).not.toContain("* * * * *")
		expect.soft(scheduleFor("*/5 * * * *")?.lanes).toEqual(["first_data"])
		expect.soft(POLLERS_CRONS).not.toContain("2-59/5 * * * *")
		expect.soft(MAX_CONCURRENT_HOPS).toBeLessThanOrEqual(6)
		const lanes = Arr.flatMap(POLLERS_CRONS, (cron) => scheduleFor(cron)?.lanes ?? [])
		expect.soft(lanes).toContain("cluster_reconcile")

		// stops re-arming integration wakes for revoked/disconnected targets while keeping transient and paused skips active
		expect.soft(isActivePollSummary({ skipped: null })).toBe(true)
		expect.soft(isActivePollSummary({ skipped: "lease held" })).toBe(true)
		expect.soft(isActivePollSummary({ skipped: "backoff: rate limited" })).toBe(true)
		expect.soft(isActivePollSummary({ skipped: "source paused" })).toBe(true)
		expect.soft(isActivePollSummary({ skipped: "not connected" })).toBe(false)
		expect.soft(isActivePollSummary({ skipped: "grant revoked" })).toBe(false)
		expect.soft(isActivePollSummary({ skipped: "token rejected" })).toBe(false)
		expect.soft(isActivePollSummary({ skipped: "disconnected" })).toBe(false)
		expect.soft(isActivePollSummary({ skipped: "acctA: revoked; acctB: revoked" })).toBe(false)
		expect.soft(isActivePollSummary({ skipped: "acctA: revoked; acctB: lease held" })).toBe(true)

		// bounds queued lanes to the fire's shared deadline so no lane crosses into the next fire
		expect.soft(deadlineMsFor("*/15 * * * *")).toBe(600_000)
		expect.soft(remainingDeadlineMs("*/15 * * * *", 1_000_000, 1_590_000)).toBe(10_000)
		expect.soft(remainingDeadlineMs("*/15 * * * *", 1_000_000, 1_600_000)).toBe(0)
		expect.soft(clampDeadlineMs("*/15 * * * *", 10_000)).toBe(10_000)
		expect.soft(clampDeadlineMs("*/15 * * * *", 999_999)).toBe(600_000)
	})

	it.effect("sweeps first data every five minutes and checks overdue findings hourly", () =>
		Effect.gen(function* () {
			const ticksOf = (cron: string) =>
				Effect.gen(function* () {
					const calls: Array<string> = []
					yield* Effect.forEach(
						scheduleFor(cron)?.lanes ?? [],
						(lane) => selectLaneProgram(cron, lane, recordingTicks(calls)),
						{ discard: true },
					)
					return calls
				})
			expect(yield* ticksOf("*/5 * * * *")).toEqual(["firstData"])
			const hourly = yield* ticksOf("0 * * * *")
			expect(hourly).toContain("securityOverdue")
			expect(hourly).not.toContain("firstData")
			expect(yield* ticksOf("*/15 * * * *")).not.toContain("securityOverdue")
			// The sweep counts its six hours in fires, so its interval has to be this cron's.
			const cron = Arr.findFirst(POLLERS_CRONS, (each) => isLaneOf(each, "first_data"))
			expect(Option.getOrNull(cron)).toBe(`*/${Duration.toMinutes(FIRST_DATA_SWEEP_INTERVAL)} * * * *`)
			// Ends before the next fire, so two sweeps of one schedule do not overlap.
			expect(deadlineMsFor("*/5 * * * *")).toBe(240_000)
		}),
	)

	it.effect("honors a tighter remaining fire budget and defers when exhausted", () =>
		Effect.gen(function* () {
			const calls: Array<string> = []
			const ticks = recordingTicks(calls, {
				digest: Effect.never.pipe(
					Effect.onInterrupt(() => Effect.sync(() => calls.push("digest interrupted"))),
				),
			})
			yield* selectLaneProgram("*/15 * * * *", "digest", ticks, 0)
			expect(calls).toEqual([])

			const fiber = yield* Effect.forkChild(selectLaneProgram("*/15 * * * *", "digest", ticks, 10_000))
			yield* TestClock.adjust("9 seconds")
			expect(fiber.pollUnsafe()).toBeUndefined()
			yield* TestClock.adjust("1 second")
			const exit = yield* Fiber.await(fiber)
			expect(Exit.isSuccess(exit)).toBe(true)
			expect(calls).toEqual(["digest interrupted"])
		}),
	)

	it.effect("fails closed for an unknown cron or a lane of another cron", () =>
		Effect.gen(function* () {
			const calls: Array<string> = []
			yield* selectLaneProgram("*/5 * * * *", "vercel", recordingTicks(calls))
			yield* selectLaneProgram("0 * * * *", "digest", recordingTicks(calls))
			yield* selectLaneProgram("*/15 * * * *", "nope", recordingTicks(calls))
			expect(calls).toEqual([])
		}),
	)

	it.effect("interrupts a lane at its cron's deadline and completes the fire", () =>
		Effect.gen(function* () {
			const calls: Array<string> = []
			const ticks = recordingTicks(calls, {
				sessionChecks: Effect.never.pipe(
					Effect.onInterrupt(() => Effect.sync(() => calls.push("sessionChecks interrupted"))),
				),
			})
			const fiber = yield* Effect.forkChild(selectLaneProgram("*/15 * * * *", "session_checks", ticks))
			yield* TestClock.adjust("599 seconds")
			expect(fiber.pollUnsafe()).toBeUndefined()
			yield* TestClock.adjust("1 second")
			const exit = yield* Fiber.await(fiber)
			expect(Exit.isSuccess(exit)).toBe(true)
			expect(calls).toEqual(["sessionChecks interrupted"])
		}),
	)

	it.effect(
		"isolates ordinary tick failures and preserves interrupt-only causes for graceful worker teardown",
		() =>
			Effect.gen(function* () {
				{
					const exit = yield* Effect.fail("boom").pipe(
						catchPollerTickFailure("expected test failure"),
						Effect.exit,
					)
					expect(Exit.isSuccess(exit)).toBe(true)
				}

				{
					const exit = yield* Effect.interrupt.pipe(
						catchPollerTickFailure("must not be logged"),
						Effect.exit,
					)
					expect(Exit.isFailure(exit)).toBe(true)
					if (Exit.isFailure(exit)) {
						expect(Cause.hasInterruptsOnly(exit.cause)).toBe(true)
					}
				}
			}),
	)
})
