import * as Retry from "@distilled.cloud/aws/Retry"
import { assert, it } from "@effect/vitest"
import { ConfigProvider, Effect, Layer, Number as Num, Schema, Array as Arr } from "effect"
import { HttpClient } from "effect/http"
import { AwsAccountId, type AwsModule, OrgId, UserId } from "@maple/primitives"
import { EnvTestLive } from "@maple/backend-testing/env-test-support"
import { OrganizationFeatureFlagsService } from "@maple/backend-core/org/OrganizationFeatureFlagsService"
import { useFreshTestDb, executeSql } from "@maple/backend-testing/test-pglite"
import { AwsConnectionService } from "@maple/backend-integrations/AwsConnectionService"
import { MAPLE_TEST_OIDC_KEY, makeFakeAws } from "@maple/backend-integrations/aws/fake-aws"
import type { CostPullSource } from "../../CostProvider"
import { AwsCostProvider } from "./AwsCostProvider"
import { FIXTURE_ITEMS, FIXTURE_WINDOW } from "./cost-fixture"
import { makeFakeCostExplorer } from "./fake-cost-explorer"
import {
	IntegrationCostLifecycle,
	IntegrationSecurityLifecycle,
} from "@maple/backend-integrations/integration-lifecycle-hooks"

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
}

const mapleAws = { MAPLE_AWS_OIDC_SIGNING_KEY: MAPLE_TEST_OIDC_KEY.privateKey }

const orgId = Schema.decodeSync(OrgId)("org_cost")
const otherOrgId = Schema.decodeSync(OrgId)("org_other")
const userId = Schema.decodeSync(UserId)("user_1")
const account = Schema.decodeSync(AwsAccountId)("000000000000")

/** A fake STS and IAM, with a Cost Explorer for the fixture account in front of it. */
const makeWorld = (config: Record<string, string> = mapleAws) => {
	const testDb = freshDb()
	const aws = makeFakeAws()
	const costExplorer = makeFakeCostExplorer(aws.client, FIXTURE_ITEMS)
	const layer = Layer.mergeAll(
		Layer.effect(AwsCostProvider, AwsCostProvider.make),
		Layer.effect(AwsConnectionService, AwsConnectionService.make),
	).pipe(
		Layer.provide(OrganizationFeatureFlagsService.allEnabled),
		Layer.provide(testDb.layer),
		Layer.provide(IntegrationCostLifecycle.noop),
		Layer.provide(IntegrationSecurityLifecycle.noop),
		Layer.provide(EnvTestLive),
		Layer.provide(Layer.succeed(HttpClient.HttpClient, costExplorer.client)),
		Layer.provide(ConfigProvider.layer(ConfigProvider.fromUnknown({ ...baseConfig, ...config }))),
	)
	return { aws, costExplorer, layer, testDb }
}

type World = ReturnType<typeof makeWorld>

/** What a role check would record as granted on the connection. */
const setGranted = (world: World, connectionId: string, granted: ReadonlyArray<AwsModule> | null) =>
	Effect.promise(() =>
		executeSql(world.testDb, "UPDATE aws_connections SET granted_modules = $2::jsonb WHERE id = $1", [
			connectionId,
			granted === null ? null : JSON.stringify(granted),
		]),
	)

interface ConnectOptions {
	/** Runs the customer's stack, which is what creates the role. Defaults to true. */
	readonly deployed?: boolean
	/** What the org asks of the connection. Defaults to cost. */
	readonly modules?: ReadonlyArray<AwsModule>
	/** What the last role check read as granted; null is a role no check has read. Defaults to cost. */
	readonly granted?: ReadonlyArray<AwsModule> | null
}

/** A connection of `orgId` that supplies cost, unless `options` take that away. */
const connect = (world: World, options: ConnectOptions = {}) =>
	Effect.gen(function* () {
		const connections = yield* AwsConnectionService
		const created = yield* connections.create(orgId, userId, {
			accountId: account,
			modules: options.modules ?? ["cost"],
		})
		if (options.deployed !== false) {
			const setup = yield* connections.setup(orgId, created.id)
			world.aws.deploy(account, setup.cloudformationTemplate)
		}
		yield* setGranted(world, created.id, options.granted === undefined ? ["cost"] : options.granted)
		return created
	})

/** A pull without the SDK's backoff sleeps, which never end under the test clock. */
const pull = (source: CostPullSource) =>
	Effect.gen(function* () {
		const provider = yield* AwsCostProvider
		return yield* Retry.none(provider.pull(source, FIXTURE_WINDOW))
	})

