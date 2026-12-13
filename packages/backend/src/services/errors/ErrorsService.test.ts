import { floor } from "@maple/math"
import { randomUUID } from "node:crypto"
import { afterEach, assert, describe, expect, it } from "@effect/vitest"
import { Context, Random, Clock, Effect, Schema, Array as Arr, String as Str } from "effect"
import { TestClock } from "effect/testing"
import {
	ErrorPersistenceError,
	IssueEscalationPolicyRule,
	IssueEscalationPolicyUpsertRequest,
	IssueListCursor,
	IssueSeverityListCursor,
} from "@maple/domain/http"
import { ErrorIssueId } from "@maple/primitives"
import * as PG from "@maple-dev/effect-orm/postgres"
import { AlertDestinations, ErrorIssues, ErrorIssueEvents, IssueEscalations } from "@maple/db/tables"
import { Database } from "@maple/backend/platform/DatabaseLive"
import { cleanupTestDbs, createTestDb } from "@maple/backend/testing/test-pglite"
import { configResolvingWarehouse, makeOrgConfigProbe } from "@maple/backend/testing/org-config-probe"
import { ErrorActorsService } from "./ErrorActorsService"
import { ErrorIssueReadModelsService } from "./ErrorIssueReadModelsService"
import { ErrorIssueWorkflowService } from "./ErrorIssueWorkflowService"
import { ErrorPolicyService } from "./ErrorPolicyService"
import { ErrorsService } from "./ErrorsService"
import { describeCause, makePersistenceError } from "./error-persistence"
import { compiledQueryOf } from "@maple/query-engine/execution"
import { fakeCompiledQuery, makeWarehouseServiceStub } from "../../testing/warehouse-test-support"
import {
	createdDbs,
	makeErrorsLayer,
	makeTickLayerOver,
	asOrgId,
	asActorId,
	asIssueId,
	asDestinationId,
	asJsonRecord,
	ORG,
	USER,
	seedIssue,
	seedIngestKeys,
	TICK_MS,
	loadIssueById,
	loadEventsForIssue,
} from "./errors-service-test-support"

const liveRandom = Context.get(Context.empty(), Random.Random)

afterEach(() => cleanupTestDbs(createdDbs))

describe("makePersistenceError", () => {
	it("omits the cause key when the source has no cause", () => {
		const err = makePersistenceError(new Error("boom"))
		expect("cause" in err).toBe(false)
		expect(err.message).toBe("boom")
	})

	it("includes cause when the source carries one", () => {
		const inner = new Error("inner")
		const outer = new Error("boom", { cause: inner })
		const err = makePersistenceError(outer)
		expect(typeof err.cause).toBe("string")
		expect(err.cause).toContain("inner")
	})

	it("survives a Schema round-trip when cause is absent", () => {
		const err = makePersistenceError(new Error("boom"))
		const encoded = Schema.encodeSync(ErrorPersistenceError)(err)
		const decoded = Schema.decodeSync(ErrorPersistenceError)(encoded)
		expect("cause" in decoded).toBe(false)
		expect(decoded.message).toBe("boom")
	})
})

