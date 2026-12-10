import { describe, expect, it } from "@effect/vitest"
import { CloudflareAnalyticsService } from "@maple/backend/services/integrations/CloudflareAnalyticsService"
import { PlanetScaleService } from "@maple/backend/services/integrations/PlanetScaleService"
import { Cause, Context, Effect, Exit, Fiber, Layer, Option, Order, Array as Arr } from "effect"
import { TestClock } from "effect/testing"
import { env as workerEnv } from "../test/stubs/cloudflare-workers"
import {
	clampDeadlineMs,
	deadlineMsFor,
	MAX_CONCURRENT_HOPS,
	POLLERS_CRONS,
	POLLERS_SCHEDULE,
	remainingDeadlineMs,
	scheduleFor,
	type PollerTickLane,
} from "./schedule"
import {
	catchPollerTickFailure,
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
	it.effect("acquires every lane's partitioned production layer graph", () =>
		Effect.forEach(ALL_LANES, buildLane, { discard: true }),
	)

	it.effect("partitions each poller lane from unrelated integration pollers", () =>
		Effect.scoped(
			Effect.gen(function* () {
				const ctx = yield* Layer.build(layerPollerTick("cloudflare_analytics", workerEnv))
				expect(Option.isSome(Context.getOption(ctx, CloudflareAnalyticsService))).toBe(true)
				expect(Option.isNone(Context.getOption(ctx, PlanetScaleService))).toBe(true)
			}),
		),
	)

	it.effect("runs every tick in exactly one lane of one cron, and no lane idle", () =>
		Effect.gen(function* () {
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

	it("eliminates the 2-59/5 stagger cron, caps concurrent self-hops to 6, and dispatches gcp_security in the first wave", () => {
		expect(POLLERS_CRONS).not.toContain("2-59/5 * * * *")
		expect(MAX_CONCURRENT_HOPS).toBeLessThanOrEqual(6)
		const fiveMinLanes = POLLERS_SCHEDULE["*/5 * * * *"].lanes
		expect(fiveMinLanes.indexOf("gcp_security")).toBeGreaterThanOrEqual(0)
		expect(fiveMinLanes.indexOf("gcp_security")).toBeLessThan(MAX_CONCURRENT_HOPS)
	})

	it("bounds queued lanes to the fire's shared deadline so no lane crosses into the next fire", () => {
		expect(deadlineMsFor("*/5 * * * *")).toBe(270_000)
		// A lane queued until t=260s gets only 10s left (finishing by t=270s, 30s before the t=300s fire).
		expect(remainingDeadlineMs("*/5 * * * *", 1_000_000, 1_260_000)).toBe(10_000)
		expect(remainingDeadlineMs("*/5 * * * *", 1_000_000, 1_270_000)).toBe(0)
		expect(remainingDeadlineMs("*/5 * * * *", 1_000_000, 1_290_000)).toBe(0)
		// Explicit timeoutMs can tighten a lane's budget, never extend it past the cron's ceiling.
		expect(clampDeadlineMs("*/5 * * * *", 10_000)).toBe(10_000)
		expect(clampDeadlineMs("*/5 * * * *", 999_999)).toBe(270_000)
	})

	it.effect("honors a tighter remaining fire budget and defers when exhausted", () =>
		Effect.gen(function* () {
			const calls: Array<string> = []
			const ticks = recordingTicks(calls, {
				gcpSecurity: Effect.never.pipe(
					Effect.onInterrupt(() => Effect.sync(() => calls.push("gcpSecurity interrupted"))),
				),
			})
			// Exhausted budget defers without starting the lane.
			yield* selectLaneProgram("*/5 * * * *", "gcp_security", ticks, 0)
			expect(calls).toEqual([])

			// Tighter remaining budget interrupts before the full 270s cron deadline.
			const fiber = yield* Effect.forkChild(
				selectLaneProgram("*/5 * * * *", "gcp_security", ticks, 10_000),
			)
			yield* TestClock.adjust("9 seconds")
			expect(fiber.pollUnsafe()).toBeUndefined()
			yield* TestClock.adjust("1 second")
			const exit = yield* Fiber.await(fiber)
			expect(Exit.isSuccess(exit)).toBe(true)
			expect(calls).toEqual(["gcpSecurity interrupted"])
		}),
	)

	it.effect("fails closed for an unknown cron or a lane of another cron", () =>
		Effect.gen(function* () {
			const calls: Array<string> = []
			yield* selectLaneProgram("2-59/5 * * * *", "vercel", recordingTicks(calls))
			yield* selectLaneProgram("0 * * * *", "vercel", recordingTicks(calls))
			yield* selectLaneProgram("* * * * *", "nope", recordingTicks(calls))
			expect(calls).toEqual([])
		}),
	)

	it.effect("interrupts a lane at its cron's deadline and completes the fire", () =>
		Effect.gen(function* () {
			const calls: Array<string> = []
			const ticks = recordingTicks(calls, {
				supabaseLogs: Effect.never.pipe(
					Effect.onInterrupt(() => Effect.sync(() => calls.push("supabaseLogs interrupted"))),
				),
			})
			const fiber = yield* Effect.forkChild(selectLaneProgram("* * * * *", "supabase_logs", ticks))
			yield* TestClock.adjust("109 seconds")
			expect(fiber.pollUnsafe()).toBeUndefined()
			yield* TestClock.adjust("1 second")
			const exit = yield* Fiber.await(fiber)
			expect(Exit.isSuccess(exit)).toBe(true)
			expect(calls).toEqual(["supabaseLogs interrupted"])
		}),
	)

	it.effect("isolates ordinary tick failures", () =>
		Effect.gen(function* () {
			const exit = yield* Effect.fail("boom").pipe(
				catchPollerTickFailure("expected test failure"),
				Effect.exit,
			)
			expect(Exit.isSuccess(exit)).toBe(true)
		}),
	)

	it.effect("preserves interrupt-only causes for graceful worker teardown", () =>
		Effect.gen(function* () {
			const exit = yield* Effect.interrupt.pipe(
				catchPollerTickFailure("must not be logged"),
				Effect.exit,
			)
			expect(Exit.isFailure(exit)).toBe(true)
			if (Exit.isFailure(exit)) {
				expect(Cause.hasInterruptsOnly(exit.cause)).toBe(true)
			}
		}),
	)
})
