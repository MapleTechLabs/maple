import { afterEach, assert, describe, it } from "@effect/vitest"
import { COST_SERVICE_LINKS_MAX } from "@maple/domain/cost"
import { CostServiceLinkId, OrgId, UserId } from "@maple/primitives"
import { Array as Arr, Effect, Layer, Schema } from "effect"
import { cleanupTestDbs, createTestDb, executeSql, type TestDb } from "@maple/backend/testing/test-pglite"
import { CostServiceLinksService } from "./CostServiceLinksService"

const trackedDbs: TestDb[] = []
afterEach(() => cleanupTestDbs(trackedDbs))

const orgId = Schema.decodeSync(OrgId)("org_cost_links")
const otherOrgId = Schema.decodeSync(OrgId)("org_cost_links_other")
const userId = Schema.decodeSync(UserId)("user_cost_links")

const withService = <A, E>(testDb: TestDb, effect: Effect.Effect<A, E, CostServiceLinksService>) =>
	effect.pipe(Effect.provide(CostServiceLinksService.layer.pipe(Layer.provide(testDb.layer))))

const refusal = <A, E extends { readonly _tag: string }>(attempt: Effect.Effect<A, E>) =>
	Effect.map(Effect.flip(attempt), (error) => error._tag)

describe("CostServiceLinksService", () => {
	it.effect("moves a value to the service it is linked to last, keeping one link for it", () => {
		const testDb = createTestDb(trackedDbs)
		return withService(
			testDb,
			Effect.gen(function* () {
				const links = yield* CostServiceLinksService
				const first = yield* links.put(
					orgId,
					{ match: "resource", value: "web", serviceName: "storefront" },
					userId,
				)
				const moved = yield* links.put(
					orgId,
					{ match: "resource", value: "web", serviceName: "checkout" },
					userId,
				)
				assert.strictEqual(moved.id, first.id)
				// The same text under another field is another link.
				yield* links.put(orgId, { match: "account", value: "web", serviceName: "platform" }, userId)
				assert.deepStrictEqual(
					Arr.map(yield* links.list(orgId), ({ match, value, serviceName }) => ({
						match,
						value,
						serviceName,
					})),
					[
						{ match: "account", value: "web", serviceName: "platform" },
						{ match: "resource", value: "web", serviceName: "checkout" },
					],
				)
			}),
		)
	})

	it.effect("keeps each org's links to itself", () => {
		const testDb = createTestDb(trackedDbs)
		return withService(
			testDb,
			Effect.gen(function* () {
				const links = yield* CostServiceLinksService
				const theirs = yield* links.put(
					otherOrgId,
					{ match: "resource", value: "web", serviceName: "intruder" },
					userId,
				)
				assert.deepStrictEqual(yield* links.list(orgId), [])
				assert.strictEqual(
					yield* refusal(links.remove(orgId, theirs.id)),
					"@maple/http/errors/CostServiceLinkNotFoundError",
				)
				assert.strictEqual((yield* links.list(otherOrgId)).length, 1)
			}),
		)
	})

	it.effect("removes a link, and refuses one that is gone", () => {
		const testDb = createTestDb(trackedDbs)
		return withService(
			testDb,
			Effect.gen(function* () {
				const links = yield* CostServiceLinksService
				const link = yield* links.put(
					orgId,
					{ match: "cloud_service", value: "Workers", serviceName: "edge" },
					userId,
				)
				assert.strictEqual(yield* links.remove(orgId, link.id), link.id)
				assert.deepStrictEqual(yield* links.list(orgId), [])
				assert.strictEqual(
					yield* refusal(links.remove(orgId, link.id)),
					"@maple/http/errors/CostServiceLinkNotFoundError",
				)
			}),
		)
	})

	it.effect("refuses a new link past the cap, and still moves one the org holds", () => {
		const testDb = createTestDb(trackedDbs)
		return withService(
			testDb,
			Effect.gen(function* () {
				yield* Effect.promise(() =>
					executeSql(
						testDb,
						`INSERT INTO cost_service_links (id, org_id, match, value, service_name, created_at, updated_at, updated_by)
						 SELECT gen_random_uuid()::text, $1, 'resource', 'res_' || n, 'svc', now(), now(), $2
						 FROM generate_series(1, $3) AS n`,
						[orgId, userId, COST_SERVICE_LINKS_MAX],
					),
				)
				const links = yield* CostServiceLinksService
				assert.strictEqual(
					yield* refusal(
						links.put(
							orgId,
							{ match: "resource", value: "one-more", serviceName: "svc" },
							userId,
						),
					),
					"@maple/http/errors/CostServiceLinkLimitError",
				)
				const moved = yield* links.put(
					orgId,
					{ match: "resource", value: "res_1", serviceName: "other" },
					userId,
				)
				assert.strictEqual(moved.serviceName, "other")
				assert.strictEqual(
					Arr.filter(yield* links.list(orgId), (link) => link.serviceName === "other").length,
					1,
				)
				assert.isTrue(Schema.is(CostServiceLinkId)(moved.id))
			}),
		)
	})
})