describe("describeCause", () => {
	it("returns undefined for null/undefined", () => {
		expect(describeCause(null)).toBeUndefined()
		expect(describeCause(undefined)).toBeUndefined()
	})

	it("returns the message/stack for Error instances", () => {
		const e = new Error("x")
		expect(describeCause(e)).toContain("x")
	})

	it("returns the string itself for string causes", () => {
		expect(describeCause("oops")).toBe("oops")
	})
})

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
	it.effect("sets a manual severity, records the event, and queues an escalation", () =>
		Effect.gen(function* () {
			const actorService = yield* ErrorActorsService
			const workflow = yield* ErrorIssueWorkflowService
			const database = yield* Database
			const issueId = asIssueId(randomUUID())
			yield* seedIssue(issueId)
			const actor = yield* actorService.ensureUserActor(ORG, USER)

			const updated = yield* workflow.setSeverity(ORG, actor.id, issueId, "critical", {
				note: "paging-worthy",
			})
			assert.strictEqual(updated.severity, "critical")
			assert.strictEqual(updated.severitySource, "manual")

			const events = yield* database.execute((db) =>
				db.run(
					PG.from(ErrorIssueEvents)
						.select()
						.where(($) => [$.issueId.eq(issueId)]),
				),
			)
			const severityEvents = Arr.filter(events, (e) => e.type === "severity_change")
			assert.lengthOf(severityEvents, 1)
			assert.deepInclude(asJsonRecord(severityEvents[0]?.payloadJson), {
				to: "critical",
				source: "manual",
				note: "paging-worthy",
			})

			const escalations = yield* database.execute((db) =>
				db.run(
					PG.from(IssueEscalations)
						.select()
						.where(($) => [$.issueId.eq(issueId)]),
				),
			)
			assert.lengthOf(escalations, 1)
			assert.strictEqual(escalations[0]?.source, "manual")
			assert.strictEqual(escalations[0]?.reason, "severity_set")
		}).pipe(Effect.provide(makeErrorsLayer())),
	)

	it.effect("an AI write never clobbers a manual severity", () =>
		Effect.gen(function* () {
			const actorService = yield* ErrorActorsService
			const workflow = yield* ErrorIssueWorkflowService
			const issueId = asIssueId(randomUUID())
			yield* seedIssue(issueId)
			const actor = yield* actorService.ensureUserActor(ORG, USER)

			yield* workflow.setSeverity(ORG, actor.id, issueId, "low")
			const afterAi = yield* workflow.setSeverity(ORG, actor.id, issueId, "critical", {
				source: "ai",
			})
			assert.strictEqual(afterAi.severity, "low")
			assert.strictEqual(afterAi.severitySource, "manual")
		}).pipe(Effect.provide(makeErrorsLayer())),
	)

	it.effect("clearing severity nulls both fields and skips escalation", () =>
		Effect.gen(function* () {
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
		}).pipe(Effect.provide(makeErrorsLayer())),
	)

	it.effect("upsertEscalationPolicy rejects destination IDs the org does not own", () =>
		Effect.gen(function* () {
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
		}).pipe(Effect.provide(makeErrorsLayer())),
	)

	it.effect("listIssues filters by severity and kind", () =>
		Effect.gen(function* () {
			const actorService = yield* ErrorActorsService
			const workflow = yield* ErrorIssueWorkflowService
			const readModels = yield* ErrorIssueReadModelsService
			const database = yield* Database
			const issueId = asIssueId(randomUUID())
			yield* seedIssue(issueId)
			const actor = yield* actorService.ensureUserActor(ORG, USER)
			yield* workflow.setSeverity(ORG, actor.id, issueId, "high")

			const alertIssueId = asIssueId(randomUUID())
			const now = yield* Clock.currentTimeMillis
			yield* database.execute((db) =>
				db.run(
					PG.insertInto(ErrorIssues).values({
						id: alertIssueId,
						orgId: ORG,
						kind: "alert",
						fingerprintHash: "alert:rule-1:checkout",
						serviceName: "checkout",
						exceptionType: "High latency",
						exceptionMessage: "p95_latency gte 800",
						topFrame: "",
						firstSeenAt: now,
						lastSeenAt: now,
						createdAt: now,
						updatedAt: now,
					}),
				),
			)

			const high = yield* readModels.listIssues(ORG, { severity: "high" })
			assert.deepStrictEqual(
				Arr.map(high.issues, (i) => i.id),
				[issueId],
			)

			const unset = yield* readModels.listIssues(ORG, { severity: "unset" })
			assert.deepStrictEqual(
				Arr.map(unset.issues, (i) => i.id),
				[alertIssueId],
			)

			const alerts = yield* readModels.listIssues(ORG, { kind: "alert" })
			assert.deepStrictEqual(
				Arr.map(alerts.issues, (i) => i.id),
				[alertIssueId],
			)
			assert.strictEqual(alerts.issues[0]?.kind, "alert")
		}).pipe(Effect.provide(makeErrorsLayer())),
	)

	it.effect("listIssues deploymentEnv filter keeps only warehouse-observed fingerprints", () =>
		Effect.gen(function* () {
			const readModels = yield* ErrorIssueReadModelsService
			const prodIssueId = asIssueId(randomUUID())
			const otherIssueId = asIssueId(randomUUID())
			yield* seedIssue(prodIssueId, { fingerprintHash: "111" })
			yield* seedIssue(otherIssueId, { fingerprintHash: "222" })

			const filtered = yield* readModels.listIssues(ORG, {
				deploymentEnv: "production",
			})
			assert.deepStrictEqual(
				Arr.map(filtered.issues, (i) => i.id),
				[prodIssueId],
			)

			// The unfiltered list still returns both.
			const all = yield* readModels.listIssues(ORG, {})
			assert.strictEqual(all.issues.length, 2)
		}).pipe(
			// The warehouse saw only fingerprint 111 in the selected environment.
			Effect.provide(
				makeErrorsLayer(undefined, undefined, undefined, () => [
					{ fingerprintHash: "111", lastSeen: "2026-11-05 10:00:00" },
				]),
			),
		),
	)

	it.effect("listIssues deploymentEnv filter keeps the 1000 most recently seen fingerprints", () =>
		Effect.gen(function* () {
			const readModels = yield* ErrorIssueReadModelsService
			const recentIssueId = asIssueId(randomUUID())
			yield* seedIssue(recentIssueId, { fingerprintHash: "1" })
			yield* seedIssue(asIssueId(randomUUID()), { fingerprintHash: "1001" })

			const filtered = yield* readModels.listIssues(ORG, { deploymentEnv: "production" })
			assert.deepStrictEqual(
				Arr.map(filtered.issues, (i) => i.id),
				[recentIssueId],
			)
		}).pipe(
			// 1001 fingerprints, most recent first: the last one is past the cap.
			Effect.provide(
				makeErrorsLayer(undefined, undefined, undefined, () =>
					Arr.makeBy(1001, (i) => ({
						fingerprintHash: String(i + 1),
						// Distinct and falling, as the query's lastSeen DESC order returns them.
						lastSeen: `2026-11-05 ${Str.padStart(2, "0")(String(23 - floor(i / 60)))}:${Str.padStart(2, "0")(String(59 - (i % 60)))}:00`,
					})),
				),
			),
		),
	)

	it.effect("listIssues deploymentEnv filter short-circuits when no fingerprints match", () =>
		Effect.gen(function* () {
			const readModels = yield* ErrorIssueReadModelsService
			yield* seedIssue(asIssueId(randomUUID()))

			const filtered = yield* readModels.listIssues(ORG, {
				deploymentEnv: "staging",
			})
			assert.deepStrictEqual(filtered.issues, [])
			assert.strictEqual(filtered.nextCursor, undefined)
		}).pipe(
			// Default stub: the fingerprint lookup returns no rows for this env.
			Effect.provide(makeErrorsLayer()),
		),
	)

	it.effect("listIssues paginates with a keyset cursor", () =>
		Effect.gen(function* () {
			const readModels = yield* ErrorIssueReadModelsService
			const now = yield* Clock.currentTimeMillis
			// 5 issues with strictly decreasing lastSeenAt so page order is stable.
			const ids: Array<ErrorIssueId> = []
			for (let i = 0; i < 5; i++) {
				const id = asIssueId(randomUUID())
				ids.push(id)
				yield* seedIssue(id, { lastSeenAt: now - i * 60_000 })
			}

			const page1 = yield* readModels.listIssues(ORG, { limit: 2 })
			assert.deepStrictEqual(
				Arr.map(page1.issues, (i) => i.id),
				[ids[0], ids[1]],
			)
			assert.isString(page1.nextCursor)

			const cursor1 = Schema.decodeUnknownSync(IssueListCursor)(page1.nextCursor)
			const page2 = yield* readModels.listIssues(ORG, {
				limit: 2,
				cursor: cursor1,
			})
			assert.deepStrictEqual(
				Arr.map(page2.issues, (i) => i.id),
				[ids[2], ids[3]],
			)
			assert.isString(page2.nextCursor)

			const cursor2 = Schema.decodeUnknownSync(IssueListCursor)(page2.nextCursor)
			const page3 = yield* readModels.listIssues(ORG, {
				limit: 2,
				cursor: cursor2,
			})
			assert.deepStrictEqual(
				Arr.map(page3.issues, (i) => i.id),
				[ids[4]],
			)
			assert.isUndefined(page3.nextCursor)

			// The wire cursor is opaque base64url and round-trips through the codec.
			assert.notInclude(page1.nextCursor, "{")
			assert.strictEqual(Schema.encodeSync(IssueListCursor)(cursor1), page1.nextCursor)
		}).pipe(Effect.provide(makeErrorsLayer())),
	)

	it.effect("listIssues pages tie-broken by id when lastSeenAt collides", () =>
		Effect.gen(function* () {
			const readModels = yield* ErrorIssueReadModelsService
			const now = yield* Clock.currentTimeMillis
			const sameInstant = now
			const ids = Arr.map(["cccc", "bbbb", "aaaa"], (prefix) =>
				asIssueId(`${prefix}${Str.slice(4)(randomUUID())}`),
			)
			for (const id of ids) {
				yield* seedIssue(id, { lastSeenAt: sameInstant })
			}

			const page1 = yield* readModels.listIssues(ORG, { limit: 2 })
			const page2 = yield* readModels.listIssues(ORG, {
				limit: 2,
				cursor: Schema.decodeUnknownSync(IssueListCursor)(page1.nextCursor),
			})
			const seen = Arr.map([...page1.issues, ...page2.issues], (i) => i.id)
			// Every issue appears exactly once across pages — no skips, no repeats.
			assert.deepStrictEqual([...seen].sort(), [...ids].sort())
			assert.strictEqual(new Set(seen).size, ids.length)
		}).pipe(Effect.provide(makeErrorsLayer())),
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
})

