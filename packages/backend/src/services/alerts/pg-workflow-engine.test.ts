import { afterEach, assert, describe, it } from "@effect/vitest"
import * as PG from "@maple-dev/effect-orm/postgres"
import {
	AlertFlowActivities,
	AlertFlowDeferreds,
	AlertFlowRuns,
	AlertFlowRunSteps,
	type AlertFlowRunRow,
} from "@maple/db/tables"
import { AlertFlowId, AlertFlowRunId, AlertRuleId, OrgId } from "@maple/domain/http"
import { Database, DatabaseError } from "@maple/backend/platform/DatabaseLive"
import { cleanupTestDbs, createTestDb, type TestDb } from "@maple/backend/testing/test-pglite"
import { Array as Arr, Cause, Duration, Effect, Exit, Schema } from "effect"

import { Activity, DurableClock, DurableDeferred, Workflow } from "effect/workflow"
import {
	completeFlowDeferred,
	CurrentWorkflowTx,
	interruptFlowRun,
	PgWorkflowTransactional,
	readInterruptReason,
	runClaimedWorkflow,
	WorkflowActivityCommitter,
	WorkflowActivityProjection,
} from "./pg-workflow-engine"

const trackedDbs: TestDb[] = []
afterEach(() => cleanupTestDbs(trackedDbs))

const orgId = Schema.decodeSync(OrgId)("org_pg_wf")
const flowId = Schema.decodeSync(AlertFlowId)("0199d000-0000-7000-8000-000000000001")
const ruleId = Schema.decodeSync(AlertRuleId)("0199d000-0000-7000-8000-000000000002")
const runId = Schema.decodeSync(AlertFlowRunId)("0199d000-0000-7000-8000-000000000003")

const TestWorkflow = Workflow.make("TestAlertFlow", {
	payload: { runId: Schema.String },
	success: Schema.Struct({ status: Schema.Literals(["completed", "suppressed"]), value: Schema.String }),
	error: Schema.Never,
	idempotencyKey: ({ runId }) => runId,
})

const seedRun = (attempt = 1) =>
	Effect.gen(function* () {
		const database = yield* Database
		const [row] = yield* database.execute((db) =>
			db.run(
				PG.insertInto(AlertFlowRuns)
					.values({
						id: runId,
						orgId,
						flowId,
						version: 1,
						mode: "live",
						groupKey: "__total__",
						triggerRuleId: ruleId,
						triggerNodeId: "sig",
						status: "running",
						tokensJson: { tokens: [], visited: [] },
						contextJson: {},
						incidentId: null,
						investigationId: null,
						nextWakeAt: 1_000,
						claimedAt: 1_000,
						attempt,
						failures: 0,
						acted: false,
						engineVersion: 2,
						startedAt: 1_000,
						endedAt: null,
						updatedAt: 1_000,
					})
					.returning(),
			),
		)
		if (row === undefined) return yield* Effect.fail("expected seeded alert_flow_runs row")
		return row
	})

const loadRun = () =>
	Effect.gen(function* () {
		const database = yield* Database
		const [row] = yield* database.execute((db) =>
			db.run(
				PG.from(AlertFlowRuns)
					.select()
					.where(($) => [$.id.eq(runId)])
					.limit(1),
			),
		)
		if (row === undefined) return yield* Effect.fail("expected alert_flow_runs row")
		return row
	})

const claimNext = (nowMs: number) =>
	Effect.gen(function* () {
		const database = yield* Database
		const current = yield* loadRun()
		const [claimed] = yield* database.execute((db) =>
			db.run(
				PG.update(AlertFlowRuns)
					.set({ claimedAt: nowMs, attempt: current.attempt + 1 })
					.where(($) => [$.id.eq(runId), $.attempt.eq(current.attempt)])
					.returning(),
			),
		)
		if (claimed === undefined) return yield* Effect.fail("expected claimed alert_flow_runs row")
		return claimed
	})

