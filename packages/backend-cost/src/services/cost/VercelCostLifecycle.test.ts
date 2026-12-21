import { assert, describe, it } from "@effect/vitest"
import { OrgId } from "@maple/primitives"
import { Effect, Layer, Schema } from "effect"
import { OrgIngestKeysService } from "@maple/backend-core/org/OrgIngestKeysService"
import { VercelIntegrationService } from "@maple/backend-integrations/VercelIntegrationService"
import { queryFirstRow, useFreshTestDb, type TestDb } from "@maple/backend-testing/test-pglite"
import { IntegrationCostLifecycleLive } from "./IntegrationCostLifecycleLive"
import {
	connectFakeVercel,
	fakeVercelDeps,
	makeFakeVercel,
} from "./providers/vercel/fake-vercel-test-support"
import { VercelCostProvider } from "./providers/vercel/VercelCostProvider"
import { VercelCostSourceService } from "./VercelCostSourceService"

const freshDb = useFreshTestDb()

const asOrgId = Schema.decodeSync(OrgId)
const orgId = asOrgId("org_vercel_cost_lifecycle")
const otherOrgId = asOrgId("org_vercel_cost_other")

const makeLayer = (testDb: TestDb) =>
	Layer.mergeAll(
		Layer.effect(VercelIntegrationService, VercelIntegrationService.make),
		Layer.effect(VercelCostSourceService, VercelCostSourceService.make),
	).pipe(
		Layer.provide(IntegrationCostLifecycleLive),
		Layer.provide(OrgIngestKeysService.layer),
		Layer.provide(Layer.effect(VercelCostProvider, VercelCostProvider.make)),
		Layer.provideMerge(fakeVercelDeps(testDb, makeFakeVercel())),
	)

const costSources = (testDb: TestDb, org: OrgId) =>
	Effect.promise(() =>
		queryFirstRow<{ count: number }>(
			testDb,
			"SELECT count(*)::int AS count FROM cost_sources WHERE provider = 'vercel' AND org_id = $1",
			[org],
		),
	).pipe(Effect.map((row) => row?.count))

describe("VercelIntegrationService + IntegrationCostLifecycleLive", () => {
	it.effect("disconnecting removes the org's cost source and leaves other orgs' alone", () => {
		const testDb = freshDb()
		return Effect.gen(function* () {
			const vercel = yield* VercelIntegrationService
			const costs = yield* VercelCostSourceService
			yield* connectFakeVercel({ orgId })
			yield* connectFakeVercel({ orgId: otherOrgId, id: "0190f2b3-0000-7000-8000-0000000000e2" })
			yield* costs.add(orgId, "team_1")
			yield* costs.add(otherOrgId, "team_1")
			assert.strictEqual(yield* costSources(testDb, orgId), 1)

			assert.isTrue((yield* vercel.disconnect(orgId)).disconnected)

			assert.strictEqual(yield* costSources(testDb, orgId), 0)
			assert.strictEqual(yield* costSources(testDb, otherOrgId), 1)
		}).pipe(Effect.provide(makeLayer(testDb)))
	})
})
