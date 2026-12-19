import { assert, describe, it } from "@effect/vitest"
import { TestClock } from "effect/testing"
import { Duration, Effect, Layer, Schema, Array as Arr, String as Str } from "effect"
import { OrgId, UserId, WorldEntityId, type WorldEntity, type WorldOp } from "@maple/domain/http"
import { useFreshTestDb, executeSql, type TestDb } from "@maple/backend/testing/test-pglite"
import { ServiceMapWorldService } from "./ServiceMapWorldService"

const freshDb = useFreshTestDb()

const ORG = Schema.decodeSync(OrgId)("org_world")
const OTHER_ORG = Schema.decodeSync(OrgId)("org_world_other")
const USER = Schema.decodeSync(UserId)("user_world")
const API = WorldEntityId.make("svc:api")
const DB = WorldEntityId.make("svc:db")

const building = (nodeId: string, x: number): WorldEntity => ({
	_tag: "ServiceBuilding",
	nodeId,
	cell: { x, z: 0 },
	rotation: 0,
	building: null,
})

const put = (id: WorldEntityId, x: number, expectedRevision: number | null = null): WorldOp => ({
	_tag: "Put",
	id,
	entity: building(Str.slice(4)(id), x),
	expectedRevision,
})

const remove = (id: WorldEntityId, expectedRevision: number | null = null): WorldOp => ({
	_tag: "Remove",
	id,
	expectedRevision,
})

const withService = <A, E>(run: (testDb: TestDb) => Effect.Effect<A, E, ServiceMapWorldService>) => {
	const testDb = freshDb()
	return run(testDb).pipe(Effect.provide(ServiceMapWorldService.layer.pipe(Layer.provide(testDb.layer))))
}

const summary = (records: ReadonlyArray<{ readonly id: string; readonly revision: number }>) =>
	Arr.map(records, (record) => `${record.id}@${record.revision}`)

describe("ServiceMapWorldService", () => {
	it.effect("an org with no rows has an empty world", () =>
		Effect.gen(function* () {
			yield* withService(() =>
				Effect.gen(function* () {
					const world = yield* ServiceMapWorldService
					const doc = yield* world.get(ORG)
					assert.strictEqual(doc.schemaVersion, 1)
					assert.deepStrictEqual(doc.entities, [])
				}),
			)

			// expecting a revision of a row that does not exist is a conflict
			yield* withService(() =>
				Effect.gen(function* () {
					const world = yield* ServiceMapWorldService
					const error = yield* world.apply(ORG, USER, [put(API, 1, 3)]).pipe(Effect.flip)
					assert.strictEqual(error._tag, "@maple/http/service-map-world/WorldConflictError")
					if (error._tag === "@maple/http/service-map-world/WorldConflictError") {
						assert.deepStrictEqual(error.current, [])
					}
					assert.deepStrictEqual((yield* world.get(ORG)).entities, [])
				}),
			)

			// a create where a teammate already created conflicts instead of overwriting
			yield* withService(() =>
				Effect.gen(function* () {
					const world = yield* ServiceMapWorldService
					yield* world.apply(ORG, USER, [put(API, 1)])
					const error = yield* world.apply(ORG, USER, [put(API, 7)]).pipe(Effect.flip)
					assert.strictEqual(error._tag, "@maple/http/service-map-world/WorldConflictError")
					if (error._tag === "@maple/http/service-map-world/WorldConflictError") {
						assert.deepStrictEqual(summary(error.current), ["svc:api@1"])
					}
					assert.deepStrictEqual((yield* world.get(ORG)).entities[0]?.entity, building("api", 1))
				}),
			)
		}),
	)

	it.effect("a stale tab cannot overwrite a building after its tombstone was reclaimed", () =>
		withService((testDb) =>
			Effect.gen(function* () {
				const world = yield* ServiceMapWorldService
				yield* world.apply(ORG, USER, [put(API, 1)])
				yield* world.apply(ORG, USER, [remove(API, 1)])
				yield* Effect.promise(() =>
					executeSql(
						testDb,
						`INSERT INTO service_map_world_entities
						(org_id, entity_id, kind, data, revision, created_at, updated_at, updated_by, deleted_at)
					SELECT $1, 'svc:old' || i, 'ServiceBuilding', '{}', 7, now(), now(), NULL, timestamptz '1969-11-01 00:00:00+00'
					FROM generate_series(1, 9999) AS i`,
						[ORG],
					),
				)
				yield* TestClock.adjust(Duration.days(31))
				yield* world.apply(ORG, USER, [put(DB, 5)])
				const recreated = yield* world.apply(ORG, USER, [put(API, 3)])
				const stale = yield* world.apply(ORG, USER, [put(API, 9, 1)]).pipe(Effect.flip)
				assert.strictEqual(stale._tag, "@maple/http/service-map-world/WorldConflictError")
				assert.strictEqual(recreated.put[0]?.revision, 8)
			}),
		),
	)

	it.effect(
		"ids in the reserved lock: namespace are refused and each org sees and edits only its own world",
		() =>
			Effect.gen(function* () {
				yield* withService(() =>
					Effect.gen(function* () {
						const world = yield* ServiceMapWorldService
						const error = yield* world
							.apply(ORG, USER, [remove(WorldEntityId.make("lock:world"))])
							.pipe(Effect.flip)
						assert.strictEqual(error._tag, "@maple/http/service-map-world/WorldInvalidOpsError")
					}),
				)

				yield* withService(() =>
					Effect.gen(function* () {
						const world = yield* ServiceMapWorldService
						yield* world.apply(ORG, USER, [put(API, 1)])
						const other = yield* world.apply(OTHER_ORG, USER, [put(API, 9)])
						assert.deepStrictEqual(summary(other.put), ["svc:api@1"])
						yield* world.apply(OTHER_ORG, USER, [remove(API, 1)])

						const doc = yield* world.get(ORG)
						assert.deepStrictEqual(summary(doc.entities), ["svc:api@1"])
						assert.deepStrictEqual(doc.entities[0]?.entity, building("api", 1))
						assert.deepStrictEqual((yield* world.get(OTHER_ORG)).entities, [])
					}),
				)
			}),
	)
})