describe("PgWorkflowEngine", () => {
	it.effect("memoizes activities across durable clock sleeps and never shifts the wake deadline", () => {
		const testDb = createTestDb(trackedDbs)
		let gateCalls = 0
		let worldGatePass = true
		let nowMs = 1_000

		const execute = () =>
			Effect.gen(function* () {
				const gatePassed = yield* Activity.make({
					name: "node:gate",
					success: Schema.Boolean,
					execute: Effect.gen(function* () {
						gateCalls += 1
						const proj = yield* WorkflowActivityProjection
						proj.setStep({
							nodeId: "gate",
							port: worldGatePass ? "pass" : "suppressed",
							outcome: worldGatePass ? "passed" : "suppressed",
							detail: "checked",
							output: null,
							startedAt: nowMs,
							endedAt: nowMs,
						})
						return worldGatePass
					}),
				})
				if (!gatePassed) return { status: "suppressed" as const, value: "gated" }
				yield* DurableClock.sleep({ name: "wait:confirm", duration: Duration.minutes(3) })
				return { status: "completed" as const, value: "after_wait" }
			})

		return Effect.gen(function* () {
			const database = yield* Database
			const run1 = yield* seedRun(1)
			const r1 = yield* runClaimedWorkflow({
				database,
				now: Effect.sync(() => nowMs),
				run: run1,
				decideAt: nowMs,
				workflow: TestWorkflow,
				payload: { runId },
				execute,
				onSuspend: (_db, _run, earliest, decideAt) =>
					Effect.succeed({ status: "running", nextWakeAt: earliest ?? decideAt + 60_000 }),
				statusForSuccess: (v) => v.status,
				leaseRenewMs: null,
			})
			assert.strictEqual(r1.outcome, "suspended")
			assert.strictEqual(gateCalls, 1)
			const after1 = yield* loadRun()
			assert.strictEqual(after1.status, "running")
			assert.strictEqual(after1.nextWakeAt, 1_000 + 3 * 60_000)
			assert.deepStrictEqual(after1.tokensJson.tokens, [
				{ nodeId: "confirm", enteredAtMs: 1_000, wakeAtMs: 1_000 + 3 * 60_000 },
			])

			// External world flips; tick 2 arrives before the deadline -> gate is NOT re-evaluated, deadline stays pinned.
			worldGatePass = false
			nowMs = 1_000 + 60_000
			const run2 = yield* claimNext(nowMs)
			const r2 = yield* runClaimedWorkflow({
				database,
				now: Effect.sync(() => nowMs),
				run: run2,
				decideAt: nowMs,
				workflow: TestWorkflow,
				payload: { runId },
				execute,
				onSuspend: (_db, _run, earliest, decideAt) =>
					Effect.succeed({ status: "running", nextWakeAt: earliest ?? decideAt + 60_000 }),
				statusForSuccess: (v) => v.status,
				leaseRenewMs: null,
			})
			assert.strictEqual(r2.outcome, "suspended")
			assert.strictEqual(gateCalls, 1)
			assert.strictEqual((yield* loadRun()).nextWakeAt, 1_000 + 3 * 60_000)

			// Tick 3 arrives at the deadline -> clock fires, workflow completes using memoized gate=true.
			nowMs = 1_000 + 3 * 60_000
			const run3 = yield* claimNext(nowMs)
			const r3 = yield* runClaimedWorkflow({
				database,
				now: Effect.sync(() => nowMs),
				run: run3,
				decideAt: nowMs,
				workflow: TestWorkflow,
				payload: { runId },
				execute,
				onSuspend: (_db, _run, earliest, decideAt) =>
					Effect.succeed({ status: "running", nextWakeAt: earliest ?? decideAt + 60_000 }),
				statusForSuccess: (v) => v.status,
				leaseRenewMs: null,
			})
			assert.strictEqual(r3.outcome, "completed")
			if (r3.outcome === "completed") {
				assert.isTrue(r3.written)
				assert.strictEqual(r3.value.value, "after_wait")
			}
			assert.strictEqual(gateCalls, 1)
			const finalRow = yield* loadRun()
			assert.strictEqual(finalRow.status, "completed")
			assert.strictEqual(finalRow.nextWakeAt, null)
			const steps = yield* database.execute((db) =>
				db.run(
					PG.from(AlertFlowRunSteps)
						.select()
						.where(($) => [$.runId.eq(runId)]),
				),
			)
			assert.strictEqual(steps.length, 1)
			assert.strictEqual(steps[0]?.nodeId, "gate")
		}).pipe(Effect.provide(testDb.layer))
	})

	it.effect(
		"rolls back transactional domain writes when an activity suspends and commits once on replay",
		() => {
			const testDb = createTestDb(trackedDbs)
			const gateDeferred = DurableDeferred.make("tx_gate:ready", { success: Schema.String })
			let bodyExecutions = 0

			const execute = () =>
				Effect.gen(function* () {
					const value = yield* Activity.make({
						name: "act:tx_suspend",
						success: Schema.String,
						execute: Effect.gen(function* () {
							bodyExecutions += 1
							const tx = yield* CurrentWorkflowTx
							yield* tx
								.run(
									PG.update(AlertFlowRuns)
										.set({ acted: true })
										.where(($) => [$.id.eq(runId)]),
								)
								.pipe(Effect.orDie)
							return yield* DurableDeferred.await(gateDeferred)
						}),
					}).annotate(PgWorkflowTransactional, true)
					return { status: "completed" as const, value }
				})

			return Effect.gen(function* () {
				const database = yield* Database
				const run1: AlertFlowRunRow = yield* seedRun(1)
				const first = yield* runClaimedWorkflow({
					database,
					now: Effect.succeed(1_000),
					run: run1,
					decideAt: 1_000,
					workflow: TestWorkflow,
					payload: { runId },
					execute,
					onSuspend: (_db, _run, earliest, decideAt) =>
						Effect.succeed({ status: "running", nextWakeAt: earliest ?? decideAt + 60_000 }),
					statusForSuccess: (v) => v.status,
					leaseRenewMs: null,
				})
				assert.strictEqual(first.outcome, "suspended")
				assert.strictEqual(bodyExecutions, 1)
				// Domain write and journal row must both roll back when the transactional activity suspends.
				const afterSuspend = yield* loadRun()
				assert.isFalse(afterSuspend.acted)
				const actsAfterSuspend = yield* database.execute((db) =>
					db.run(
						PG.from(AlertFlowActivities)
							.select()
							.where(($) => [$.runId.eq(runId)]),
					),
				)
				assert.deepStrictEqual(actsAfterSuspend, [])

				// Complete the deferred externally, claim attempt 2, and replay.
				yield* database.execute((db) =>
					completeFlowDeferred(db, {
						orgId,
						runId,
						deferred: gateDeferred,
						exit: Exit.succeed("committed"),
						nowMs: 2_000,
					}),
				)
				yield* database.execute((db) =>
					db.run(
						PG.update(AlertFlowRuns)
							.set({ attempt: 2, claimedAt: 2_000 })
							.where(($) => [$.id.eq(runId)]),
					),
				)
				const run2 = yield* loadRun()
				const second = yield* runClaimedWorkflow({
					database,
					now: Effect.succeed(2_000),
					run: run2,
					decideAt: 2_000,
					workflow: TestWorkflow,
					payload: { runId },
					execute,
					onSuspend: (_db, _run, earliest, decideAt) =>
						Effect.succeed({ status: "running", nextWakeAt: earliest ?? decideAt + 60_000 }),
					statusForSuccess: (v) => v.status,
					leaseRenewMs: null,
				})
				assert.strictEqual(second.outcome, "completed")
				if (second.outcome === "completed") {
					assert.strictEqual(second.value.value, "committed")
				}
				assert.strictEqual(bodyExecutions, 2)
				const afterReplay = yield* loadRun()
				assert.isTrue(afterReplay.acted)
				const actsAfterReplay = yield* database.execute((db) =>
					db.run(
						PG.from(AlertFlowActivities)
							.select()
							.where(($) => [$.runId.eq(runId)]),
					),
				)
				assert.strictEqual(actsAfterReplay.length, 1)
				assert.strictEqual(actsAfterReplay[0]?.name, "act:tx_suspend")
			}).pipe(Effect.provide(testDb.layer))
		},
	)

	it.effect(
		"races a DurableDeferred against a DurableClock and wakes immediately on external completion",
		() => {
			const testDb = createTestDb(trackedDbs)
			const diagDeferred = DurableDeferred.make("investigate:inv:done", {
				success: Schema.String,
			})
			let nowMs = 1_000

			const execute = () =>
				Effect.gen(function* () {
					const winner = yield* DurableDeferred.raceAll({
						name: "inv_race",
						success: Schema.String,
						error: Schema.Never,
						effects: [
							DurableDeferred.await(diagDeferred),
							DurableClock.sleep({
								name: "investigate:inv",
								duration: Duration.minutes(10),
							}).pipe(Effect.as("timeout")),
						],
					})
					return { status: "completed" as const, value: winner }
				})

			return Effect.gen(function* () {
				const database = yield* Database
				const run1 = yield* seedRun(1)
				const r1 = yield* runClaimedWorkflow({
					database,
					now: Effect.sync(() => nowMs),
					run: run1,
					decideAt: nowMs,
					workflow: TestWorkflow,
					payload: { runId },
					execute,
					onSuspend: (_db, _run, earliest, decideAt) =>
						Effect.succeed({ status: "running", nextWakeAt: earliest ?? decideAt + 60_000 }),
					statusForSuccess: (v) => v.status,
					leaseRenewMs: null,
				})
				assert.strictEqual(r1.outcome, "suspended")
				assert.strictEqual((yield* loadRun()).nextWakeAt, 1_000 + 10 * 60_000)

				// External producer completes the diagnosis deferred at t = 61s -> wakes run immediately.
				nowMs = 61_000
				yield* database.execute((db) =>
					completeFlowDeferred(db, {
						orgId,
						runId,
						deferred: diagDeferred,
						exit: Exit.succeed("upstream_provider"),
						nowMs,
					}),
				)
				assert.strictEqual((yield* loadRun()).nextWakeAt, 61_000)

				const run2 = yield* claimNext(nowMs)
				const r2 = yield* runClaimedWorkflow({
					database,
					now: Effect.sync(() => nowMs),
					run: run2,
					decideAt: nowMs,
					workflow: TestWorkflow,
					payload: { runId },
					execute,
					onSuspend: (_db, _run, earliest, decideAt) =>
						Effect.succeed({ status: "running", nextWakeAt: earliest ?? decideAt + 60_000 }),
					statusForSuccess: (v) => v.status,
					leaseRenewMs: null,
				})
				assert.strictEqual(r2.outcome, "completed")
				if (r2.outcome === "completed") {
					assert.strictEqual(r2.value.value, "upstream_provider")
				}
			}).pipe(Effect.provide(testDb.layer))
		},
	)

	it.effect("runs durable Workflow.addFinalizer cleanup on interruptFlowRun and cancels the run", () => {
		const testDb = createTestDb(trackedDbs)
		const cleanedReasons: Array<string> = []
		let nowMs = 1_000

		const execute = () =>
			Effect.gen(function* () {
				yield* Workflow.addFinalizer((exit) =>
					Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)
						? Activity.make({
								name: "cleanup:resolve",
								execute: Effect.gen(function* () {
									const info = yield* readInterruptReason("cancelled")
									cleanedReasons.push(info.reason)
								}),
							})
						: Effect.void,
				)
				yield* DurableClock.sleep({ name: "wait:hold", duration: Duration.minutes(5) })
				return { status: "completed" as const, value: "done" }
			})

		return Effect.gen(function* () {
			const database = yield* Database
			const run1 = yield* seedRun(1)
			const r1 = yield* runClaimedWorkflow({
				database,
				now: Effect.sync(() => nowMs),
				run: run1,
				decideAt: nowMs,
				workflow: TestWorkflow,
				payload: { runId },
				execute,
				onSuspend: (_db, _run, earliest, decideAt) =>
					Effect.succeed({ status: "running", nextWakeAt: earliest ?? decideAt + 60_000 }),
				statusForSuccess: (v) => v.status,
				leaseRenewMs: null,
			})
			assert.strictEqual(r1.outcome, "suspended")

			nowMs = 30_000
			yield* database.execute((db) =>
				interruptFlowRun(db, {
					orgId,
					runId,
					reason: "the flow was disabled",
					resolveIncident: true,
					nowMs,
					bumpAttempt: true,
				}),
			)

			const run2 = yield* claimNext(nowMs)
			const r2 = yield* runClaimedWorkflow({
				database,
				now: Effect.sync(() => nowMs),
				run: run2,
				decideAt: nowMs,
				workflow: TestWorkflow,
				payload: { runId },
				execute,
				onSuspend: (_db, _run, earliest, decideAt) =>
					Effect.succeed({ status: "running", nextWakeAt: earliest ?? decideAt + 60_000 }),
				statusForSuccess: (v) => v.status,
				leaseRenewMs: null,
			})
			assert.strictEqual(r2.outcome, "cancelled")
			if (r2.outcome === "cancelled") {
				assert.isTrue(r2.written)
				assert.strictEqual(r2.reason, "the flow was disabled")
			}
			assert.deepStrictEqual(cleanedReasons, ["the flow was disabled"])
			assert.strictEqual((yield* loadRun()).status, "cancelled")
			const deferreds = yield* database.execute((db) =>
				db.run(
					PG.from(AlertFlowDeferreds)
						.select("name")
						.where(($) => [$.runId.eq(runId)]),
				),
			)
			assert.isTrue(Arr.some(deferreds, (d) => d.name === "Workflow/InterruptSignal"))
		}).pipe(Effect.provide(testDb.layer))
	})

	it.effect(
		"does not memoize transient defects inside an activity so the next tick retries cleanly",
		() => {
			const testDb = createTestDb(trackedDbs)
			let attempts = 0

			const execute = () =>
				Effect.gen(function* () {
					const out = yield* Activity.make({
						name: "flaky",
						success: Schema.String,
						execute: Effect.suspend(() => {
							attempts += 1
							if (attempts === 1) return Effect.die(new Error("transient blip"))
							return Effect.succeed("recovered")
						}),
					})
					return { status: "completed" as const, value: out }
				})

			return Effect.gen(function* () {
				const database = yield* Database
				const run1 = yield* seedRun(1)
				const exit1 = yield* Effect.exit(
					runClaimedWorkflow({
						database,
						now: Effect.succeed(1_000),
						run: run1,
						decideAt: 1_000,
						workflow: TestWorkflow,
						payload: { runId },
						execute,
						onSuspend: (_db, _run, earliest, decideAt) =>
							Effect.succeed({ status: "running", nextWakeAt: earliest ?? decideAt + 60_000 }),
						statusForSuccess: (v) => v.status,
						leaseRenewMs: null,
					}),
				)
				assert.isTrue(Exit.isFailure(exit1))
				assert.strictEqual(attempts, 1)
				// Journal must stay empty after transient defect.
				const acts1 = yield* database.execute((db) =>
					db.run(
						PG.from(AlertFlowActivities)
							.select()
							.where(($) => [$.runId.eq(runId)]),
					),
				)
				assert.deepStrictEqual(acts1, [])

				const run2 = yield* claimNext(2_000)
				const r2 = yield* runClaimedWorkflow({
					database,
					now: Effect.succeed(2_000),
					run: run2,
					decideAt: 2_000,
					workflow: TestWorkflow,
					payload: { runId },
					execute,
					onSuspend: (_db, _run, earliest, decideAt) =>
						Effect.succeed({ status: "running", nextWakeAt: earliest ?? decideAt + 60_000 }),
					statusForSuccess: (v) => v.status,
					leaseRenewMs: null,
				})
				assert.strictEqual(r2.outcome, "completed")
				if (r2.outcome === "completed") {
					assert.strictEqual(r2.value.value, "recovered")
				}
				assert.strictEqual(attempts, 2)
			}).pipe(Effect.provide(testDb.layer))
		},
	)

	it.effect("keeps an interrupted run retryable when its cleanup finalizer fails with a defect", () => {
		const testDb = createTestDb(trackedDbs)
		let cleanupAttempts = 0

		const execute = () =>
			Effect.gen(function* () {
				yield* Workflow.addFinalizer((exit) =>
					Effect.gen(function* () {
						if (!Exit.isFailure(exit) || !Cause.hasInterruptsOnly(exit.cause)) return
						cleanupAttempts += 1
						if (cleanupAttempts === 1) {
							return yield* Effect.die(new Error("transient cleanup db failure"))
						}
					}),
				)
				yield* DurableClock.sleep({ name: "wait:hold", duration: Duration.minutes(5) })
				return { status: "completed" as const, value: "never" }
			})

		return Effect.gen(function* () {
			const database = yield* Database
			const run1 = yield* seedRun(1)
			const r1 = yield* runClaimedWorkflow({
				database,
				now: Effect.succeed(1_000),
				run: run1,
				decideAt: 1_000,
				workflow: TestWorkflow,
				payload: { runId },
				execute,
				onSuspend: (_db, _run, earliest, decideAt) =>
					Effect.succeed({ status: "running", nextWakeAt: earliest ?? decideAt + 60_000 }),
				statusForSuccess: (v) => v.status,
				leaseRenewMs: null,
			})
			assert.strictEqual(r1.outcome, "suspended")

			// Externally interrupt the run; first cleanup attempt fails with a defect.
			yield* database.execute((db) =>
				interruptFlowRun(db, {
					orgId,
					runId,
					reason: "flow disabled",
					resolveIncident: true,
					nowMs: 2_000,
				}),
			)
			const run2 = yield* claimNext(2_000)
			const exit2 = yield* Effect.exit(
				runClaimedWorkflow({
					database,
					now: Effect.succeed(2_000),
					run: run2,
					decideAt: 2_000,
					workflow: TestWorkflow,
					payload: { runId },
					execute,
					onSuspend: (_db, _run, earliest, decideAt) =>
						Effect.succeed({ status: "running", nextWakeAt: earliest ?? decideAt + 60_000 }),
					statusForSuccess: (v) => v.status,
					leaseRenewMs: null,
				}),
			)
			assert.isTrue(Exit.isFailure(exit2))
			assert.strictEqual(cleanupAttempts, 1)
			// Run must remain active (NOT terminally cancelled) so the scheduler retries cleanup.
			const mid = yield* loadRun()
			assert.strictEqual(mid.status, "running")

			// Retry succeeds: cleanup completes and the run transitions to cancelled.
			const run3 = yield* claimNext(3_000)
			const r3 = yield* runClaimedWorkflow({
				database,
				now: Effect.succeed(3_000),
				run: run3,
				decideAt: 3_000,
				workflow: TestWorkflow,
				payload: { runId },
				execute,
				onSuspend: (_db, _run, earliest, decideAt) =>
					Effect.succeed({ status: "running", nextWakeAt: earliest ?? decideAt + 60_000 }),
				statusForSuccess: (v) => v.status,
				leaseRenewMs: null,
			})
			assert.strictEqual(r3.outcome, "cancelled")
			assert.strictEqual(cleanupAttempts, 2)
			const done = yield* loadRun()
			assert.strictEqual(done.status, "cancelled")
		}).pipe(Effect.provide(testDb.layer))
	})

	it.effect(
		"ignores unconfirmed commitSuccessInTx when the caller transaction rolls back before returning a fallback value",
		() => {
			const testDb = createTestDb(trackedDbs)

			const execute = () =>
				Effect.gen(function* () {
					const database = yield* Database
					const val = yield* Activity.make({
						name: "caller:tx:rollback",
						success: Schema.String,
						execute: Effect.gen(function* () {
							const committer = yield* WorkflowActivityCommitter
							// Simulate a caller tx that writes the journal row, then rolls back before commit.
							yield* database
								.execute((db) =>
									db.transaction(
										Effect.gen(function* () {
											yield* committer.commitSuccessInTx(db, "rolled_back_value", 1_000)
											return yield* new DatabaseError({
												message: "forced rollback",
												cause: "forced",
											})
										}),
									),
								)
								.pipe(Effect.ignore)
							// Notice `committer.confirmCommitted()` was NOT called; return the fallback value.
							return "fallback_value"
						}),
					})
					return { status: "completed" as const, value: val }
				})

			return Effect.gen(function* () {
				const database = yield* Database
				const run1 = yield* seedRun(1)
				const res = yield* runClaimedWorkflow({
					database,
					now: Effect.succeed(1_000),
					run: run1,
					decideAt: 1_000,
					workflow: TestWorkflow,
					payload: { runId },
					execute,
					onSuspend: (_db, _run, earliest, decideAt) =>
						Effect.succeed({ status: "running", nextWakeAt: earliest ?? decideAt + 60_000 }),
					statusForSuccess: (v) => v.status,
					leaseRenewMs: null,
				})
				assert.strictEqual(res.outcome, "completed")
				if (res.outcome === "completed") {
					assert.strictEqual(res.value.value, "fallback_value")
				}
				const journaled = yield* database.execute((db) =>
					db.run(
						PG.from(AlertFlowActivities)
							.select("name", "exitJson")
							.where(($) => [$.runId.eq(runId)]),
					),
				)
				assert.strictEqual(journaled.length, 1)
				assert.strictEqual(journaled[0]?.name, "caller:tx:rollback")
				assert.deepStrictEqual(journaled[0]?.exitJson, { _tag: "Success", value: "fallback_value" })
			}).pipe(Effect.provide(testDb.layer))
		},
	)
})
