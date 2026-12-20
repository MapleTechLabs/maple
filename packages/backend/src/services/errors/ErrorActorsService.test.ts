import { afterEach, assert, describe, it } from "@effect/vitest"
import { Effect, Layer, Schema } from "effect"

import { ActorId, OrgId, UserId } from "@maple/primitives"
import { Database } from "@maple/backend/platform/DatabaseLive"
import { cleanupTestDbs, createTestDb, type TestDb } from "@maple/backend/testing/test-pglite"
import { ErrorActorsService } from "./ErrorActorsService"

// Compile-time guard: adding warehouse, cache, Env, notifications, or any other
// requirement to the narrow actor layer makes this assignment fail.
const databaseOnlyLayer: Layer.Layer<ErrorActorsService, never, Database> = ErrorActorsService.layer

const asOrgId = Schema.decodeUnknownSync(OrgId)
const asUserId = Schema.decodeUnknownSync(UserId)
const asActorId = Schema.decodeUnknownSync(ActorId)

const ORG = asOrgId("org_error_actors_service_test")
const USER = asUserId("user_error_actors_service_test")
const createdDbs: TestDb[] = []

afterEach(() => cleanupTestDbs(createdDbs))

const makeLayer = () => {
	const database = createTestDb(createdDbs).layer
	return databaseOnlyLayer.pipe(Layer.provide(database))
}

describe("ErrorActorsService", () => {
	it.effect("preserves duplicate-name and missing-actor errors", () =>
		Effect.gen(function* () {
			const actors = yield* ErrorActorsService
			yield* actors.registerAgent(ORG, USER, { name: "same-name" })

			const duplicate = yield* Effect.flip(actors.registerAgent(ORG, USER, { name: "same-name" }))
			assert.strictEqual(duplicate._tag, "@maple/http/errors/ErrorValidationError")

			const missing = yield* Effect.flip(
				actors.lookupActor(ORG, asActorId("00000000-0000-4000-8000-000000000000")),
			)
			assert.strictEqual(missing._tag, "@maple/http/errors/ActorNotFoundError")
		}).pipe(Effect.provide(makeLayer())),
	)
})