describe("ErrorsService.proposeFix claims the issue", () => {
	// The production bug, pinned. `propose_fix` on a `triage` issue failed with
	// "Illegal transition from 'triage' to 'in_review'" — 18 occurrences in two
	// days in the internal org — and failed only AFTER writing the fix_proposed
	// event. Agents land on issues in `triage`; this is the state that matters.
	it.effect("takes a triage issue all the way to in_review", () =>
		Effect.gen(function* () {
			const errors = yield* ErrorsService
			const actorService = yield* ErrorActorsService
			const database = yield* Database
			const issueId = asIssueId(randomUUID())
			const actor = yield* actorService.ensureUserActor(ORG, USER)
			yield* seedIssue(issueId, { workflowState: "triage" })

			const issue = yield* errors.proposeFix(ORG, actor.id, issueId, {
				patchSummary: "Guard the self-PID case",
			})

			assert.strictEqual(issue.workflowState, "in_review")

			// The lease is the whole point: an agent that only ever calls
			// `propose_fix` must still end up holding it.
			const [row] = yield* database.execute((db) =>
				db.run(
					PG.from(ErrorIssues)
						.select("leaseHolderActorId", "leaseExpiresAt")
						.where(($) => [$.id.eq(issueId)]),
				),
			)
			assert.strictEqual(row?.leaseHolderActorId, actor.id)
			assert.isNotNull(row?.leaseExpiresAt)

			const events = yield* database.execute((db) =>
				db.run(
					PG.from(ErrorIssueEvents)
						.select("type", "toState")
						.where(($) => [$.issueId.eq(issueId)]),
				),
			)
			const types = Arr.map(events, (event) => event.type)
			expect(types).toContain("claim")
			expect(types).toContain("fix_proposed")
			// It walked triage → in_progress → in_review, not a single illegal hop.
			expect(
				Arr.map(
					Arr.filter(events, (e) => e.type === "state_change"),
					(e) => e.toState,
				),
			).toEqual(["in_progress", "in_review"])
		}).pipe(Effect.provide(makeErrorsLayer())),
	)

	// Attaching a PR that already merged opens the verification window and moves
	// the issue to `verifying`. The walk to `in_review` then started from the row
	// read before the link, matched nothing, and the caller got a transition
	// error for a proposal whose event, link and window were all committed.
	it.effect("reports success, in verifying, when the proposed PR had already merged", () => {
		const mergedAtMs = 1_750_000_000_000
		const prUrl = "https://github.com/MapleTechLabs/maple/pull/612"
		return Effect.gen(function* () {
			const errors = yield* ErrorsService
			const actorService = yield* ErrorActorsService
			const actor = yield* actorService.ensureUserActor(ORG, USER)
			const issueId = asIssueId(randomUUID())
			yield* seedIssue(issueId, { workflowState: "in_progress" })

			const issue = yield* errors.proposeFix(ORG, actor.id, issueId, {
				patchSummary: "Guard the null customer id",
				prUrl,
			})

			assert.strictEqual(issue.workflowState, "verifying")
			assert.strictEqual((yield* loadIssueById(issueId))?.workflowState, "verifying")
		}).pipe(
			Effect.provide(
				makeErrorsLayer(undefined, undefined, undefined, undefined, undefined, undefined, () => ({
					number: 612,
					title: "Guard the null customer id",
					url: prUrl,
					authorLogin: "octocat",
					state: "merged",
					headRef: "fix/null-customer",
					baseRef: "main",
					isDraft: false,
					updatedAtMs: mergedAtMs,
					mergedAtMs,
					mergeCommitSha: Str.repeat(40)("a"),
				})),
			),
		)
	})

	it.effect("works from every state an issue can be worked from", () =>
		Effect.gen(function* () {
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
		}).pipe(Effect.provide(makeErrorsLayer())),
	)

	it.effect("refuses a closed issue before writing anything", () =>
		Effect.gen(function* () {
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
		}).pipe(Effect.provide(makeErrorsLayer())),
	)

	it.effect("refuses a pr_url that is not a pull request, instead of silently dropping it", () =>
		Effect.gen(function* () {
			const errors = yield* ErrorsService
			const actorService = yield* ErrorActorsService
			const database = yield* Database
			const issueId = asIssueId(randomUUID())
			const actor = yield* actorService.ensureUserActor(ORG, USER)
			yield* seedIssue(issueId, { workflowState: "triage" })

			const exit = yield* errors
				.proposeFix(ORG, actor.id, issueId, {
					patchSummary: "fixed it",
					prUrl: "https://example.com/not-a-pr",
				})
				.pipe(Effect.exit)

			// It used to succeed, swallow the link failure, and report back
			// "- PR: https://example.com/not-a-pr" — so the agent believed the fix
			// was attached and would be verified after merge. Nothing was linked and
			// no verification would ever run.
			assert.isTrue(exit._tag === "Failure")
			const events = yield* database.execute((db) =>
				db.run(
					PG.from(ErrorIssueEvents)
						.select("type")
						.where(($) => [$.issueId.eq(issueId)]),
				),
			)
			expect(Arr.map(events, (event) => event.type)).not.toContain("fix_proposed")
		}).pipe(Effect.provide(makeErrorsLayer())),
	)

	it.effect("fails when another actor holds the lease", () =>
		Effect.gen(function* () {
			const errors = yield* ErrorsService
			const actorService = yield* ErrorActorsService
			const issueId = asIssueId(randomUUID())
			const mine = yield* actorService.ensureUserActor(ORG, USER)
			const now = yield* Clock.currentTimeMillis
			yield* seedIssue(issueId, {
				workflowState: "in_progress",
				leaseHolderActorId: asActorId(randomUUID()),
				claimedAt: now,
				leaseExpiresAt: now + 600_000,
			})

			const exit = yield* errors
				.proposeFix(ORG, mine.id, issueId, { patchSummary: "racing" })
				.pipe(Effect.exit)

			// The duplicate-work collision the lease exists to catch, finally caught
			// on the path agents actually take.
			assert.isTrue(exit._tag === "Failure")
		}).pipe(Effect.provide(makeErrorsLayer())),
	)
})

