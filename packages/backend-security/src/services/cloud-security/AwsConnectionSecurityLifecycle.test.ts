import { assert, describe, it } from "@effect/vitest"
import { Array as Arr, ConfigProvider, Effect, Layer, Schema } from "effect"
import { HttpClient } from "effect/http"
import { AwsAccountId, AwsRegion, OrgId, UserId } from "@maple/primitives"
import { EnvTestLive } from "@maple/backend-testing/env-test-support"
import { useFreshTestDb, type TestDb } from "@maple/backend-testing/test-pglite"
import { AwsConnectionService } from "@maple/backend-integrations/AwsConnectionService"
import { MAPLE_TEST_OIDC_KEY, makeFakeAws, type FakeAws } from "@maple/backend-integrations/aws/fake-aws"
import { CloudSecurityStore } from "./CloudSecurityStore"
import { IntegrationSecurityLifecycleLive } from "./IntegrationSecurityLifecycleLive"
import { IntegrationCostLifecycle } from "@maple/backend-integrations/integration-lifecycle-hooks"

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
		Layer.provide(IntegrationSecurityLifecycleLive),
		Layer.provide(IntegrationCostLifecycle.noop),
		Layer.provide(EnvTestLive),
		Layer.provide(Layer.succeed(HttpClient.HttpClient, aws.client)),
		Layer.provide(ConfigProvider.layer(ConfigProvider.fromUnknown(baseConfig))),
	)

const orgId = Schema.decodeSync(OrgId)("org_aws_sec_lifecycle")
const userId = Schema.decodeSync(UserId)("user_1")
const account = Schema.decodeSync(AwsAccountId)("123456789012")

describe("AwsConnectionService + IntegrationSecurityLifecycleLive", () => {
	it.effect(
		"disabling security clears findings and security states, keeping cloudtrail only if audit stays on",
		() => {
			const testDb = freshDb()
			const aws = makeFakeAws()
			const usEast = Schema.decodeSync(AwsRegion)("us-east-1")
			return Effect.gen(function* () {
				const service = yield* AwsConnectionService
				const store = yield* CloudSecurityStore
				const withAudit = yield* service.create(orgId, userId, {
					accountId: account,
					modules: ["security", "audit"],
				})
				const withoutAudit = yield* service.create(orgId, userId, {
					accountId: Schema.decodeSync(AwsAccountId)("222222222222"),
					modules: ["security", "audit"],
				})
				for (const conn of [withAudit, withoutAudit]) {
					yield* store.upsertFindings(
						[
							{
								orgId,
								provider: "aws",
								connectionId: conn.id,
								accountId: conn.accountId,
								region: usEast,
								source: "guardduty",
								findingId: `f-${conn.accountId}`,
								type: "UnauthorizedAccess:EC2/SSHBruteForce",
								title: "SSH brute force",
								description: null,
								severity: "high",
								status: "active",
								resourceType: "Instance",
								resourceId: "i-1",
								resourceName: null,
								occurrences: 1,
								firstSeenAt: 1,
								lastSeenAt: 1,
								providerUpdatedAt: 1,
								detail: null,
							},
						],
						1,
					)
					yield* store.recordServiceState({
						orgId,
						provider: "aws",
						connectionId: conn.id,
						region: usEast,
						source: "guardduty",
						state: "enabled",
						cursorAt: null,
						windowMs: null,
						lastError: null,
						checkedAt: 1,
					})
					yield* store.recordServiceState({
						orgId,
						provider: "aws",
						connectionId: conn.id,
						region: usEast,
						source: "cloudtrail",
						state: "enabled",
						cursorAt: 10,
						windowMs: null,
						lastError: null,
						checkedAt: 1,
					})
				}
				yield* service.update(orgId, withAudit.id, { modules: ["audit"] })
				yield* service.update(orgId, withoutAudit.id, { modules: [] })
				assert.deepStrictEqual(
					Arr.map(yield* store.serviceStates(orgId, withAudit.id), (row) => row.source),
					["cloudtrail"],
				)
				assert.deepStrictEqual(yield* store.serviceStates(orgId, withoutAudit.id), [])
				assert.deepStrictEqual(
					(yield* store.listFindings(orgId, { status: "active" }, { limit: 10, offset: 0 })).rows,
					[],
				)
			}).pipe(
				Effect.provide([
					makeLayer(testDb, aws),
					CloudSecurityStore.layer.pipe(Layer.provide(testDb.layer)),
				]),
			)
		},
	)
})