it.effect("AwsCostProvider", () =>
	Effect.gen(function* () {
		{
			// pulls a connected account's cost with a session of its role
			const world = makeWorld()
			yield* Effect.gen(function* () {
				const connection = yield* connect(world)
				const pulled = yield* pull({ orgId, connectionRef: connection.id })

				assert.strictEqual(pulled.requests, 4)
				assert.lengthOf(world.costExplorer.requests, 4)
				assert.closeTo(
					Num.sumAll(Arr.map(pulled.rows, (row) => row.billedCost)),
					Num.sumAll(Arr.map(FIXTURE_ITEMS, (item) => item.cost)),
					1e-9,
				)
				assert.isTrue(
					Arr.every(pulled.rows, (row) => row.accountId === account && row.basis === "billed"),
				)
				// One assumption of this connection's role, and no read of the role itself.
				assert.deepStrictEqual(world.aws.assumed, [connection.roleArn])
				assert.deepStrictEqual(world.aws.calls, ["AssumeRoleWithWebIdentity"])
			}).pipe(Effect.provide(world.layer))
		}
		{
			// does not find a connection of another org
			const world = makeWorld()
			yield* Effect.gen(function* () {
				const connection = yield* connect(world)
				const error = yield* Effect.flip(pull({ orgId: otherOrgId, connectionRef: connection.id }))
				assert.strictEqual(error.reason, "auth")
				assert.strictEqual(error.provider, "aws")
				assert.strictEqual(error.requests, 0)
				// Nothing was asked of AWS on the other org's behalf.
				assert.lengthOf(world.aws.assumed, 0)
				assert.lengthOf(world.costExplorer.requests, 0)
			}).pipe(Effect.provide(world.layer))
		}
		{
			// does not find a connection that is gone, or a ref that is no connection id
			const world = makeWorld()
			yield* Effect.gen(function* () {
				const connection = yield* connect(world)
				const connections = yield* AwsConnectionService
				yield* connections.delete(orgId, connection.id)
				const gone = yield* Effect.flip(pull({ orgId, connectionRef: connection.id }))
				const malformed = yield* Effect.flip(pull({ orgId, connectionRef: "not-a-connection" }))
				assert.deepStrictEqual([gone.reason, malformed.reason], ["auth", "auth"])
				assert.lengthOf(world.aws.assumed, 0)
			}).pipe(Effect.provide(world.layer))
		}
		{
			// reports a role that cannot be assumed as an auth failure, before any billed request
			const world = makeWorld()
			yield* Effect.gen(function* () {
				const connection = yield* connect(world, { deployed: false })
				const error = yield* Effect.flip(pull({ orgId, connectionRef: connection.id }))
				assert.strictEqual(error.reason, "auth")
				assert.strictEqual(error.requests, 0)
				assert.deepStrictEqual(world.aws.assumed, [connection.roleArn])
				assert.lengthOf(world.costExplorer.requests, 0)
			}).pipe(Effect.provide(world.layer))
		}
		{
			// reports a throttled STS as rate limited
			const world = makeWorld()
			yield* Effect.gen(function* () {
				const connection = yield* connect(world)
				world.aws.failWith = { status: 400, code: "Throttling" }
				const error = yield* Effect.flip(pull({ orgId, connectionRef: connection.id }))
				assert.strictEqual(error.reason, "rate_limited")
				assert.strictEqual(error.requests, 0)
			}).pipe(Effect.provide(world.layer))
		}
		{
			// reports a role without the cost policy as not ready, counting the refused request
			const world = makeWorld()
			yield* Effect.gen(function* () {
				const connection = yield* connect(world)
				world.costExplorer.failWith = () => "AccessDeniedException"
				const error = yield* Effect.flip(pull({ orgId, connectionRef: connection.id }))
				assert.strictEqual(error.reason, "not_ready")
				assert.strictEqual(error.requests, 1)
			}).pipe(Effect.provide(world.layer))
		}
		{
			// refuses a connection that no longer asks for cost, before asking AWS anything
			const world = makeWorld()
			yield* Effect.gen(function* () {
				// The role still grants cost: only the org's own choice changed.
				const connection = yield* connect(world, { modules: [], granted: ["cost"] })
				const error = yield* Effect.flip(pull({ orgId, connectionRef: connection.id }))
				assert.deepStrictEqual([error.reason, error.requests], ["not_ready", 0])
				assert.lengthOf(world.aws.calls, 0)
				assert.lengthOf(world.costExplorer.requests, 0)
			}).pipe(Effect.provide(world.layer))
		}
		{
			// refuses a connection whose role no longer grants cost, or was never read
			const world = makeWorld()
			yield* Effect.gen(function* () {
				const revoked = yield* connect(world, { granted: [] })
				const lost = yield* Effect.flip(pull({ orgId, connectionRef: revoked.id }))
				yield* setGranted(world, revoked.id, null)
				const unread = yield* Effect.flip(pull({ orgId, connectionRef: revoked.id }))
				assert.deepStrictEqual(
					[lost.reason, lost.requests, unread.reason, unread.requests],
					["not_ready", 0, "not_ready", 0],
				)
				assert.lengthOf(world.aws.calls, 0)
				assert.lengthOf(world.costExplorer.requests, 0)
				// Granted again, the same connection is pulled.
				yield* setGranted(world, revoked.id, ["cost"])
				assert.strictEqual((yield* pull({ orgId, connectionRef: revoked.id })).requests, 4)
			}).pipe(Effect.provide(world.layer))
		}
		{
			// cannot act for any connection without Maple's signing key
			const world = makeWorld({})
			yield* Effect.gen(function* () {
				const error = yield* Effect.flip(
					pull({ orgId, connectionRef: "0190a5f0-0000-7000-8000-000000000000" }),
				)
				assert.strictEqual(error.reason, "auth")
				assert.strictEqual(error.requests, 0)
				assert.lengthOf(world.aws.calls, 0)
			}).pipe(Effect.provide(world.layer))
		}
	}),
)