describe("ErrorsService.transitionIssue claims on in_progress", () => {
	// The path the internal org's agent actually took: transition to in_progress
	// by hand, then to in_review. It left every one of 50 live issues unclaimed.
	it.effect("takes the lease when an actor moves an issue to in_progress", () =>
		Effect.gen(function* () {
			const errors = yield* ErrorsService
			const actorService = yield* ErrorActorsService
			const database = yield* Database
			const issueId = asIssueId(randomUUID())
			const actor = yield* actorService.ensureUserActor(ORG, USER)
			yield* seedIssue(issueId, { workflowState: "triage" })

			yield* errors.transitionIssue(ORG, actor.id, issueId, "in_progress")

			const [row] = yield* database.execute((db) =>
				db.run(
					PG.from(ErrorIssues)
						.select("leaseHolderActorId")
						.where(($) => [$.id.eq(issueId)]),
				),
			)
			assert.strictEqual(row?.leaseHolderActorId, actor.id)
		}).pipe(Effect.provide(makeErrorsLayer())),
	)

	it.effect("leaves another actor's lease alone rather than refusing the move", () =>
		Effect.gen(function* () {
			const errors = yield* ErrorsService
			const actorService = yield* ErrorActorsService
			const database = yield* Database
			const issueId = asIssueId(randomUUID())
			const holder = asActorId(randomUUID())
			const actor = yield* actorService.ensureUserActor(ORG, USER)
			const now = yield* Clock.currentTimeMillis
			yield* seedIssue(issueId, {
				workflowState: "triage",
				leaseHolderActorId: holder,
				claimedAt: now,
				leaseExpiresAt: now + 600_000,
			})

			const issue = yield* errors.transitionIssue(ORG, actor.id, issueId, "in_progress")

			assert.strictEqual(issue.workflowState, "in_progress")
			const [row] = yield* database.execute((db) =>
				db.run(
					PG.from(ErrorIssues)
						.select("leaseHolderActorId")
						.where(($) => [$.id.eq(issueId)]),
				),
			)
			assert.strictEqual(row?.leaseHolderActorId, holder)
		}).pipe(Effect.provide(makeErrorsLayer())),
	)
})

