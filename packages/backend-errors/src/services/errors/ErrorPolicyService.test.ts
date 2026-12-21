import * as Policy from "@maple/domain/policy"
import { randomUUID } from "node:crypto"
import { assert, describe, expect, it } from "@effect/vitest"
import {
	ErrorNotificationEnvironmentRoute,
	ErrorNotificationPolicyUpsertRequest,
	EscalationPolicyEvaluationRequest,
	IssueEscalationPolicyRule,
	IssueEscalationPolicyUpsertRequest,
	OrgId,
	RoleName,
	UserId,
} from "@maple/domain/http"
import { AlertDestinationId, ErrorIssueId, IssueEscalationId } from "@maple/primitives"
import * as PG from "@maple-dev/effect-orm/postgres"
import { AlertDestinations, IssueEscalations } from "@maple/db/tables"
import { Clock, Effect, Layer, Schema, Array as Arr } from "effect"
import { Database } from "@maple/backend-platform/DatabaseLive"
import { useFreshTestDb } from "@maple/backend-testing/test-pglite"
import { ErrorPolicyService } from "./ErrorPolicyService"

// Compile-time guard: broadening policy persistence to Env, notifications,
// warehouse, cache, WorkerEnvironment, actors, or workflow makes this fail.
const databaseOnlyLayer: Layer.Layer<ErrorPolicyService, never, Database> = ErrorPolicyService.layer

const asOrgId = Schema.decodeUnknownSync(OrgId)
const asUserId = Schema.decodeUnknownSync(UserId)
const asDestinationId = Schema.decodeUnknownSync(AlertDestinationId)
const asIssueId = Schema.decodeUnknownSync(ErrorIssueId)
const asEscalationId = Schema.decodeUnknownSync(IssueEscalationId)
const asRoleName = Schema.decodeUnknownSync(RoleName)
const ADMIN_ROLES = Policy.grantsOf([asRoleName("org:admin")])
const MEMBER_ROLES = Policy.grantsOf([asRoleName("org:member")])

const ORG = asOrgId("org_error_policy_service_test")
const OTHER_ORG = asOrgId("org_error_policy_service_other")
const USER = asUserId("user_error_policy_service_test")
const freshDb = useFreshTestDb()

const makeLayer = () => {
	const database = freshDb().layer
	return databaseOnlyLayer.pipe(Layer.provide(database), Layer.provideMerge(database))
}

// Yields before every statement so concurrent writers interleave their reads and writes,
// which an in-memory database otherwise runs back to back.
const makeInterleavingLayer = () => {
	const interleaving = Layer.effect(
		Database,
		Effect.gen(function* () {
			const database = yield* Database
			return Database.of({ execute: (fn) => Effect.andThen(Effect.yieldNow, database.execute(fn)) })
		}),
	).pipe(Layer.provide(freshDb().layer))
	return databaseOnlyLayer.pipe(Layer.provide(interleaving), Layer.provideMerge(interleaving))
}

const insertDestination = (
	id: ReturnType<typeof asDestinationId>,
	orgId: ReturnType<typeof asOrgId>,
	enabled = true,
) =>
	Effect.gen(function* () {
		const database = yield* Database
		const timestamp = yield* Clock.currentTimeMillis
		yield* database.execute((db) =>
			db.run(
				PG.insertInto(AlertDestinations).values({
					id,
					orgId,
					name: `Destination ${id}`,
					type: "webhook",
					enabled,
					configJson: {},
					secretCiphertext: "ciphertext",
					secretIv: "iv",
					secretTag: "tag",
					createdAt: timestamp,
					updatedAt: timestamp,
					createdBy: USER,
					updatedBy: USER,
				}),
			),
		)
	})

