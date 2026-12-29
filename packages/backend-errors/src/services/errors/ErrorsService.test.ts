import { randomUUID } from "node:crypto"
import { afterEach, assert, describe, expect, it } from "@effect/vitest"
import { Context, Random, Clock, Effect, Schema, Array as Arr, String as Str } from "effect"
import { TestClock } from "effect/testing"
import {
	IssueEscalationPolicyRule,
	IssueEscalationPolicyUpsertRequest,
	IssueSeverityListCursor,
} from "@maple/domain/http"

import * as PG from "@maple-dev/effect-orm/postgres"
import { AlertDestinations, ErrorIssueEvents, ErrorIssues, IssueEscalations } from "@maple/db/tables"
import { Database } from "@maple/backend-platform/DatabaseLive"
import { cleanupTestDbs, createTestDb, executeSql } from "@maple/backend-testing/test-pglite"
import { configResolvingWarehouse, makeOrgConfigProbe } from "@maple/backend-core/warehouse/org-config-probe"
import { ErrorActorsService } from "./ErrorActorsService"
import { ErrorIssueReadModelsService } from "./ErrorIssueReadModelsService"
import { ErrorIssueWorkflowService } from "./ErrorIssueWorkflowService"
import { ErrorPolicyService } from "./ErrorPolicyService"
import { ErrorsService } from "./ErrorsService"

import { compiledQueryOf } from "@maple/query-engine/execution"
import {
	fakeCompiledQuery,
	makeWarehouseServiceStub,
} from "@maple/backend-core/warehouse/warehouse-test-support"
import {
	createdDbs,
	makeErrorsLayer,
	makeTickLayerOver,
	asOrgId,
	asActorId,
	asIssueId,
	asDestinationId,
	ORG,
	USER,
	seedIssue,
	seedIngestKeys,
	TICK_MS,
	loadEventsForIssue,
} from "./errors-service-test-support"

const liveRandom = Context.get(Context.empty(), Random.Random)

afterEach(() => cleanupTestDbs(createdDbs))

describe("ErrorIssueReadModelsService.countOpenIssuesByService", () => {
	it.effect("groups actionable error issues by service, excluding done/alert/archived", () =>
		Effect.gen(function* () {
			const readModels = yield* ErrorIssueReadModelsService
			const now = yield* Clock.currentTimeMillis
			yield* seedIssue(asIssueId(randomUUID()), {
				serviceName: "checkout-api",
			})
			yield* seedIssue(asIssueId(randomUUID()), {
				serviceName: "checkout-api",
				workflowState: "in_progress",
			})
			yield* seedIssue(asIssueId(randomUUID()), {
				serviceName: "ingest",
				workflowState: "todo",
			})
			// Non-actionable, alert-kind, archived, and empty-service rows are all excluded.
			yield* seedIssue(asIssueId(randomUUID()), {
				serviceName: "checkout-api",
				workflowState: "done",
			})
			yield* seedIssue(asIssueId(randomUUID()), {
				serviceName: "alerting",
				kind: "alert",
			})
			yield* seedIssue(asIssueId(randomUUID()), {
				serviceName: "ingest",
				archivedAt: now,
			})
			yield* seedIssue(asIssueId(randomUUID()), { serviceName: "" })

			const counts = yield* readModels.countOpenIssuesByService(ORG)
			const byService = new Map(Arr.map(counts, (row) => [row.serviceName, row.openCount]))
			assert.strictEqual(byService.get("checkout-api"), 2)
			assert.strictEqual(byService.get("ingest"), 1)
			assert.isFalse(byService.has("alerting"))
			assert.isFalse(byService.has(""))
		}).pipe(Effect.provide(makeErrorsLayer())),
	)
})