describe("ErrorsService.transitionIssue lease renewal", () => {
	// Covers the non-terminal branch of `applyTransition`: an agent moving its own
	// claimed issue along is working on it, so the lease should follow rather than
	// lapse underneath it. `heartbeat_error_issue` used to be the only renewal and
	// was called zero times in production.
	it.effect("extends the holder's lease on a non-terminal transition", () =>
		Effect.gen(function* () {
			const errors = yield* ErrorsService
			const actorService = yield* ErrorActorsService
			const database = yield* Database
			const issueId = asIssueId(randomUUID())
			const actor = yield* actorService.ensureUserActor(ORG, USER)
			const now = yield* Clock.currentTimeMillis
			yield* seedIssue(issueId, {
				workflowState: "in_progress",
				leaseHolderActorId: actor.id,
				claimedAt: now,
				leaseExpiresAt: now + 60_000,
			})

			yield* errors.transitionIssue(ORG, actor.id, issueId, "in_review")

			const [row] = yield* database.execute((db) =>
				db.run(
					PG.from(ErrorIssues)
						.select("leaseExpiresAt")
						.where(($) => [$.id.eq(issueId)]),
				),
			)
			assert.isDefined(row)
			assert.isNotNull(row.leaseExpiresAt)
			expect(row.leaseExpiresAt).toBeGreaterThan(now + 60_000)
		}).pipe(Effect.provide(makeErrorsLayer())),
	)

	it.effect("clears the lease when the transition is terminal", () =>
		Effect.gen(function* () {
			const errors = yield* ErrorsService
			const actorService = yield* ErrorActorsService
			const issueId = asIssueId(randomUUID())
			const actor = yield* actorService.ensureUserActor(ORG, USER)
			const now = yield* Clock.currentTimeMillis
			yield* seedIssue(issueId, {
				workflowState: "in_progress",
				leaseHolderActorId: actor.id,
				claimedAt: now,
				leaseExpiresAt: now + 60_000,
			})

			const done = yield* errors.transitionIssue(ORG, actor.id, issueId, "done")

			assert.strictEqual(done.workflowState, "done")
			assert.isNull(done.leaseExpiresAt)
		}).pipe(Effect.provide(makeErrorsLayer())),
	)
})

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

