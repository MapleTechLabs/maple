import { assert, it } from "@effect/vitest"
import type { AuditTrailEvent } from "@maple/domain/audit-trail"
import { AuditTrailPersistenceError, OrgId, UserId } from "@maple/domain/http"
import { Array as Arr, Effect, Layer, Schema } from "effect"

import { useFreshTestDb, queryFirstRow, type TestDb } from "@maple/backend-testing/test-pglite"
import { AuditTrailService } from "@maple/backend-core/audit-trail/AuditTrailService"
import { FleetAuditService } from "./FleetAuditService"
import { FleetConnectionService } from "./FleetConnectionService"
import { type FakeFleet, type FakeFleetActivity, fakeFleetDeps, makeFakeFleet } from "./fleet/fake-fleet"

const freshDb = useFreshTestDb()

const ORG = Schema.decodeSync(OrgId)("org_fleet")
const USER = Schema.decodeSync(UserId)("user_fleet")

interface Trail {
	readonly written: Array<{ readonly orgId: string; readonly event: AuditTrailEvent }>
	failing: boolean
}

const fakeTrail = (trail: Trail) =>
	Layer.succeed(AuditTrailService, {
		write: (orgId, events) =>
			trail.failing
				? Effect.fail(new AuditTrailPersistenceError({ message: "warehouse down" }))
				: Effect.sync(() => {
						trail.written.push(...Arr.map(events, (event) => ({ orgId, event })))
					}),
		list: () => Effect.die("unused"),
		count: () => Effect.die("unused"),
		providerStats: () => Effect.die("unused"),
	})

const run = <A, E>(
	testDb: TestDb,
	world: FakeFleet,
	trail: Trail,
	effect: Effect.Effect<A, E, FleetAuditService | FleetConnectionService>,
) => {
	const deps = fakeFleetDeps(testDb, world)
	return effect.pipe(
		Effect.provide([
			Layer.effect(FleetAuditService, FleetAuditService.make).pipe(
				Layer.provide(Layer.merge(deps, fakeTrail(trail))),
			),
			Layer.effect(FleetConnectionService, FleetConnectionService.make).pipe(Layer.provide(deps)),
		]),
	)
}

const activityAt = (id: number, type = "edited_agent_options"): FakeFleetActivity => ({
	id,
	created_at: "2026-11-19T10:00:00Z",
	type,
	actor_id: 3,
	actor_full_name: "Jane Admin",
	actor_email: "jane@acme.test",
})

const connect = FleetConnectionService.use((service) =>
	service.connect(ORG, USER, { url: "https://fleet.example.com", token: "fleet-api-token-0123456789" }),
)
/** One tick of the org's only server. */
const poll = (testDb: TestDb) =>
	Effect.gen(function* () {
		const connection = yield* Effect.promise(() =>
			queryFirstRow<{ readonly id: string }>(
				testDb,
				"SELECT id FROM fleet_connections WHERE org_id = 'org_fleet'",
			),
		)
		return yield* FleetAuditService.use((service) => service.pollConnectionById(connection?.id ?? ""))
	})

interface Row {
	readonly activity_cursor: number | null
	readonly last_error: string | null
	readonly auth_failed_at: string | null
	readonly last_success_at: string | null
}

const row = (testDb: TestDb) =>
	Effect.promise(() =>
		queryFirstRow<Row>(
			testDb,
			"SELECT activity_cursor, last_error, auth_failed_at, last_success_at FROM fleet_connections WHERE org_id = 'org_fleet'",
		),
	)

it.effect("FleetAuditService", () =>
	Effect.gen(function* () {
		{
			// stops polling a server that rejects the token until a new one is saved
			const testDb = freshDb()
			const world = makeFakeFleet({ activities: [activityAt(1)] })
			const trail: Trail = { written: [], failing: false }
			yield* run(
				testDb,
				world,
				trail,
				Effect.gen(function* () {
					yield* connect
					world.status = 401
					assert.isNull((yield* poll(testDb)).nextAtMs)
					assert.isNotNull((yield* row(testDb))?.auth_failed_at)

					const calls = world.fake.calls.length
					assert.isNull((yield* poll(testDb)).nextAtMs)
					assert.strictEqual(world.fake.calls.length, calls)

					world.status = null
					yield* connect
					assert.isNotNull((yield* poll(testDb)).nextAtMs)
					assert.strictEqual(trail.written.length, 1)
				}),
			)
		}
		{
			// reads every id between the cursor and the newest page of a server that ignores it
			const testDb = freshDb()
			const world = makeFakeFleet({
				activities: Arr.makeBy(1_200, (index) => activityAt(index + 1)),
				ignoresAfter: true,
			})
			const trail: Trail = { written: [], failing: false }
			yield* run(
				testDb,
				world,
				trail,
				Effect.gen(function* () {
					yield* connect
					// 1 to 500 first, then 1,200 down to 501 over two newest-first pages: none skipped.
					yield* poll(testDb)
					assert.strictEqual(trail.written.length, 1_200)
					const ids = new Set(Arr.map(trail.written, ({ event }) => event.providerEventId))
					assert.strictEqual(ids.size, 1_200)
				}),
			)
		}
		{
			// a backlog past the page cap drains oldest first over the next ticks, holes in the ids or not
			yield* Effect.forEach([1, 3], (step) => {
				const testDb = freshDb()
				const world = makeFakeFleet({
					activities: Arr.makeBy(11_300, (index) => activityAt(index * step + 1)),
					ignoresAfter: true,
				})
				const trail: Trail = { written: [], failing: false }
				const storedIds = () => new Set(Arr.map(trail.written, ({ event }) => event.providerEventId))
				// Every id up to the cursor is stored after each tick: none is ever passed over.
				const tick = Effect.gen(function* () {
					yield* poll(testDb)
					const cursor = (yield* row(testDb))?.activity_cursor ?? 0
					const upToCursor = Arr.filter(world.activities, (activity) => activity.id <= cursor)
					assert.strictEqual(storedIds().size, upToCursor.length)
					return upToCursor.length
				})
				return run(
					testDb,
					world,
					trail,
					Effect.gen(function* () {
						yield* connect
						const first = yield* tick
						const second = yield* tick
						const third = yield* tick
						assert.isAbove(first, 4_500)
						assert.isAbove(second, first + 4_000)
						assert.strictEqual(third, 11_300)
					}),
				)
			})
		}
		{
			// starts the feed over when the org switches to another server
			const testDb = freshDb()
			const world = makeFakeFleet({ activities: [activityAt(1)] })
			const trail: Trail = { written: [], failing: false }
			yield* run(
				testDb,
				world,
				trail,
				Effect.gen(function* () {
					yield* connect
					yield* poll(testDb)
					assert.strictEqual((yield* row(testDb))?.activity_cursor, 1)
					// The same server again keeps its place.
					yield* connect
					assert.strictEqual((yield* row(testDb))?.activity_cursor, 1)
					yield* FleetConnectionService.use((service) =>
						service.connect(ORG, USER, {
							url: "https://devices.example.com",
							token: "fleet-api-token-0123456789",
						}),
					)
					assert.isNull((yield* row(testDb))?.activity_cursor)
				}),
			)
		}
	}),
)
