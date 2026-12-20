import { assert, describe, it } from "@effect/vitest"
import { COST_SERVICE_LINKS_MAX } from "@maple/domain/cost"
import { CostServiceLinkId, OrgId, UserId } from "@maple/primitives"
import { Array as Arr, Effect, Layer, Option, Result, Schema, String as Str } from "effect"
import { useFreshTestDb, executeSql, type TestDb } from "@maple/backend-testing/test-pglite"
import { CostServiceLinksService } from "./CostServiceLinksService"

const freshDb = useFreshTestDb()

const orgId = Schema.decodeSync(OrgId)("org_cost_links")
const otherOrgId = Schema.decodeSync(OrgId)("org_cost_links_other")
const userId = Schema.decodeSync(UserId)("user_cost_links")

const withService = <A, E>(testDb: TestDb, effect: Effect.Effect<A, E, CostServiceLinksService>) =>
	effect.pipe(Effect.provide(CostServiceLinksService.layer.pipe(Layer.provide(testDb.layer))))

const refusal = <A, E extends { readonly _tag: string }>(attempt: Effect.Effect<A, E>) =>
	Effect.map(Effect.flip(attempt), (error) => error._tag)

describe("CostServiceLinksService", () => {
	it.effect("moves a value to the service it is linked to last, keeping one link for it", () =>
		Effect.gen(function* () {
			{
				const testDb = freshDb()
				yield* withService(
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
						yield* links.put(
							orgId,
							{ match: "account", value: "web", serviceName: "platform" },
							userId,
						)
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
			}
			{
				// keeps each org's links to itself
				const testDb = freshDb()
				yield* withService(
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
			}
			{
				// removes a link, and refuses one that is gone
				const testDb = freshDb()
				yield* withService(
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
			}
			{
				// refuses a new link past the cap, and still moves one the org holds
				const testDb = freshDb()
				yield* withService(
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
							Arr.filter(yield* links.list(orgId), (link) => link.serviceName === "other")
								.length,
							1,
						)
						assert.isTrue(Schema.is(CostServiceLinkId)(moved.id))
					}),
				)
			}
		}),
	)
	it.effect("refuses a link that would take the org's links past their byte budget in a read", () => {
		const testDb = freshDb()
		return withService(
			testDb,
			Effect.gen(function* () {
				// 290 links of 300-byte values and 20-byte names: about 93 KiB, just under the 96 KiB budget.
				yield* Effect.promise(() =>
					executeSql(
						testDb,
						`INSERT INTO cost_service_links (id, org_id, match, value, service_name, created_at, updated_at, updated_by)
						 SELECT gen_random_uuid()::text, $1, 'resource', rpad('res_' || n, 300, 'x'), rpad('svc_' || n, 20, 'x'), now(), now(), $2
						 FROM generate_series(1, 290) AS n`,
						[orgId, userId],
					),
				)
				const links = yield* CostServiceLinksService
				const long = { match: "resource" as const, serviceName: Str.padEnd(20, "x")("svc_new") }
				// Room for a few more, then none.
				const results = yield* Effect.forEach(
					Arr.makeBy(20, (i) => i),
					(i) =>
						Effect.result(
							links.put(orgId, { ...long, value: Str.padEnd(300, "x")(`new_${i}`) }, userId),
						),
				)
				const refused = Arr.filter(results, Result.isFailure)
				assert.isAbove(refused.length, 0)
				assert.isBelow(refused.length, results.length)
				const firstRefusal = Arr.findFirstIndex(results, Result.isFailure)
				// Once refused, every later one is too: the budget only fills.
				assert.isTrue(
					Arr.every(
						Arr.drop(
							results,
							Option.getOrElse(firstRefusal, () => 0),
						),
						Result.isFailure,
					),
				)
				// Moving a held value to another service still works at the budget.
				const moved = yield* links.put(
					orgId,
					{ match: "resource", value: Str.padEnd(300, "x")("res_1"), serviceName: "other" },
					userId,
				)
				assert.strictEqual(moved.serviceName, "other")
			}),
		)
	})
})