describe("ErrorsService.transitionIssue expectedState", () => {
	// A stale tab saw `triage`; another tab already moved the issue to `in_review`.
	// `in_progress` is reachable from both, so only the expected state can catch it.
	it.effect("refuses a move from a state the issue has left, and writes nothing", () =>
		Effect.gen(function* () {
			const errors = yield* ErrorsService
			const actorService = yield* ErrorActorsService
			const database = yield* Database
			const issueId = asIssueId(randomUUID())
			const actor = yield* actorService.ensureUserActor(ORG, USER)
			yield* seedIssue(issueId, { workflowState: "in_review" })

			const failure = yield* Effect.flip(
				errors.transitionIssue(ORG, actor.id, issueId, "in_progress", { expectedState: "triage" }),
			)

			assert.strictEqual(failure._tag, "@maple/http/errors/ErrorIssueTransitionError")
			expect(failure.message).toContain("in_review")
			const [row] = yield* database.execute((db) =>
				db.run(
					PG.from(ErrorIssues)
						.select("workflowState", "leaseHolderActorId")
						.where(($) => [$.id.eq(issueId)]),
				),
			)
			assert.strictEqual(row?.workflowState, "in_review")
			assert.isNull(row?.leaseHolderActorId)
			const events = yield* database.execute((db) =>
				db.run(
					PG.from(ErrorIssueEvents)
						.select("type")
						.where(($) => [$.issueId.eq(issueId)]),
				),
			)
			assert.lengthOf(events, 0)
		}).pipe(Effect.provide(makeErrorsLayer())),
	)

	it.effect("applies the move when the issue is still in the expected state", () =>
		Effect.gen(function* () {
			const errors = yield* ErrorsService
			const actorService = yield* ErrorActorsService
			const issueId = asIssueId(randomUUID())
			const actor = yield* actorService.ensureUserActor(ORG, USER)
			yield* seedIssue(issueId, { workflowState: "in_review" })

			const moved = yield* errors.transitionIssue(ORG, actor.id, issueId, "in_progress", {
				expectedState: "in_review",
			})

			assert.strictEqual(moved.workflowState, "in_progress")
		}).pipe(Effect.provide(makeErrorsLayer())),
	)

	it.effect("a stale move to the state the issue already has stays a no-op", () =>
		Effect.gen(function* () {
			const errors = yield* ErrorsService
			const actorService = yield* ErrorActorsService
			const issueId = asIssueId(randomUUID())
			const actor = yield* actorService.ensureUserActor(ORG, USER)
			yield* seedIssue(issueId, { workflowState: "done" })

			const same = yield* errors.transitionIssue(ORG, actor.id, issueId, "done", {
				expectedState: "triage",
			})

			assert.strictEqual(same.workflowState, "done")
		}).pipe(Effect.provide(makeErrorsLayer())),
	)
})
