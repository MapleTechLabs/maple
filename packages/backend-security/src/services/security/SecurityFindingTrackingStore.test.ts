import { assert, it } from "@effect/vitest"
import { DEFAULT_SECURITY_DUE_DAYS } from "@maple/domain/http"
import { AlertDestinationId, OrgId, UserId } from "@maple/primitives"
import { Effect, Layer, Option, Schema } from "effect"
import { useFreshTestDb } from "@maple/backend-testing/test-pglite"
import { ErrorActorsService } from "@maple/backend-errors/ErrorActorsService"
import { SecurityFindingTrackingStore, trackingKey } from "./SecurityFindingTrackingStore"

const freshDb = useFreshTestDb()

const orgA = Schema.decodeSync(OrgId)("org_a")
const orgB = Schema.decodeSync(OrgId)("org_b")
const user = Schema.decodeSync(UserId)("user_a")
const ref = { source: "cloud", findingKey: "conn:us-east-1:guardduty:f-1" } as const

const run = <A, E>(body: Effect.Effect<A, E, SecurityFindingTrackingStore | ErrorActorsService>) =>
	body.pipe(
		Effect.provide(
			Layer.mergeAll(SecurityFindingTrackingStore.layer, ErrorActorsService.layer).pipe(
				Layer.provide(freshDb().layer),
			),
		),
	)

it.effect("SecurityFindingTrackingStore", () =>
	Effect.gen(function* () {
		// creates a row on first write and keeps fields a later write leaves out
		yield* run(
			Effect.gen(function* () {
				const store = yield* SecurityFindingTrackingStore
				const actors = yield* ErrorActorsService
				const actor = yield* actors.ensureUserActor(orgA, user)
				yield* store.patch(orgA, ref, { ownerActorId: actor.id }, user)
				const saved = yield* store.patch(orgA, ref, { dueAt: 5_000 }, user)
				assert.strictEqual(saved.row.ownerActorId, actor.id)
				assert.strictEqual(saved.ownerUserId, user)
				assert.strictEqual(saved.row.dueAt, 5_000)

				const cleared = yield* store.patch(orgA, ref, { ownerActorId: null, dueAt: null }, user)
				assert.isNull(cleared.row.ownerActorId)
				assert.isNull(cleared.row.dueAt)
			}),
		)

		// keeps each org's findings apart
		yield* run(
			Effect.gen(function* () {
				const store = yield* SecurityFindingTrackingStore
				yield* store.patch(orgA, ref, { dueAt: 1 }, user)
				yield* store.patch(orgB, ref, { dueAt: 2 }, user)
				const a = yield* store.listTracked(orgA)
				const b = yield* store.listTracked(orgB)
				assert.strictEqual(a.size, 1)
				assert.strictEqual(a.get(trackingKey(ref))?.row.dueAt, 1)
				assert.strictEqual(b.get(trackingKey(ref))?.row.dueAt, 2)
			}),
		)

		// reads the default policy until one is saved, and keeps the Linear team apart
		yield* run(
			Effect.gen(function* () {
				const store = yield* SecurityFindingTrackingStore
				assert.isUndefined(yield* store.policy(orgA))
				const days = { ...DEFAULT_SECURITY_DUE_DAYS, critical: 2 }
				yield* store.rememberLinearTeam(orgA, "team-1", user)
				const saved = yield* store.putPolicy(orgA, { dueDays: days, overdueDestinationIds: [] }, user)
				assert.deepStrictEqual(Option.getOrThrow(saved).dueDays, days)
				const row = yield* store.policy(orgA)
				assert.strictEqual(row?.linearTeamId, "team-1")
				assert.strictEqual(row?.criticalDays, 2)
				assert.deepStrictEqual(yield* store.policiesWithOverdueDestinations, [])
			}),
		)

		// only names destinations the org owns
		yield* run(
			Effect.gen(function* () {
				const store = yield* SecurityFindingTrackingStore
				const other = Schema.decodeSync(AlertDestinationId)("00000000-0000-4000-8000-000000000001")
				const refused = yield* store.putPolicy(
					orgA,
					{ dueDays: DEFAULT_SECURITY_DUE_DAYS, overdueDestinationIds: [other] },
					user,
				)
				assert.isTrue(Option.isNone(refused))
				assert.isUndefined(yield* store.policy(orgA))
			}),
		)
	}),
)