describe("Error issue severity, policies, and read models", () => {
	it.effect("clearing severity nulls both fields and skips escalation", () =>
		Effect.gen(function* () {
			yield* Effect.gen(function* () {
				const actorService = yield* ErrorActorsService
				const workflow = yield* ErrorIssueWorkflowService
				const database = yield* Database
				const issueId = asIssueId(randomUUID())
				yield* seedIssue(issueId)
				const actor = yield* actorService.ensureUserActor(ORG, USER)

				yield* workflow.setSeverity(ORG, actor.id, issueId, "medium")
				const cleared = yield* workflow.setSeverity(ORG, actor.id, issueId, null)
				assert.isNull(cleared.severity)
				assert.isNull(cleared.severitySource)

				const escalations = yield* database.execute((db) =>
					db.run(
						PG.from(IssueEscalations)
							.select()
							.where(($) => [$.issueId.eq(issueId)]),
					),
				)
				// Only the initial "medium" set escalates; clearing routes nothing.
				assert.lengthOf(escalations, 1)
			}).pipe(Effect.provide(makeErrorsLayer()))

			// upsertEscalationPolicy rejects destination IDs the org does not own
			yield* Effect.gen(function* () {
				const policies = yield* ErrorPolicyService
				const database = yield* Database
				const now = yield* Clock.currentTimeMillis
				const ownedId = asDestinationId(randomUUID())
				const foreignId = asDestinationId(randomUUID())
				yield* database.execute((db) =>
					db.run(
						PG.insertInto(AlertDestinations).values({
							id: ownedId,
							orgId: ORG,
							name: "Primary webhook",
							type: "webhook",
							enabled: true,
							configJson: {},
							secretCiphertext: "x",
							secretIv: "x",
							secretTag: "x",
							createdAt: now,
							updatedAt: now,
							createdBy: USER,
							updatedBy: USER,
						}),
					),
				)

				const rejected = yield* policies
					.upsertEscalationPolicy(
						ORG,
						USER,
						new IssueEscalationPolicyUpsertRequest({
							enabled: true,
							rules: [
								new IssueEscalationPolicyRule({
									severity: "critical",
									destinationIds: [ownedId, foreignId],
								}),
							],
						}),
					)
					.pipe(Effect.flip)
				assert.strictEqual(rejected._tag, "@maple/http/errors/ErrorValidationError")
				if (rejected._tag === "@maple/http/errors/ErrorValidationError") {
					assert.include(rejected.details, foreignId)
					assert.notInclude(rejected.details, ownedId)
				}

				const accepted = yield* policies.upsertEscalationPolicy(
					ORG,
					USER,
					new IssueEscalationPolicyUpsertRequest({
						enabled: true,
						rules: [
							new IssueEscalationPolicyRule({
								severity: "critical",
								destinationIds: [ownedId],
							}),
						],
					}),
				)
				assert.strictEqual(accepted.rules[0]?.destinationIds[0], ownedId)
			}).pipe(Effect.provide(makeErrorsLayer()))
		}),
	)

	it.effect("listIssues returns bounded actionable issues in severity order", () =>
		Effect.gen(function* () {
			const readModels = yield* ErrorIssueReadModelsService
			const now = yield* Clock.currentTimeMillis
			const critical = asIssueId("00000000-0000-4000-8000-000000000001")
			const high = asIssueId("00000000-0000-4000-8000-000000000002")
			const medium = asIssueId("00000000-0000-4000-8000-000000000003")
			const done = asIssueId("00000000-0000-4000-8000-000000000004")
			const otherService = asIssueId("00000000-0000-4000-8000-000000000005")
			const otherOrg = asIssueId("00000000-0000-4000-8000-000000000006")

			yield* seedIssue(critical, {
				severity: "critical",
				workflowState: "triage",
				lastSeenAt: now - 60_000,
			})
			yield* seedIssue(high, {
				severity: "high",
				workflowState: "in_progress",
			})
			yield* seedIssue(medium, { severity: "medium", workflowState: "todo" })
			yield* seedIssue(done, { severity: "critical", workflowState: "done" })
			yield* seedIssue(otherService, {
				severity: "critical",
				serviceName: "catalog-api",
			})
			yield* seedIssue(otherOrg, {
				orgId: asOrgId("org_errors_service_foreign"),
				severity: "critical",
			})

			const first = yield* readModels.listIssues(ORG, {
				service: "checkout-api",
				actionable: true,
				sort: "severity",
				limit: 2,
			})
			assert.deepStrictEqual(
				Arr.map(first.issues, (issue) => issue.id),
				[critical, high],
			)
			assert.match(first.nextCursor ?? "", /^sev_/)

			const cursor = Schema.decodeUnknownSync(IssueSeverityListCursor)(
				typeof first.nextCursor === "string" ? Str.slice(4)(first.nextCursor) : undefined,
			)
			const second = yield* readModels.listIssues(ORG, {
				service: "checkout-api",
				actionable: true,
				sort: "severity",
				limit: 2,
				cursor,
			})
			assert.deepStrictEqual(
				Arr.map(second.issues, (issue) => issue.id),
				[medium],
			)
			assert.isUndefined(second.nextCursor)
		}).pipe(Effect.provide(makeErrorsLayer())),
	)
})

