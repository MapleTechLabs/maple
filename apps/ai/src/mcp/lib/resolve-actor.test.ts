import { afterEach, assert, describe, it } from "@effect/vitest"
import { Effect, Layer, Schema } from "effect"
import { OrgId, UserId } from "@maple/primitives"
import { cleanupTestDbs, createTestDb, type TestDb } from "@maple/backend/testing/test-pglite"
import { ErrorActorsService } from "@maple/backend/services/errors/ErrorActorsService"
import { resolveActor } from "./resolve-actor"
import type { TenantContext } from "@maple/domain/http"

const asOrgId = Schema.decodeUnknownSync(OrgId)
const asUserId = Schema.decodeUnknownSync(UserId)

const ORG = asOrgId("org_resolve_actor_test")
const USER = asUserId("user_resolve_actor_test")
const createdDbs: TestDb[] = []

afterEach(() => cleanupTestDbs(createdDbs))

const makeLayer = () => ErrorActorsService.layer.pipe(Layer.provide(createTestDb(createdDbs).layer))

const tenantWith = (extra?: Partial<TenantContext>): TenantContext => ({
	orgId: ORG,
	userId: USER,
	roles: [],
	permissions: [],
	authMode: "self_hosted",
	...extra,
})

describe("resolveActor", () => {
	it.effect("never adopts another user's agent by naming the client after it", () =>
		Effect.gen(function* () {
			const actors = yield* ErrorActorsService
			const teammate = asUserId("user_resolve_actor_teammate")
			const theirs = yield* actors.registerAgent(ORG, teammate, { name: "their-bot" })

			const resolved = yield* resolveActor(tenantWith({ mcpClientName: "their-bot" }))
			assert.notStrictEqual(resolved.actorId, theirs.id)
			assert.isFalse(resolved.isAgent)
			const doc = yield* actors.lookupActor(ORG, resolved.actorId)
			assert.strictEqual(doc.userId, USER)

			const own = yield* resolveActor(tenantWith({ userId: teammate, mcpClientName: "their-bot" }))
			assert.strictEqual(own.actorId, theirs.id)
		}).pipe(Effect.provide(makeLayer())),
	)

	// The connector namespace is an identity: a client that could register inside it
	// would author entries indistinguishable from a chat platform's own agent.
	it.effect("refuses a client naming itself inside the connector namespace", () =>
		Effect.gen(function* () {
			const resolved = yield* resolveActor(tenantWith({ mcpClientName: "chat-connector-testchat" }))
			assert.isFalse(resolved.isAgent)
		}).pipe(Effect.provide(makeLayer())),
	)
})
