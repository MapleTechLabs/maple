import { describe, expect, it } from "@effect/vitest"
import { AlertingClusterWake, type AlertingClusterTrigger } from "@maple/backend-platform/cluster-wake"
import { Database, type DatabaseApi } from "@maple/backend-platform/DatabaseLive"
import { AlertFlowRunner } from "@maple/backend-alerting/AlertFlowRunner"
import { AlertsService } from "@maple/backend-alerting/AlertsService"
import { AlertDeliveryService } from "@maple/backend-alerting/AlertDeliveryService"
import { CostBudgetSource } from "@maple/backend-alerting/cost-budget-port"
import { ErrorsService } from "@maple/backend-errors/ErrorsService"
import { InvestigationAlertHooks } from "@maple/backend-errors/investigation-alert-hooks"
import { ServiceMapRollupService } from "@maple/backend-observability/service-map/ServiceMapRollupService"
import { IssueEscalationId, OrgId } from "@maple/primitives"
import { Cause, Context, Effect, Exit, Fiber, Layer, Option, Order, Schema, Array as Arr } from "effect"
import { TestClock } from "effect/testing"
import { env as workerEnv } from "../test/stubs/cloudflare-workers"
import { ALERTING_CRONS, ALERTING_SCHEDULE, scheduleFor, type TickLane } from "./schedule"
import { fireLanes } from "./tick-dispatch"
import {
	catchTickFailure,
	layerAlertDeliveryWake,
	layerAlertFlowWake,
	layerTick,
	scheduledTickNames,
	scheduledTicks,
	selectLaneProgram,
	tickProgramsFrom,
	type ScheduledTickPrograms,
} from "./scheduled"

const recordingTicks = (
	calls: Array<string>,
	overrides: Partial<ScheduledTickPrograms> = {},
): ScheduledTickPrograms => ({
	...tickProgramsFrom((name) => Effect.sync(() => calls.push(name)).pipe(Effect.asVoid)),
	...overrides,
})

const ALL_LANES: ReadonlyArray<TickLane> = Arr.flatMap(
	ALERTING_CRONS,
	(cron): ReadonlyArray<TickLane> => ALERTING_SCHEDULE[cron].lanes,
)

const buildLane = <L extends TickLane>(lane: L, env = workerEnv) =>
	Effect.scoped(Layer.build(layerTick(lane, env) as Layer.Layer<unknown, unknown>)).pipe(Effect.asVoid)

const MINUTE = "* * * * *"
const overdueEscalation: AlertingClusterTrigger = {
	_tag: "IssueEscalation",
	orgId: Schema.decodeSync(OrgId)("org_1"),
	escalationId: Schema.decodeSync(IssueEscalationId)("3f0d6f0e-6f5c-4b0e-9d3a-6f1f7d1f2a10"),
	dueAt: 0,
}

/** The production sweep over a database that answers `execute`, recording what it wakes. */
const sweepWith = (woken: Array<AlertingClusterTrigger>, execute: Effect.Effect<unknown>) =>
	scheduledTicks.aiOutboxWake.pipe(
		Effect.provideService(Database, { execute: (() => execute) as DatabaseApi["execute"] }),
		Effect.provideService(AlertingClusterWake, {
			trigger: (trigger) => Effect.sync(() => woken.push(trigger)).pipe(Effect.as(true)),
		}),
	)

/** One minute fire, with every lane placed or every lane falling back to run inline. */
const fireMinute = (ticks: ScheduledTickPrograms, mode: "placed" | "inline") => {
	const run = (lane: string) => selectLaneProgram(MINUTE, lane, ticks)
	return fireLanes(ALERTING_SCHEDULE[MINUTE].lanes, {
		dispatch: (lane) => (mode === "inline" ? Effect.succeed(true) : run(lane).pipe(Effect.as(false))),
		runInline: run,
	})
}