describe("ErrorsService.claimIssue audit events", () => {
	it.effect("keeps the length asked for when the claim also starts the issue", () =>
		Effect.gen(function* () {
			const errors = yield* ErrorsService
			const actorService = yield* ErrorActorsService
			const workflow = yield* ErrorIssueWorkflowService
			yield* TestClock.setTime(TICK_MS)
			const actor = yield* actorService.ensureUserActor(ORG, USER)
			const issueId = asIssueId(randomUUID())
			yield* seedIssue(issueId, { workflowState: "triage" })
			const remainingMinutes = Effect.gen(function* () {
				const { leaseExpiresAt } = yield* workflow.requireIssue(ORG, issueId)
				return ((leaseExpiresAt ?? 0) - (yield* Clock.currentTimeMillis)) / 60_000
			})
			yield* errors.claimIssue(ORG, actor.id, issueId, 120 * 60_000)
			const claimed = yield* remainingMinutes
			yield* TestClock.adjust("10 minutes")
			yield* workflow.heartbeatIssue(ORG, actor.id, issueId)
			assert.deepStrictEqual([claimed, yield* remainingMinutes], [120, 120])

			// Proposing a fix renews the claim, it does not replace it with a default one.
			yield* TestClock.adjust("10 minutes")
			yield* errors.proposeFix(ORG, actor.id, issueId, { patchSummary: "guard the null" })
			assert.strictEqual(yield* remainingMinutes, 120)

			// A second proposal finds the issue in review: no move follows it to renew the claim.
			yield* TestClock.adjust("110 minutes")
			yield* errors.proposeFix(ORG, actor.id, issueId, { patchSummary: "guard the caller too" })
			assert.strictEqual(yield* remainingMinutes, 120)

			// A claim made before its length was recorded keeps the deadline it has.
			const database = yield* Database
			yield* database.execute((db) =>
				db.run(
					PG.update(ErrorIssueEvents)
						.set({ payloadJson: {} })
						.where(($) => [$.issueId.eq(issueId)]),
				),
			)
			yield* workflow.heartbeatIssue(ORG, actor.id, issueId)
			assert.strictEqual(yield* remainingMinutes, 120)
		}).pipe(Effect.provide(makeErrorsLayer())),
	)

	it.effect("a renewal does not extend a claim that replaced the one it read", () => {
		const layer = makeErrorsLayer()
		const testDb = createdDbs[createdDbs.length - 1]
		assert.isDefined(testDb)
		return Effect.gen(function* () {
			const errors = yield* ErrorsService
			const actorService = yield* ErrorActorsService
			const workflow = yield* ErrorIssueWorkflowService
			yield* TestClock.setTime(TICK_MS)
			const actor = yield* actorService.ensureUserActor(ORG, USER)
			const issueId = asIssueId(randomUUID())
			yield* seedIssue(issueId, { workflowState: "in_review" })
			yield* errors.claimIssue(ORG, actor.id, issueId, 120 * 60_000)
			yield* TestClock.adjust("110 minutes")
			// The same actor claims again, for an hour, right after the renewal's first write.
			yield* Effect.promise(() =>
				executeSql(
					testDb,
					`CREATE FUNCTION replace_claim() RETURNS trigger AS $$
					 BEGIN
					   UPDATE error_issues SET claimed_at = NEW.updated_at + interval '1 second',
					     lease_expires_at = NEW.updated_at + interval '60 minutes' WHERE id = NEW.id;
					   RETURN NULL;
					 END $$ LANGUAGE plpgsql`,
					[],
				),
			)
			yield* Effect.promise(() =>
				executeSql(
					testDb,
					`CREATE TRIGGER replace_claim AFTER UPDATE OF lease_expires_at ON error_issues
					 FOR EACH ROW WHEN (pg_trigger_depth() = 0 AND NEW.updated_at <> OLD.updated_at)
					 EXECUTE FUNCTION replace_claim()`,
					[],
				),
			)
			yield* errors.proposeFix(ORG, actor.id, issueId, { patchSummary: "guard the null" })
			const { leaseExpiresAt } = yield* workflow.requireIssue(ORG, issueId)
			assert.strictEqual(leaseExpiresAt, TICK_MS + 170 * 60_000)
		}).pipe(Effect.provide(layer))
	})

	for (const scenario of [
		{ name: "picks up an unowned issue", holder: null, renewed: false },
		{ name: "renews its own lease", holder: "self", renewed: true },
		{ name: "takes over another actor's expired lease", holder: "other", renewed: false },
	] as const) {
		it.effect(`records one claim when it ${scenario.name}`, () =>
			Effect.gen(function* () {
				const errors = yield* ErrorsService
				const actorService = yield* ErrorActorsService
				yield* TestClock.setTime(TICK_MS)
				const actor = yield* actorService.ensureUserActor(ORG, USER)
				const issueId = asIssueId(randomUUID())
				const leaseDurationMs = 60_000
				yield* seedIssue(issueId, {
					workflowState: "in_progress",
					leaseHolderActorId:
						scenario.holder === "self"
							? actor.id
							: scenario.holder === "other"
								? asActorId(randomUUID())
								: null,
					leaseExpiresAt:
						scenario.holder === null
							? null
							: TICK_MS + (scenario.holder === "self" ? 30_000 : -1),
				})

				yield* errors.claimIssue(ORG, actor.id, issueId, leaseDurationMs)

				const events = yield* loadEventsForIssue(issueId)
				expect(
					Arr.map(
						Arr.filter(events, (event) => event.type === "claim"),
						(event) => event.payloadJson,
					),
				).toEqual([
					{
						leaseExpiresAt: TICK_MS + leaseDurationMs,
						leaseDurationMs,
						renewed: scenario.renewed,
					},
				])
			}).pipe(Effect.provide(makeErrorsLayer())),
		)
	}

	it.effect(
		"rejects invalid transitions to in_progress and wontfix claims before writing a lease or claim event",
		() =>
			Effect.gen(function* () {
				const errors = yield* ErrorsService
				const actorService = yield* ErrorActorsService
				const database = yield* Database
				yield* TestClock.setTime(TICK_MS)
				const actor = yield* actorService.ensureUserActor(ORG, USER)

				for (const state of ["cancelled", "wontfix"] as const) {
					const issueId = asIssueId(randomUUID())
					yield* seedIssue(issueId, { workflowState: state })

					const transitionFailure = yield* Effect.flip(
						errors.transitionIssue(ORG, actor.id, issueId, "in_progress"),
					)
					assert.strictEqual(transitionFailure._tag, "@maple/http/errors/ErrorIssueTransitionError")

					const [afterTransition] = yield* database.execute((db) =>
						db.run(
							PG.from(ErrorIssues)
								.select("workflowState", "leaseHolderActorId", "leaseExpiresAt")
								.where(($) => [$.orgId.eq(ORG), $.id.eq(issueId)]),
						),
					)
					assert.strictEqual(afterTransition?.workflowState, state)
					assert.isNull(afterTransition?.leaseHolderActorId)
					assert.isNull(afterTransition?.leaseExpiresAt)

					const events = yield* loadEventsForIssue(issueId)
					assert.lengthOf(
						Arr.filter(events, (event) => event.type === "claim"),
						0,
					)
				}

				const wontfixId = asIssueId(randomUUID())
				yield* seedIssue(wontfixId, { workflowState: "wontfix" })
				const claimFailure = yield* Effect.flip(errors.claimIssue(ORG, actor.id, wontfixId))
				assert.strictEqual(claimFailure._tag, "@maple/http/errors/ErrorIssueTransitionError")
				const [afterClaim] = yield* database.execute((db) =>
					db.run(
						PG.from(ErrorIssues)
							.select("leaseHolderActorId", "leaseExpiresAt")
							.where(($) => [$.orgId.eq(ORG), $.id.eq(wontfixId)]),
					),
				)
				assert.isNull(afterClaim?.leaseHolderActorId)
				assert.isNull(afterClaim?.leaseExpiresAt)
				assert.lengthOf(
					Arr.filter(yield* loadEventsForIssue(wontfixId), (event) => event.type === "claim"),
					0,
				)
			}).pipe(Effect.provide(makeErrorsLayer())),
	)

	it.effect(
		"changes the snooze of an issue already in wontfix, and leaves one it was not given alone",
		() =>
			Effect.gen(function* () {
				const errors = yield* ErrorsService
				const actorService = yield* ErrorActorsService
				yield* TestClock.setTime(TICK_MS)
				const actor = yield* actorService.ensureUserActor(ORG, USER)
				const issueId = asIssueId(randomUUID())
				yield* seedIssue(issueId, { workflowState: "wontfix" })

				const until = "2027-01-01T00:00:00.000Z"
				const snoozed = yield* errors.transitionIssue(ORG, actor.id, issueId, "wontfix", {
					snoozeUntil: until,
				})
				assert.strictEqual(snoozed.snoozeUntil, until)
				const untouched = yield* errors.transitionIssue(ORG, actor.id, issueId, "wontfix")
				assert.strictEqual(untouched.snoozeUntil, until)

				// A caller that last saw another state must not clear a snooze it never read.
				const stale = yield* Effect.flip(
					errors.transitionIssue(ORG, actor.id, issueId, "wontfix", {
						expectedState: "triage",
						snoozeUntil: null,
					}),
				)
				assert.strictEqual(stale._tag, "@maple/http/errors/ErrorIssueTransitionError")
				const repeated = yield* errors.transitionIssue(ORG, actor.id, issueId, "wontfix", {
					expectedState: "triage",
					snoozeUntil: until,
				})
				assert.strictEqual(repeated.snoozeUntil, until)
				const cleared = yield* errors.transitionIssue(ORG, actor.id, issueId, "wontfix", {
					snoozeUntil: null,
				})
				assert.isNull(cleared.snoozeUntil)

				const events = yield* loadEventsForIssue(issueId)
				assert.sameDeepMembers(
					Arr.map(events, ({ type, payloadJson }) => ({ type, payloadJson })),
					[
						{ type: "snooze", payloadJson: { snoozeUntil: Date.parse(until) } },
						{ type: "unsnooze", payloadJson: {} },
					],
				)
			}).pipe(Effect.provide(makeErrorsLayer())),
	)

	it.effect("leaves an issue that was reopened before its new snooze was saved", () =>
		Effect.gen(function* () {
			const errors = yield* ErrorsService
			const workflow = yield* ErrorIssueWorkflowService
			const actorService = yield* ErrorActorsService
			const actor = yield* actorService.ensureUserActor(ORG, USER)
			const issueId = asIssueId(randomUUID())
			yield* seedIssue(issueId, { workflowState: "wontfix" })
			const seen = yield* workflow.requireIssue(ORG, issueId)
			yield* errors.transitionIssue(ORG, actor.id, issueId, "triage")

			const lost = yield* Effect.flip(
				workflow.applyTransition(ORG, actor.id, seen, "wontfix", { snoozeUntilMs: TICK_MS }),
			)
			assert.strictEqual(lost._tag, "@maple/http/errors/ErrorIssueTransitionError")
			assert.include(lost.message, "nothing changed")
			const after = yield* workflow.requireIssue(ORG, issueId)
			assert.strictEqual(after.workflowState, "triage")
			assert.isNull(after.snoozeUntil)
			assert.isFalse(Arr.some(yield* loadEventsForIssue(issueId), (event) => event.type === "snooze"))
		}).pipe(Effect.provide(makeErrorsLayer())),
	)
})

