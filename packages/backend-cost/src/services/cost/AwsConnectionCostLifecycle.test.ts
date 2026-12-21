import { assert, describe, it } from "@effect/vitest"
import { ConfigProvider, Effect, Layer, Schema } from "effect"
import { TestClock } from "effect/testing"
import { HttpClient } from "effect/http"
import { AwsAccountId, OrgId, UserId } from "@maple/primitives"
import { EnvTestLive } from "@maple/backend-testing/env-test-support"
import { queryFirstRow, useFreshTestDb, type TestDb } from "@maple/backend-testing/test-pglite"
import { AwsConnectionService } from "@maple/backend-integrations/AwsConnectionService"
import { MAPLE_TEST_OIDC_KEY, makeFakeAws, type FakeAws } from "@maple/backend-integrations/aws/fake-aws"
import { IntegrationCostLifecycleLive } from "./IntegrationCostLifecycleLive"
import { IntegrationSecurityLifecycle } from "@maple/backend-integrations/integration-lifecycle-hooks"

const freshDb = useFreshTestDb()

const baseConfig = {
	PORT: "3472",
	TINYBIRD_HOST: "https://api.tinybird.co",
	TINYBIRD_TOKEN: "test-token",
	MAPLE_AUTH_MODE: "self_hosted",
	MAPLE_ROOT_PASSWORD: "test-root-password",
	MAPLE_DEFAULT_ORG_ID: "default",
	MAPLE_INGEST_KEY_ENCRYPTION_KEY: Buffer.alloc(32, 9).toString("base64"),
	MAPLE_INGEST_KEY_LOOKUP_HMAC_KEY: "maple-test-lookup-secret",
	MAPLE_INGEST_PUBLIC_URL: "https://ingest.test/",
	MAPLE_API_BASE_URL: "https://api.maple.test/",
	MAPLE_AWS_OIDC_SIGNING_KEY: MAPLE_TEST_OIDC_KEY.privateKey,
}

const makeLayer = (testDb: TestDb, aws: FakeAws) =>
	Layer.effect(AwsConnectionService, AwsConnectionService.make).pipe(
		Layer.provide(testDb.layer),
		Layer.provide(IntegrationCostLifecycleLive),
		Layer.provide(IntegrationSecurityLifecycle.noop),
		Layer.provide(EnvTestLive),
		Layer.provide(Layer.succeed(HttpClient.HttpClient, aws.client)),
		Layer.provide(ConfigProvider.layer(ConfigProvider.fromUnknown(baseConfig))),
	)

const orgId = Schema.decodeSync(OrgId)("org_aws_cost_lifecycle")
const userId = Schema.decodeSync(UserId)("user_1")
const account = Schema.decodeSync(AwsAccountId)("123456789012")
const later = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
	TestClock.adjust("10 seconds").pipe(Effect.andThen(effect))

describe("AwsConnectionService + IntegrationCostLifecycleLive", () => {
	it.effect("the cost source follows the connection's writes, without waiting for the sync", () => {
		const testDb = freshDb()
		const aws = makeFakeAws()
		const costSource = (connectionId: string) =>
			Effect.promise(() =>
				queryFirstRow<{ enabled: boolean; org_id: string }>(
					testDb,
					"SELECT enabled, org_id FROM cost_sources WHERE provider = 'aws' AND connection_ref = $1",
					[connectionId],
				),
			)
		return Effect.gen(function* () {
			const service = yield* AwsConnectionService
			const created = yield* service.create(orgId, userId, { accountId: account, modules: [] })
			aws.deploy(account, (yield* service.setup(orgId, created.id)).cloudformationTemplate)
			yield* later(service.check(orgId, created.id))

			yield* service.update(orgId, created.id, { modules: ["cost"] })
			assert.isUndefined(yield* costSource(created.id))

			aws.deploy(account, (yield* service.setup(orgId, created.id)).cloudformationTemplate)
			const granted = yield* later(service.check(orgId, created.id))
			assert.deepStrictEqual(granted.grantedModules, ["cost"])
			assert.deepStrictEqual(yield* costSource(created.id), { enabled: true, org_id: orgId })

			yield* service.update(orgId, created.id, { modules: [] })
			assert.strictEqual((yield* costSource(created.id))?.enabled, false)
			yield* service.update(orgId, created.id, { modules: ["cost"] })
			assert.strictEqual((yield* costSource(created.id))?.enabled, true)

			yield* service.delete(orgId, created.id)
			assert.isUndefined(yield* costSource(created.id))
		}).pipe(Effect.provide(makeLayer(testDb, aws)))
	})
})