describe("overdue outbox sweep", () => {
	it.effect.each(["placed", "inline"] as const)("runs whatever the error lane does (%s)", (mode) =>
		Effect.gen(function* () {
			const errorTicks = {
				fails: Effect.fail("boom").pipe(catchTickFailure("error")),
				hangs: Effect.never,
			}
			yield* Effect.forEach([errorTicks.fails, errorTicks.hangs], (error) =>
				Effect.gen(function* () {
					const woken: Array<AlertingClusterTrigger> = []
					const ticks = recordingTicks([], {
						error,
						aiOutboxWake: sweepWith(woken, Effect.succeed([overdueEscalation])),
					})
					const fire = yield* Effect.forkChild(fireMinute(ticks, mode))
					yield* TestClock.adjust("1 second")
					expect(woken).toEqual([overdueEscalation])
					yield* TestClock.adjust("110 seconds")
					expect(Exit.isSuccess(yield* Fiber.await(fire))).toBe(true)
				}),
			)
		}),
	)

	it.effect.each(["placed", "inline"] as const)(
		"leaves the other lanes alone when it breaks (%s)",
		(mode) =>
			Effect.forEach([Effect.die("database down"), Effect.never], (execute) =>
				Effect.gen(function* () {
					const calls: Array<string> = []
					const ticks = recordingTicks(calls, { aiOutboxWake: sweepWith([], execute) })
					const fire = yield* Effect.forkChild(fireMinute(ticks, mode))
					yield* TestClock.adjust("50 seconds")
					expect(Exit.isSuccess(yield* Fiber.await(fire))).toBe(true)
					expect(Arr.sort(calls, Order.String)).toEqual([
						"alert",
						"alertLongQuery",
						"error",
						"statusPages",
					])
				}),
			),
	)

	it.effect("builds its layer where the error lane cannot", () =>
		Effect.gen(function* () {
			const env = { ...workerEnv, MAPLE_INGEST_KEY_ENCRYPTION_KEY: "not-a-key" }
			expect(Exit.isFailure(yield* Effect.exit(buildLane("error", env)))).toBe(true)
			yield* buildLane("ai_outbox_wake", env)
		}),
	)
})