it.effect("ErrorsService.proposeFix claims the issue", () =>
	Effect.gen(function* () {
		// works from every state an issue can be worked from
		yield* Effect.gen(function* () {
			const errors = yield* ErrorsService
			const actorService = yield* ErrorActorsService
			const actor = yield* actorService.ensureUserActor(ORG, USER)
			for (const from of ["triage", "regressed", "todo", "in_progress", "in_review"] as const) {
				const issueId = asIssueId(randomUUID())
				yield* seedIssue(issueId, { workflowState: from })
				const issue = yield* errors.proposeFix(ORG, actor.id, issueId, {
					patchSummary: `fix from ${from}`,
				})
				assert.strictEqual(issue.workflowState, "in_review", from)
			}
		}).pipe(Effect.provide(makeErrorsLayer()))

		// refuses a closed issue before writing anything
		yield* Effect.gen(function* () {
			const errors = yield* ErrorsService
			const actorService = yield* ErrorActorsService
			const database = yield* Database
			const issueId = asIssueId(randomUUID())
			const actor = yield* actorService.ensureUserActor(ORG, USER)
			yield* seedIssue(issueId, { workflowState: "cancelled" })

			const exit = yield* errors
				.proposeFix(ORG, actor.id, issueId, { patchSummary: "too late" })
				.pipe(Effect.exit)
			assert.isTrue(exit._tag === "Failure")

			// The regression that made the old ordering dangerous: no half-written
			// proposal left behind by a rejected call.
			const events = yield* database.execute((db) =>
				db.run(
					PG.from(ErrorIssueEvents)
						.select("type")
						.where(($) => [$.issueId.eq(issueId)]),
				),
			)
			expect(Arr.map(events, (event) => event.type)).not.toContain("fix_proposed")
		}).pipe(Effect.provide(makeErrorsLayer()))
	}),
)

