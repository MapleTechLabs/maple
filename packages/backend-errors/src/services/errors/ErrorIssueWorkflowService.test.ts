import { randomUUID } from "node:crypto"
import { assert, describe, expect, it } from "@effect/vitest"
import { Clock, Effect, Layer, Schema, Array as Arr } from "effect"
import { TestClock } from "effect/testing"
import { ErrorIssueId, ErrorIssuePullRequestId, OrgId, UserId } from "@maple/primitives"
import { ErrorIssues, ErrorIssueEvents, ErrorIssuePullRequests } from "@maple/db/tables"

import * as PG from "@maple-dev/effect-orm/postgres"
import { Database } from "@maple/backend-platform/DatabaseLive"
import { useFreshTestDb } from "@maple/backend-testing/test-pglite"
import { AuditLogService } from "@maple/backend-core/audit/AuditLogService"
import { ErrorActorsService } from "./ErrorActorsService"
import { ErrorIssueWorkflowService } from "./ErrorIssueWorkflowService"

// Compile-time guard: broadening this service to warehouse, cache, Env,
// notifications, or WorkerEnvironment makes this assignment fail.
const databaseAndActorsOnly: Layer.Layer<
	ErrorIssueWorkflowService,
	never,
	Database | ErrorActorsService | AuditLogService
> = Layer.effect(ErrorIssueWorkflowService, ErrorIssueWorkflowService.make)

const asOrgId = Schema.decodeUnknownSync(OrgId)
const asPullRequestId = Schema.decodeUnknownSync(ErrorIssuePullRequestId)
const asUserId = Schema.decodeUnknownSync(UserId)
const asIssueId = Schema.decodeUnknownSync(ErrorIssueId)

const ORG = asOrgId("org_error_issue_workflow_test")
const USER = asUserId("user_error_issue_workflow_test")
const OTHER_USER = asUserId("other_error_issue_workflow_test")
const freshDb = useFreshTestDb()

const makeLayer = () => {
	const database = freshDb().layer
	const actors = ErrorActorsService.layer.pipe(Layer.provide(database))
	const audit = AuditLogService.layerMemory
	const workflow = databaseAndActorsOnly.pipe(Layer.provide(Layer.mergeAll(database, actors, audit)))
	return Layer.mergeAll(workflow, actors).pipe(Layer.provideMerge(database))
}

const seedIssue = (issueId: ErrorIssueId, overrides: Partial<PG.InsertRowOf<typeof ErrorIssues>> = {}) =>
	Effect.gen(function* () {
		const database = yield* Database
		const now = yield* Clock.currentTimeMillis
		yield* database.execute((db) =>
			db.run(
				PG.insertInto(ErrorIssues).values({
					id: issueId,
					orgId: ORG,
					fingerprintHash: `fp-${issueId}`,
					serviceName: "checkout-api",
					exceptionType: "TimeoutError",
					exceptionMessage: "upstream timed out",
					topFrame: "handler.ts:42",
					firstSeenAt: now,
					lastSeenAt: now,
					createdAt: now,
					updatedAt: now,
					...overrides,
				}),
			),
		)
	})