describe("alerting Effect root", () => {
	it.effect("acquires every lane's partitioned production layer graph", () =>
		Effect.gen(function* () {
			yield* Effect.forEach(ALL_LANES, (lane) => buildLane(lane), { discard: true })

			// partitions core alert lane from unrelated lanes and pins optional cross-domain ports
			yield* Effect.scoped(
				Effect.gen(function* () {
					const ctx = yield* Layer.build(layerTick("alert", workerEnv))
					expect(Option.isSome(Context.getOption(ctx, AlertsService))).toBe(true)
					expect(Option.isSome(Context.getOption(ctx, CostBudgetSource))).toBe(true)
					expect(Option.isNone(Context.getOption(ctx, ErrorsService))).toBe(true)
					expect(Option.isNone(Context.getOption(ctx, ServiceMapRollupService))).toBe(true)

					const longQueryCtx = yield* Layer.build(layerTick("alert_long_query", workerEnv))
					expect(Option.isSome(Context.getOption(longQueryCtx, CostBudgetSource))).toBe(true)

					const errorCtx = yield* Layer.build(layerTick("error", workerEnv))
					expect(Option.isSome(Context.getOption(errorCtx, InvestigationAlertHooks))).toBe(true)
				}),
			)

			// alertDelivery entity layer builds AlertDeliveryService without AlertsService
			yield* Effect.scoped(
				Effect.gen(function* () {
					const ctx = yield* Layer.build(
						layerAlertDeliveryWake.pipe(
							Layer.provideMerge(layerTick("cluster_reconcile", workerEnv)),
						),
					)
					expect(Option.isSome(Context.getOption(ctx, AlertDeliveryService))).toBe(true)
					expect(Option.isNone(Context.getOption(ctx, AlertsService))).toBe(true)
				}),
			)

			// alertFlowRun entity layer builds AlertFlowRunner without AlertsService
			yield* Effect.scoped(
				Effect.gen(function* () {
					const ctx = yield* Layer.build(
						layerAlertFlowWake({
							env: workerEnv,
							email: Option.none(),
							chatSessions: { idFromName: () => ({}), get: () => ({}) } as never,
							statusPages: Option.none(),
							clusterWake: Option.none(),
						}),
					)
					expect(Option.isSome(Context.getOption(ctx, AlertFlowRunner))).toBe(true)
					expect(Option.isNone(Context.getOption(ctx, AlertsService))).toBe(true)
				}),
			)

			// the outbox sweep needs only the database and the wake, never error ingestion
			yield* Effect.scoped(
				Effect.gen(function* () {
					const ctx = yield* Layer.build(layerTick("ai_outbox_wake", workerEnv))
					expect(Option.isSome(Context.getOption(ctx, Database))).toBe(true)
					expect(Option.isNone(Context.getOption(ctx, ErrorsService))).toBe(true)
				}),
			)

			// exposes AlertingClusterWake to the outbox sweep, alert, alert_long_query, and error cron lanes
			yield* Effect.scoped(
				Effect.gen(function* () {
					const fakeWake = Option.some({ trigger: () => Effect.succeed(true) })
					for (const lane of ["ai_outbox_wake", "alert", "alert_long_query", "error"] as const) {
						const ctx = yield* Layer.build(
							layerTick(
								lane,
								workerEnv,
								Option.none(),
								undefined,
								Option.none(),
								Option.none(),
								fakeWake,
							) as Layer.Layer<unknown, unknown>,
						)
						expect(Option.isSome(Context.getOption(ctx, AlertingClusterWake))).toBe(true)
					}
				}),
			)

			// runs every tick in exactly one lane of one cron, and no lane idle
			const perLane: Array<Array<string>> = []
			for (const cron of ALERTING_CRONS) {
				for (const lane of scheduleFor(cron)?.lanes ?? []) {
					const calls: Array<string> = []
					yield* selectLaneProgram(cron, lane, recordingTicks(calls))
					perLane.push(calls)
				}
			}
			expect(Arr.sort(Arr.flatten(perLane), Order.String)).toEqual(
				Arr.sort(scheduledTickNames, Order.String),
			)
			expect(Arr.every(perLane, (calls) => calls.length > 0)).toBe(true)
		}),
	)

	it("keeps every cron within the Workers limit of six simultaneous connections", () => {
		for (const cron of ALERTING_CRONS) {
			expect.soft(scheduleFor(cron)?.lanes.length ?? 0).toBeLessThanOrEqual(6)
		}

		// moves fix verification, alert flows, and issue escalations off cron onto Effect Cluster
		expect.soft(scheduledTickNames).not.toContain("fixVerification")
		expect.soft(scheduledTickNames).not.toContain("alertFlows")
		expect.soft(scheduledTickNames).not.toContain("escalation")
		const lanes = Arr.flatMap(ALERTING_CRONS, (cron) => scheduleFor(cron)?.lanes ?? [])
		expect.soft(lanes).toContain("cluster_reconcile")
	})

	it.effect("fails closed for an unknown cron or a lane of another cron", () =>
		Effect.gen(function* () {
			const calls: Array<string> = []
			yield* selectLaneProgram("1 2 3 4 5", "alert", recordingTicks(calls))
			yield* selectLaneProgram("0 * * * *", "alert", recordingTicks(calls))
			yield* selectLaneProgram("* * * * *", "nope", recordingTicks(calls))
			expect(calls).toEqual([])
		}),
	)

	it.effect("interrupts a lane at its cron's deadline and completes the fire", () =>
		Effect.gen(function* () {
			const calls: Array<string> = []
			const ticks = recordingTicks(calls, {
				alert: Effect.never.pipe(
					Effect.onInterrupt(() => Effect.sync(() => calls.push("alert interrupted"))),
				),
			})
			const fiber = yield* Effect.forkChild(selectLaneProgram("* * * * *", "alert", ticks))
			yield* TestClock.adjust("109 seconds")
			expect(fiber.pollUnsafe()).toBeUndefined()
			yield* TestClock.adjust("1 second")
			const exit = yield* Fiber.await(fiber)
			expect(Exit.isSuccess(exit)).toBe(true)
			expect(calls).toEqual(["alert interrupted"])
		}),
	)

	it.effect(
		"isolates ordinary tick failures and preserves interrupt-only causes for graceful worker teardown",
		() =>
			Effect.gen(function* () {
				{
					const exit = yield* Effect.fail("boom").pipe(
						catchTickFailure("expected test failure"),
						Effect.exit,
					)
					expect(Exit.isSuccess(exit)).toBe(true)
				}

				{
					const exit = yield* Effect.interrupt.pipe(
						catchTickFailure("must not be logged"),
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