describe("ErrorsService.runTick org config priming", () => {
	// Fresh org ids per run: the runtime-config memo is module-scoped.
	const runId = Str.slice(2, 10)(liveRandom.nextDoubleUnsafe().toString(36))
	it.effect("resolves every scanned org's warehouse config in one batched read", () =>
		Effect.gen(function* () {
			yield* TestClock.setTime(TICK_MS)
			// More orgs than the tick's per-org concurrency (4).
			const orgs = Array.from({ length: 6 }, (_, i) => asOrgId(`org_errors_prime_${runId}_${i}`))
			const probe = yield* makeOrgConfigProbe
			const warehouse = configResolvingWarehouse((resolveConfig) =>
				makeWarehouseServiceStub({
					query: () => Effect.die(new Error("unexpected warehouse query")),
					rawSqlQuery: () => Effect.succeed([]),
					// Discovery reports every org active, so the tick scans all of them.
					crossOrgQuery: (tenant, compiled) =>
						Effect.andThen(
							resolveConfig(tenant.orgId),
							Effect.orDie(
								compiledQueryOf(compiled).decodeRows(Arr.map(orgs, (orgId) => ({ orgId }))),
							),
						),
					compiledQuery: fakeCompiledQuery((tenant, compiled) =>
						Effect.andThen(resolveConfig(tenant.orgId), Effect.orDie(compiled.decodeRows([]))),
					),
					compiledQueryFirst: () => Effect.die(new Error("unexpected warehouse query")),
					ingest: () => Effect.void,
					asExecutor: () => {
						throw new Error("asExecutor is not supported by this test stub")
					},
				}),
			)
			const result = yield* Effect.gen(function* () {
				yield* seedIngestKeys(orgs)
				const errors = yield* ErrorsService
				return yield* errors.runTick
			}).pipe(
				Effect.provide(
					makeTickLayerOver(createTestDb(createdDbs), warehouse, { edgeBackend: probe.backend }),
				),
			)

			assert.strictEqual(result.orgsProcessed, orgs.length)
			// Only the active-org discovery route resolves cold, before the org set is
			// known. Without the prime, every scanned org does its own cold read.
			assert.strictEqual(yield* probe.coldReads, 1)
		}),
	)
})