describe("ErrorIssueWorkflowService", () => {
	it.effect.each([
		{ name: "the default length", claimedMinutes: undefined, minutes: 30 },
		{ name: "the length its claim asked for", claimedMinutes: 120, minutes: 120 },
	])("renews a lease for $name every time", ({ claimedMinutes, minutes }) =>
		Effect.gen(function* () {
			const workflow = yield* ErrorIssueWorkflowService
			const actors = yield* ErrorActorsService
			const holder = yield* actors.ensureUserActor(ORG, USER)
			const issueId = asIssueId(randomUUID())
			const now = yield* Clock.currentTimeMillis
			yield* seedIssue(issueId, {
				workflowState: "in_progress",
				leaseHolderActorId: holder.id,
				claimedAt: now,
				leaseExpiresAt: now + minutes * 60_000,
			})
			if (claimedMinutes !== undefined)
				yield* workflow.recordEvent(ORG, issueId, holder.id, "claim", {
					payload: { leaseDurationMs: claimedMinutes * 60_000 },
					timestamp: now,
				})
			const remaining = yield* Effect.forEach(Arr.range(1, 4), (round) =>
				Effect.gen(function* () {
					yield* TestClock.adjust("10 minutes")
					yield* round % 2 === 0
						? workflow.commentOnIssue(ORG, holder.id, issueId, "still on it")
						: workflow.heartbeatIssue(ORG, holder.id, issueId)
					const row = yield* workflow.requireIssue(ORG, issueId)
					return ((row.leaseExpiresAt ?? 0) - (yield* Clock.currentTimeMillis)) / 60_000
				}),
			)
			assert.deepStrictEqual(remaining, [minutes, minutes, minutes, minutes])
		}).pipe(Effect.provide(makeLayer())),
	)

	it.effect("enforces lease ownership, heartbeats, and release transitions on Postgres", () =>
		Effect.gen(function* () {
			yield* Effect.gen(function* () {
				const workflow = yield* ErrorIssueWorkflowService
				const actors = yield* ErrorActorsService
				const database = yield* Database
				const holder = yield* actors.ensureUserActor(ORG, USER)
				const contender = yield* actors.ensureUserActor(ORG, OTHER_USER)
				const issueId = asIssueId(randomUUID())
				const now = yield* Clock.currentTimeMillis
				yield* seedIssue(issueId, {
					workflowState: "in_progress",
					leaseHolderActorId: holder.id,
					claimedAt: now,
					leaseExpiresAt: now + 60_000,
				})

				const contention = yield* Effect.flip(workflow.heartbeatIssue(ORG, contender.id, issueId))
				if (contention._tag !== "@maple/http/errors/ErrorIssueLeaseConflictError") {
					return assert.fail(`Expected lease conflict, received ${contention._tag}`)
				}
				assert.strictEqual(contention.currentHolderActorId, holder.id)

				const heartbeat = yield* workflow.heartbeatIssue(ORG, holder.id, issueId)
				assert.strictEqual(heartbeat.leaseHolder?.id, holder.id)
				assert.isNotNull(heartbeat.leaseExpiresAt)

				const released = yield* workflow.releaseIssue(ORG, holder.id, issueId, {
					note: "handoff",
				})
				assert.strictEqual(released.workflowState, "todo")
				assert.isNull(released.leaseHolder)
				assert.isNull(released.leaseExpiresAt)

				const events = yield* database.execute((db) =>
					db.run(
						PG.from(ErrorIssueEvents)
							.select("type", "toState")
							.where(($) => [$.orgId.eq(ORG), $.issueId.eq(issueId)]),
					),
				)
				expect(events).toEqual(
					expect.arrayContaining([
						expect.objectContaining({ type: "release" }),
						expect.objectContaining({ type: "state_change", toState: "todo" }),
					]),
				)
			}).pipe(Effect.provide(makeLayer()))

			// a release to a state the issue cannot move to leaves the holder holding it
			yield* Effect.gen(function* () {
				const workflow = yield* ErrorIssueWorkflowService
				const actors = yield* ErrorActorsService
				const database = yield* Database
				const holder = yield* actors.ensureUserActor(ORG, USER)
				const issueId = asIssueId(randomUUID())
				const now = yield* Clock.currentTimeMillis
				yield* seedIssue(issueId, {
					workflowState: "in_review",
					leaseHolderActorId: holder.id,
					claimedAt: now,
					leaseExpiresAt: now + 60_000,
				})
				const refused = yield* Effect.flip(
					workflow.releaseIssue(ORG, holder.id, issueId, { transitionTo: "todo" }),
				)
				assert.strictEqual(refused._tag, "@maple/http/errors/ErrorIssueTransitionError")
				const rows = yield* database.execute((db) =>
					db.run(
						PG.from(ErrorIssues)
							.select("leaseHolderActorId")
							.where(($) => [$.orgId.eq(ORG), $.id.eq(issueId)]),
					),
				)
				assert.strictEqual(rows[0]?.leaseHolderActorId, holder.id)
			}).pipe(Effect.provide(makeLayer()))

			// hydrates activity rollups: comments, agent notes, and non-abandoned PR links
			yield* Effect.gen(function* () {
				const workflow = yield* ErrorIssueWorkflowService
				const actors = yield* ErrorActorsService
				const database = yield* Database
				const actor = yield* actors.ensureUserActor(ORG, USER)
				const busyId = asIssueId(randomUUID())
				const quietId = asIssueId(randomUUID())
				const now = yield* Clock.currentTimeMillis
				yield* seedIssue(busyId)
				yield* seedIssue(quietId)

				yield* workflow.commentOnIssue(ORG, actor.id, busyId, "looking into this")
				yield* workflow.commentOnIssue(ORG, actor.id, busyId, "root cause found", {
					kind: "agent_note",
				})
				const seedPullRequest = (number: number, state: "open" | "merged" | "closed") =>
					database.execute((db) =>
						db.run(
							PG.insertInto(ErrorIssuePullRequests).values({
								id: asPullRequestId(randomUUID()),
								orgId: ORG,
								issueId: busyId,
								provider: "github",
								repoFullName: "maple/maple",
								number,
								url: `https://github.com/maple/maple/pull/${number}`,
								state,
								linkSource: "user",
								createdAt: now,
								updatedAt: now,
							}),
						),
					)
				yield* seedPullRequest(1, "open")
				yield* seedPullRequest(2, "merged")
				yield* seedPullRequest(3, "closed")

				const busyRow = yield* workflow.requireIssue(ORG, busyId)
				const quietRow = yield* workflow.requireIssue(ORG, quietId)
				const [busy, quiet] = yield* workflow.hydrateIssueRows(ORG, [busyRow, quietRow])

				assert.strictEqual(busy?.commentCount, 2)
				assert.strictEqual(busy?.openPullRequestCount, 1)
				assert.strictEqual(busy?.mergedPullRequestCount, 1)
				assert.strictEqual(quiet?.commentCount, 0)
				assert.strictEqual(quiet?.openPullRequestCount, 0)
				assert.strictEqual(quiet?.mergedPullRequestCount, 0)
			}).pipe(Effect.provide(makeLayer()))
		}),
	)

	it.effect("gives the conflict to the second of two writers that read the same state", () =>
		Effect.gen(function* () {
			yield* Effect.gen(function* () {
				const workflow = yield* ErrorIssueWorkflowService
				const database = yield* Database
				const issueId = asIssueId(randomUUID())
				yield* seedIssue(issueId, { workflowState: "triage" })
				// Both callers read `triage` before either wrote.
				const seenByBoth = yield* workflow.requireIssue(ORG, issueId)

				yield* workflow.applyTransition(ORG, null, seenByBoth, "cancelled")
				const loser = yield* Effect.flip(workflow.applyTransition(ORG, null, seenByBoth, "done"))
				assert.strictEqual(loser._tag, "@maple/http/errors/ErrorIssueTransitionError")

				const [after] = yield* database.execute((db) =>
					db.run(
						PG.from(ErrorIssues)
							.select()
							.where(($) => [$.id.eq(issueId)]),
					),
				)
				assert.strictEqual(after?.workflowState, "cancelled")
				assert.isNull(after?.resolvedAt)
				// The loser's timeline event rolled back with its UPDATE.
				const events = yield* database.execute((db) =>
					db.run(
						PG.from(ErrorIssueEvents)
							.select()
							.where(($) => [$.issueId.eq(issueId)]),
					),
				)
				assert.deepStrictEqual(
					Arr.map(events, (event) => event.toState),
					["cancelled"],
				)
			}).pipe(Effect.provide(makeLayer()))

			// a lease-expiry drop to todo loses to a claim taken after the lease was cleared
			yield* Effect.gen(function* () {
				const workflow = yield* ErrorIssueWorkflowService
				const actors = yield* ErrorActorsService
				const database = yield* Database
				const now = yield* Clock.currentTimeMillis
				const holder = yield* actors.ensureUserActor(ORG, USER)
				const issueId = asIssueId(randomUUID())
				// The tick cleared the expired lease and read the issue still in progress.
				yield* seedIssue(issueId, { workflowState: "in_progress" })
				const readByTick = yield* workflow.requireIssue(ORG, issueId)
				// A new holder claims it before the tick writes `todo`.
				yield* database.execute((db) =>
					db.run(
						PG.update(ErrorIssues)
							.set({
								leaseHolderActorId: holder.id,
								claimedAt: now,
								leaseExpiresAt: now + 60_000,
							})
							.where(($) => [$.id.eq(issueId)]),
					),
				)

				const lost = yield* Effect.flip(
					workflow.applyTransition(ORG, null, readByTick, "todo", { unleased: true }),
				)
				assert.strictEqual(lost._tag, "@maple/http/errors/ErrorIssueTransitionError")
				const after = yield* workflow.requireIssue(ORG, issueId)
				assert.strictEqual(after.workflowState, "in_progress")
				assert.strictEqual(after.leaseHolderActorId, holder.id)
			}).pipe(Effect.provide(makeLayer()))
		}),
	)
})