describe("ErrorPolicyService", () => {
	it.effect("provides row-less notification defaults and persists partial updates", () =>
		Effect.gen(function* () {
			yield* Effect.gen(function* () {
				const policies = yield* ErrorPolicyService

				const initial = yield* policies.getNotificationPolicy(ORG)
				assert.isTrue(initial.enabled)
				assert.deepStrictEqual(initial.destinationIds, [])
				assert.deepStrictEqual(initial.environmentRoutes, [])
				assert.deepStrictEqual(initial.environments, [])
				assert.deepStrictEqual(initial.excludeEnvironments, [])
				assert.deepStrictEqual(initial.serviceNames, [])
				assert.deepStrictEqual(initial.excludeServiceNames, [])
				assert.isTrue(initial.notifyOnFirstSeen)
				assert.strictEqual(initial.updatedBy, "system")

				const destinationId = asDestinationId(randomUUID())
				const qaDestinationId = asDestinationId(randomUUID())
				yield* insertDestination(destinationId, ORG)
				yield* insertDestination(qaDestinationId, ORG)
				const updated = yield* policies.upsertNotificationPolicy(
					ORG,
					USER,
					ADMIN_ROLES,
					new ErrorNotificationPolicyUpsertRequest({
						destinationIds: [destinationId],
						environmentRoutes: [
							new ErrorNotificationEnvironmentRoute({
								environments: [" qa ", "QA"],
								destinationIds: [qaDestinationId, qaDestinationId],
							}),
						],
						environments: [" production ", "PRODUCTION"],
						excludeEnvironments: [" qa ", "preview-*", "QA"],
						serviceNames: [" checkout-api ", "Checkout-API"],
						excludeServiceNames: [" noisy-worker "],
						notifyOnResolve: true,
						minOccurrenceCount: 7,
					}),
				)

				assert.deepStrictEqual(updated.destinationIds, [destinationId])
				assert.deepStrictEqual(updated.environmentRoutes, [
					new ErrorNotificationEnvironmentRoute({
						environments: ["qa"],
						destinationIds: [qaDestinationId],
					}),
				])
				assert.deepStrictEqual(updated.environments, ["production"])
				assert.deepStrictEqual(updated.excludeEnvironments, ["qa", "preview-*"])
				assert.deepStrictEqual(updated.serviceNames, ["checkout-api"])
				assert.deepStrictEqual(updated.excludeServiceNames, ["noisy-worker"])
				assert.isTrue(updated.notifyOnFirstSeen)
				assert.isTrue(updated.notifyOnResolve)
				assert.strictEqual(updated.minOccurrenceCount, 7)
				assert.strictEqual(updated.updatedBy, USER)

				// Omitting scoping fields on a subsequent partial update preserves them; passing [] clears them.
				const partial = yield* policies.upsertNotificationPolicy(
					ORG,
					USER,
					ADMIN_ROLES,
					new ErrorNotificationPolicyUpsertRequest({
						excludeServiceNames: [],
						minOccurrenceCount: 8,
					}),
				)
				assert.deepStrictEqual(partial.environments, ["production"])
				assert.deepStrictEqual(partial.excludeEnvironments, ["qa", "preview-*"])
				assert.deepStrictEqual(partial.serviceNames, ["checkout-api"])
				assert.deepStrictEqual(partial.excludeServiceNames, [])
				assert.strictEqual(partial.minOccurrenceCount, 8)

				const row = yield* policies.loadNotificationPolicyRow(ORG)
				assert.isNotNull(row)
				assert.deepStrictEqual(policies.parseNotificationDestinationIds(row?.destinationIdsJson), [
					destinationId,
				])
				assert.deepStrictEqual(
					policies.parseNotificationEnvironmentRoutes(row?.environmentRoutesJson),
					[
						new ErrorNotificationEnvironmentRoute({
							environments: ["qa"],
							destinationIds: [qaDestinationId],
						}),
					],
				)
				assert.deepStrictEqual(policies.parseNotificationScopePatterns(row?.environmentsJson), [
					"production",
				])
				assert.deepStrictEqual(
					policies.parseNotificationScopePatterns(row?.excludeEnvironmentsJson),
					["qa", "preview-*"],
				)
				assert.deepStrictEqual(policies.parseNotificationScopePatterns(row?.serviceNamesJson), [
					"checkout-api",
				])
				assert.deepStrictEqual(
					policies.parseNotificationScopePatterns(row?.excludeServiceNamesJson),
					[],
				)
			}).pipe(Effect.provide(makeLayer()))

			// rejects unknown destinations referenced inside environmentRoutes
			yield* Effect.gen(function* () {
				const policies = yield* ErrorPolicyService
				const ownedId = asDestinationId(randomUUID())
				const foreignId = asDestinationId(randomUUID())
				yield* insertDestination(ownedId, ORG)
				yield* insertDestination(foreignId, OTHER_ORG)

				const failure = yield* Effect.flip(
					policies.upsertNotificationPolicy(
						ORG,
						USER,
						ADMIN_ROLES,
						new ErrorNotificationPolicyUpsertRequest({
							destinationIds: [ownedId],
							environmentRoutes: [
								new ErrorNotificationEnvironmentRoute({
									environments: ["qa"],
									destinationIds: [foreignId],
								}),
							],
						}),
					),
				)

				expect(failure).toMatchObject({
					_tag: "@maple/http/errors/ErrorNotificationUnknownDestinationError",
					destinationIds: [foreignId],
				})
				assert.isNull(yield* policies.loadNotificationPolicyRow(ORG))
			}).pipe(Effect.provide(makeLayer()))
		}),
	)

	it.effect("rejects notification destinations the org does not own and keeps the stored ones", () =>
		Effect.gen(function* () {
			yield* Effect.gen(function* () {
				const policies = yield* ErrorPolicyService
				const ownedId = asDestinationId(randomUUID())
				const foreignId = asDestinationId(randomUUID())
				yield* insertDestination(ownedId, ORG)
				yield* insertDestination(foreignId, OTHER_ORG)
				yield* policies.upsertNotificationPolicy(
					ORG,
					USER,
					ADMIN_ROLES,
					new ErrorNotificationPolicyUpsertRequest({ destinationIds: [ownedId] }),
				)

				const failure = yield* Effect.flip(
					policies.upsertNotificationPolicy(
						ORG,
						USER,
						ADMIN_ROLES,
						new ErrorNotificationPolicyUpsertRequest({ destinationIds: [ownedId, foreignId] }),
					),
				)

				expect(failure).toMatchObject({
					_tag: "@maple/http/errors/ErrorNotificationUnknownDestinationError",
					destinationIds: [foreignId],
				})
				assert.deepStrictEqual((yield* policies.getNotificationPolicy(ORG)).destinationIds, [ownedId])
			}).pipe(Effect.provide(makeLayer()))

			// keeps every field when writes of different fields run concurrently
			yield* Effect.gen(function* () {
				const policies = yield* ErrorPolicyService
				const destinationId = asDestinationId(randomUUID())
				yield* insertDestination(destinationId, ORG)
				const write = (request: ErrorNotificationPolicyUpsertRequest) =>
					policies.upsertNotificationPolicy(ORG, USER, ADMIN_ROLES, request)

				yield* Effect.all(
					[
						write(new ErrorNotificationPolicyUpsertRequest({ destinationIds: [destinationId] })),
						write(new ErrorNotificationPolicyUpsertRequest({ minOccurrenceCount: 9 })),
						write(new ErrorNotificationPolicyUpsertRequest({ notifyOnResolve: true })),
					],
					{ concurrency: "unbounded" },
				)

				const policy = yield* policies.getNotificationPolicy(ORG)
				assert.deepStrictEqual(policy.destinationIds, [destinationId])
				assert.strictEqual(policy.minOccurrenceCount, 9)
				assert.isTrue(policy.notifyOnResolve)
			}).pipe(Effect.provide(makeInterleavingLayer()))

			// The gate lives here rather than on the v1 route because the MCP tool and
			// the chat apply path reach the same mutation.
			// refuses a notification policy write from a non-admin
			yield* Effect.gen(function* () {
				const policies = yield* ErrorPolicyService

				const failure = yield* Effect.flip(
					policies.upsertNotificationPolicy(
						ORG,
						USER,
						MEMBER_ROLES,
						new ErrorNotificationPolicyUpsertRequest({ enabled: false }),
					),
				)

				assert.strictEqual(failure._tag, "@maple/http/errors/ErrorForbiddenError")
				assert.isNull(yield* policies.loadNotificationPolicyRow(ORG))
			}).pipe(Effect.provide(makeLayer()))
		}),
	)

	it.effect("validates duplicate severities and destination ownership before policy writes", () =>
		Effect.gen(function* () {
			const policies = yield* ErrorPolicyService
			const ownedId = asDestinationId(randomUUID())
			const foreignId = asDestinationId(randomUUID())
			yield* insertDestination(ownedId, ORG)
			yield* insertDestination(foreignId, OTHER_ORG)

			const duplicate = yield* Effect.flip(
				policies.upsertEscalationPolicy(
					ORG,
					USER,
					new IssueEscalationPolicyUpsertRequest({
						rules: [
							new IssueEscalationPolicyRule({
								severity: "critical",
								destinationIds: [ownedId],
							}),
							new IssueEscalationPolicyRule({
								severity: "critical",
								destinationIds: [ownedId],
							}),
						],
					}),
				),
			)
			assert.strictEqual(duplicate._tag, "@maple/http/errors/ErrorValidationError")
			assert.include(duplicate.message, "duplicate severity")

			const foreign = yield* Effect.flip(
				policies.upsertEscalationPolicy(
					ORG,
					USER,
					new IssueEscalationPolicyUpsertRequest({
						rules: [
							new IssueEscalationPolicyRule({
								severity: "critical",
								destinationIds: [ownedId, foreignId],
							}),
						],
					}),
				),
			)
			if (foreign._tag !== "@maple/http/errors/ErrorValidationError") {
				return assert.fail(`Expected validation error, received ${foreign._tag}`)
			}
			assert.include(foreign.details, foreignId)
			assert.notInclude(foreign.details, ownedId)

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
			assert.deepStrictEqual(accepted.rules[0]?.destinationIds, [ownedId])

			const evaluation = yield* policies.evaluateEscalationPolicy(
				ORG,
				new EscalationPolicyEvaluationRequest({ severity: "critical", source: "manual" }),
			)
			assert.strictEqual(evaluation.outcome, "route")
			assert.deepStrictEqual(evaluation.destinationIds, [ownedId])
		}).pipe(Effect.provide(makeLayer())),
	)

	it.effect("serializes concurrent escalation policy partial upserts without dropping fields", () =>
		Effect.gen(function* () {
			const policies = yield* ErrorPolicyService
			const destId = asDestinationId(randomUUID())
			yield* insertDestination(destId, ORG)

			yield* Effect.all(
				[
					policies.upsertEscalationPolicy(
						ORG,
						USER,
						new IssueEscalationPolicyUpsertRequest({ enabled: true }),
					),
					policies.upsertEscalationPolicy(
						ORG,
						USER,
						new IssueEscalationPolicyUpsertRequest({
							rules: [
								new IssueEscalationPolicyRule({
									severity: "high",
									destinationIds: [destId],
								}),
							],
						}),
					),
				],
				{ concurrency: 2 },
			)

			const stored = yield* policies.getEscalationPolicy(ORG)
			assert.strictEqual(stored.enabled, true)
			assert.strictEqual(stored.rules.length, 1)
			assert.strictEqual(stored.rules[0]?.severity, "high")
			assert.deepStrictEqual(stored.rules[0]?.destinationIds, [destId])
		}).pipe(Effect.provide(makeLayer())),
	)

	it.effect("lists issue and recent escalation attempts with org scoping and limits", () =>
		Effect.gen(function* () {
			const policies = yield* ErrorPolicyService
			const database = yield* Database
			const issueId = asIssueId(randomUUID())
			const otherIssueId = asIssueId(randomUUID())
			const timestamp = yield* Clock.currentTimeMillis
			const rows = [
				{ id: asEscalationId(randomUUID()), orgId: ORG, issueId, createdAt: timestamp },
				{ id: asEscalationId(randomUUID()), orgId: ORG, issueId, createdAt: timestamp + 1 },
				{
					id: asEscalationId(randomUUID()),
					orgId: ORG,
					issueId: otherIssueId,
					createdAt: timestamp + 2,
				},
				{
					id: asEscalationId(randomUUID()),
					orgId: OTHER_ORG,
					issueId,
					createdAt: timestamp + 3,
				},
			]
			yield* database.execute((db) =>
				db.run(
					PG.insertInto(IssueEscalations).values(
						Arr.map(rows, (row) => ({
							id: row.id,
							orgId: row.orgId,
							issueId: row.issueId,
							severity: "high" as const,
							source: "manual" as const,
							reason: "severity_set" as const,
							payloadJson: {},
							deliveryResultsJson: [],
							status: "queued" as const,
							attempts: 0,
							dedupeKey: `test:${row.id}`,
							createdAt: row.createdAt,
						})),
					),
				),
			)

			const issueAttempts = yield* policies.listIssueEscalations(ORG, issueId)
			expect(Arr.map(issueAttempts.attempts, (attempt) => attempt.id)).toEqual([
				rows[1]?.id,
				rows[0]?.id,
			])

			const recent = yield* policies.listRecentEscalations(ORG, 2)
			expect(Arr.map(recent.attempts, (attempt) => attempt.id)).toEqual([rows[2]?.id, rows[1]?.id])
		}).pipe(Effect.provide(makeLayer())),
	)
})
