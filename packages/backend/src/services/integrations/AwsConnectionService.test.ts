import { assert, describe, it } from "@effect/vitest"
import { ConfigProvider, Effect, Layer, Schema, Array as Arr, String as Str } from "effect"
import { TestClock } from "effect/testing"
import { HttpClient } from "effect/http"
import { hashIngestKey } from "../../platform/credential-tokens"
import { AwsAccountId, AwsRegion, OrgId, UserId } from "@maple/primitives"
import { Env } from "@maple/backend/platform/Env"
import { useFreshTestDb, executeSql, queryFirstRow, type TestDb } from "@maple/backend/testing/test-pglite"
import { AwsConnectionService, type AwsModuleInfo } from "./AwsConnectionService"
import { CloudSecurityStore } from "../cloud-security/CloudSecurityStore"
import { MAPLE_TEST_OIDC_KEY, makeFakeAws, OTHER_TEST_OIDC_KEY, type FakeAws } from "./aws/fake-aws"

const freshDb = useFreshTestDb()

const API_BASE_URL = "https://api.maple.test"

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
	MAPLE_API_BASE_URL: `${API_BASE_URL}/`,
}

const mapleAws = { MAPLE_AWS_OIDC_SIGNING_KEY: MAPLE_TEST_OIDC_KEY.privateKey }

const makeLayer = (testDb: TestDb, aws: FakeAws, config: Record<string, string> = mapleAws) =>
	Layer.effect(AwsConnectionService, AwsConnectionService.make).pipe(
		Layer.provide(testDb.layer),
		Layer.provide(Env.layer),
		Layer.provide(Layer.succeed(HttpClient.HttpClient, aws.client)),
		Layer.provide(ConfigProvider.layer(ConfigProvider.fromUnknown({ ...baseConfig, ...config }))),
	)

const orgId = Schema.decodeSync(OrgId)("org_aws")
const otherOrgId = Schema.decodeSync(OrgId)("org_other")
const userId = Schema.decodeSync(UserId)("user_1")
const account = Schema.decodeSync(AwsAccountId)("123456789012")

interface SourceRow {
	readonly platform: string
	readonly kind: string
	readonly last_poll_ok_at: string | null
	readonly last_poll_error: string | null
	readonly disconnected_at: string | null
}

const sourceOf = (testDb: TestDb, connectionId: string) =>
	Effect.promise(() =>
		queryFirstRow<SourceRow>(
			testDb,
			`SELECT s.platform, s.kind, s.last_poll_ok_at, s.last_poll_error, s.disconnected_at
			 FROM sources s JOIN aws_connections c ON c.source_id = s.id WHERE c.id = $1`,
			[connectionId],
		),
	)

/** Checks run seconds apart: the service answers a check within 5s of the last with that one. */
const later = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
	TestClock.adjust("10 seconds").pipe(Effect.andThen(effect))

const offeredModules = (status: { readonly modules: ReadonlyArray<AwsModuleInfo> }) =>
	Arr.map(
		Arr.filter(status.modules, (module) => module.available),
		(module) => module.module,
	)

describe("AwsConnectionService", () => {
	it.effect("connects an account once the stack it renders is deployed", () =>
		Effect.gen(function* () {
			{
				const testDb = freshDb()
				const aws = makeFakeAws()
				yield* Effect.gen(function* () {
					const service = yield* AwsConnectionService
					const created = yield* service.create(orgId, userId, { accountId: account, modules: [] })
					assert.strictEqual(created.oidcIssuer, `${API_BASE_URL}/oidc/aws`)
					assert.strictEqual(created.oidcSubject, `aws-connection:${created.id}`)
					assert.match(
						created.roleArn,
						/^arn:aws:iam::123456789012:role\/MapleIntegration-[0-9a-f]{24}$/,
					)
					assert.isNull(created.verifiedAt)

					// Before the stack exists the check explains what to do, and the source stays pending.
					const early = yield* later(service.check(orgId, created.id))
					assert.isNull(early.verifiedAt)
					assert.include(early.lastCheckError ?? "", "Run the setup script")
					const pending = yield* sourceOf(testDb, created.id)
					assert.strictEqual(pending?.platform, "aws")
					assert.isNull(pending?.last_poll_ok_at)
					assert.isNull(pending?.last_poll_error)

					const setup = yield* service.setup(orgId, created.id)
					assert.include(setup.setupScript, setup.stackName)
					aws.deploy(account, setup.cloudformationTemplate)

					const checked = yield* later(service.check(orgId, created.id))
					assert.isNotNull(checked.verifiedAt)
					assert.isNull(checked.lastCheckError)
					assert.strictEqual(checked.templateVersion, 2)
					assert.deepStrictEqual(checked.grantedModules, [])
					assert.isFalse(checked.setupOutdated)
					const healthy = yield* sourceOf(testDb, created.id)
					assert.isNotNull(healthy?.last_poll_ok_at)
					assert.deepStrictEqual(aws.calls.slice(-3).sort(), [
						"AssumeRoleWithWebIdentity",
						"GetRole",
						"ListAttachedRolePolicies",
					])
				}).pipe(Effect.provide(makeLayer(testDb, aws)))
			}
			{
				// never lets one connection's token assume another's role
				const testDb = freshDb()
				const aws = makeFakeAws()
				yield* Effect.gen(function* () {
					const service = yield* AwsConnectionService
					const mine = yield* service.create(orgId, userId, { accountId: account, modules: [] })
					const theirs = yield* service.create(otherOrgId, userId, {
						accountId: account,
						modules: [],
					})
					aws.deploy(account, (yield* service.setup(orgId, mine.id)).cloudformationTemplate)
					// Their role, deployed exactly as rendered except for trusting my subject: the mismatch
					// alone must be what refuses it.
					const template = (yield* service.setup(otherOrgId, theirs.id)).cloudformationTemplate
					assert.include(template, `"${theirs.oidcSubject}"`)
					aws.deploy(
						account,
						Str.replaceAll(`"${theirs.oidcSubject}"`, `"${mine.oidcSubject}"`)(template),
					)
					const checked = yield* later(service.check(otherOrgId, theirs.id))
					assert.isNull(checked.verifiedAt)
					// The same role trusting their own id verifies: nothing else was wrong with it.
					aws.deploy(account, template)
					const verified = yield* later(service.check(otherOrgId, theirs.id))
					assert.isNotNull(verified.verifiedAt)
				}).pipe(Effect.provide(makeLayer(testDb, aws)))
			}
			{
				// keeps a role pending while the account has no OIDC provider for Maple
				const testDb = freshDb()
				const aws = makeFakeAws()
				yield* Effect.gen(function* () {
					const service = yield* AwsConnectionService
					const created = yield* service.create(orgId, userId, { accountId: account, modules: [] })
					const template = (yield* service.setup(orgId, created.id)).cloudformationTemplate
					aws.deploy(account, template, { createsProvider: false })
					const pending = yield* later(service.check(orgId, created.id))
					assert.isNull(pending.verifiedAt)
					assert.include(pending.lastCheckError ?? "", "Run the setup script")
					assert.isNull((yield* sourceOf(testDb, created.id))?.last_poll_error)
					// The console default creates it with the stack; the role verifies once it exists.
					aws.deploy(account, template)
					assert.isNotNull((yield* later(service.check(orgId, created.id))).verifiedAt)
				}).pipe(Effect.provide(makeLayer(testDb, aws)))
			}
			{
				// keeps a role pending while the account's provider lacks Maple's audience
				const testDb = freshDb()
				const aws = makeFakeAws()
				yield* Effect.gen(function* () {
					const service = yield* AwsConnectionService
					const created = yield* service.create(orgId, userId, { accountId: account, modules: [] })
					const template = (yield* service.setup(orgId, created.id)).cloudformationTemplate
					aws.deploy(account, template, { providerAudience: "some-other-client" })
					const pending = yield* later(service.check(orgId, created.id))
					assert.isNull(pending.verifiedAt)
					assert.include(pending.lastCheckError ?? "", "Run the setup script")
				}).pipe(Effect.provide(makeLayer(testDb, aws)))
			}
			{
				// blames Maple, not the customer, when AWS cannot verify Maple's token
				const testDb = freshDb()
				const aws = makeFakeAws(OTHER_TEST_OIDC_KEY.publicKey)
				yield* Effect.gen(function* () {
					const service = yield* AwsConnectionService
					const created = yield* service.create(orgId, userId, { accountId: account, modules: [] })
					const checked = yield* later(service.check(orgId, created.id))
					assert.include(checked.lastCheckError ?? "", "Maple's identity token")
				}).pipe(Effect.provide(makeLayer(testDb, aws)))
			}
			{
				// updates a connection's modules only within its own org
				const testDb = freshDb()
				const aws = makeFakeAws()
				yield* Effect.gen(function* () {
					const service = yield* AwsConnectionService
					const created = yield* service.create(orgId, userId, { accountId: account, modules: [] })
					const unchanged = yield* service.update(orgId, created.id, {})
					assert.deepStrictEqual(unchanged.modules, [])
					const refused = yield* Effect.flip(
						service.update(orgId, created.id, { modules: ["inventory"] }),
					)
					assert.strictEqual(refused._tag, "@maple/http/errors/IntegrationsValidationError")
					const foreign = yield* Effect.flip(
						service.update(otherOrgId, created.id, { modules: [] }),
					)
					assert.strictEqual(foreign._tag, "@maple/http/errors/IntegrationsNotFoundError")
					const unpatched = yield* Effect.flip(service.update(otherOrgId, created.id, {}))
					assert.strictEqual(unpatched._tag, "@maple/http/errors/IntegrationsNotFoundError")
				}).pipe(Effect.provide(makeLayer(testDb, aws)))
			}
		}),
	)

	it.effect("offers and accepts the security, cost and audit modules for every org", () =>
		Effect.gen(function* () {
			{
				const testDb = freshDb()
				const aws = makeFakeAws()
				yield* Effect.gen(function* () {
					const service = yield* AwsConnectionService
					assert.deepStrictEqual(offeredModules(yield* service.status(orgId)), [
						"security",
						"cost",
						"audit",
					])
					const created = yield* service.create(orgId, userId, {
						accountId: account,
						modules: ["cost"],
					})
					assert.deepStrictEqual(created.modules, ["cost"])
					const cleared = yield* service.update(orgId, created.id, { modules: [] })
					assert.deepStrictEqual(cleared.modules, [])
					const restored = yield* service.update(orgId, created.id, { modules: ["cost"] })
					assert.deepStrictEqual(restored.modules, ["cost"])
					const secured = yield* service.update(orgId, created.id, {
						modules: ["cost", "security"],
					})
					assert.deepStrictEqual(secured.modules, ["security", "cost"])
				}).pipe(Effect.provide(makeLayer(testDb, aws)))
			}
			{
				// the cost source follows the connection's writes, without waiting for the sync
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
				yield* Effect.gen(function* () {
					const service = yield* AwsConnectionService
					const created = yield* service.create(orgId, userId, { accountId: account, modules: [] })
					aws.deploy(account, (yield* service.setup(orgId, created.id)).cloudformationTemplate)
					yield* later(service.check(orgId, created.id))

					// Asked for, but the deployed role does not grant it yet: no source to wait on.
					yield* service.update(orgId, created.id, { modules: ["cost"] })
					assert.isUndefined(yield* costSource(created.id))

					// The setup run again grants it: the check that sees the grant makes the source.
					aws.deploy(account, (yield* service.setup(orgId, created.id)).cloudformationTemplate)
					const granted = yield* later(service.check(orgId, created.id))
					assert.deepStrictEqual(granted.grantedModules, ["cost"])
					assert.deepStrictEqual(yield* costSource(created.id), { enabled: true, org_id: orgId })

					// Turned off it pauses, kept for its history; turned back on it resumes.
					yield* service.update(orgId, created.id, { modules: [] })
					assert.strictEqual((yield* costSource(created.id))?.enabled, false)
					yield* service.update(orgId, created.id, { modules: ["cost"] })
					assert.strictEqual((yield* costSource(created.id))?.enabled, true)

					yield* service.delete(orgId, created.id)
					assert.isUndefined(yield* costSource(created.id))
				}).pipe(Effect.provide(makeLayer(testDb, aws)))
			}
		}),
	)

	it.effect("streams metrics with a secret only this connection's row can verify", () => {
		const testDb = freshDb()
		const aws = makeFakeAws()
		const regions = Arr.map(["us-east-1", "eu-central-1"], (region) =>
			Schema.decodeSync(AwsRegion)(region),
		)
		const streamSecretHash = (id: string) =>
			Effect.promise(() =>
				queryFirstRow<{ stream_secret_hash: string | null }>(
					testDb,
					"SELECT stream_secret_hash FROM aws_connections WHERE id = $1",
					[id],
				),
			).pipe(Effect.map((row) => row?.stream_secret_hash))
		const accessKeyOf = (script: string) => /AccessKey=(maple_aws_[\w-]+)/u.exec(script)?.[1]
		return Effect.gen(function* () {
			const service = yield* AwsConnectionService
			const created = yield* service.create(orgId, userId, {
				accountId: account,
				modules: [],
				metricStream: { regions, namespaces: ["AWS/ECS", "AWS/ApplicationELB"] },
			})
			// The stream's first delivery is due from when it was asked for.
			assert.strictEqual(created.metricStreamChangedAt, created.createdAt)
			const setup = yield* service.setup(orgId, created.id)
			const accessKey = accessKeyOf(setup.setupScript)
			assert.isDefined(accessKey)
			assert.strictEqual(
				yield* streamSecretHash(created.id),
				hashIngestKey(accessKey, "maple-test-lookup-secret"),
			)
			assert.include(setup.setupScript, "for region in us-east-1 eu-central-1; do")

			const template = JSON.parse(setup.metricsCloudformationTemplate ?? "{}")
			assert.deepStrictEqual(template.Resources.MetricStream.Properties.IncludeFilters, [
				{ Namespace: "AWS/ECS" },
				{ Namespace: "AWS/ApplicationELB" },
			])
			assert.strictEqual(template.Resources.MetricStream.Properties.OutputFormat, "opentelemetry1.0")
			const endpoint =
				template.Resources.DeliveryStream.Properties.HttpEndpointDestinationConfiguration
					.EndpointConfiguration
			assert.strictEqual(endpoint.Url, `https://ingest.test/v1/firehose/aws/${created.id}`)
			// The secret is a parameter the script passes, never part of the template.
			assert.deepStrictEqual(endpoint.AccessKey, { Ref: "AccessKey" })
			assert.isTrue(template.Parameters.AccessKey.NoEcho)
			assert.notInclude(setup.metricsCloudformationTemplate ?? "", accessKey)

			// Turning the stream off leaves a setup that only removes its stacks.
			const off = yield* service.update(orgId, created.id, { metricStream: null })
			assert.isNull(off.metricStream)
			assert.isNull(off.metricStreamChangedAt)
			const removed = yield* service.setup(orgId, created.id)
			assert.isNull(removed.metricsStackName)
			assert.isUndefined(accessKeyOf(removed.setupScript))
			assert.include(removed.setupScript, "describe-regions")
			// The old secret stops matching; turning the stream back on deploys a new one.
			assert.isNull(yield* streamSecretHash(created.id))
			yield* TestClock.adjust("1 hour")
			const back = yield* service.update(orgId, created.id, {
				metricStream: { regions, namespaces: ["AWS/ECS"] },
			})
			assert.strictEqual(back.metricStreamChangedAt, created.createdAt + 3_600_000)
			const again = accessKeyOf((yield* service.setup(orgId, created.id)).setupScript)
			assert.isDefined(again)
			assert.notStrictEqual(again, accessKey)
			assert.strictEqual(
				yield* streamSecretHash(created.id),
				hashIngestKey(again, "maple-test-lookup-secret"),
			)
		}).pipe(Effect.provide(makeLayer(testDb, aws)))
	})

	it.effect("refuses a stored stream secret that is not in the v2 envelope", () =>
		Effect.gen(function* () {
			{
				const testDb = freshDb()
				const aws = makeFakeAws()
				const region = Schema.decodeSync(AwsRegion)("us-east-1")
				yield* Effect.gen(function* () {
					const service = yield* AwsConnectionService
					const created = yield* service.create(orgId, userId, {
						accountId: account,
						modules: [],
						metricStream: { regions: [region], namespaces: ["AWS/Lambda"] },
					})
					const stored = {
						ciphertext: Buffer.from("old").toString("base64"),
						iv: Buffer.alloc(12, 1).toString("base64"),
						tag: Buffer.alloc(16, 2).toString("base64"),
					}
					yield* Effect.promise(() =>
						executeSql(
							testDb,
							`UPDATE aws_connections SET stream_secret_ciphertext = $1, stream_secret_iv = $2,
					 stream_secret_tag = $3 WHERE id = $4`,
							[stored.ciphertext, stored.iv, stored.tag, created.id],
						),
					)
					const error = yield* service.setup(orgId, created.id).pipe(Effect.flip)
					assert.strictEqual(error.message, "Failed to decrypt the AWS stream secret")
				}).pipe(Effect.provide(makeLayer(testDb, aws)))
			}
			{
				// mints a stream secret once for a connection made before streams
				const testDb = freshDb()
				const aws = makeFakeAws()
				const region = Schema.decodeSync(AwsRegion)("us-east-1")
				yield* Effect.gen(function* () {
					const service = yield* AwsConnectionService
					const created = yield* service.create(orgId, userId, { accountId: account, modules: [] })
					yield* Effect.promise(() =>
						executeSql(
							testDb,
							`UPDATE aws_connections SET stream_secret_ciphertext = NULL, stream_secret_iv = NULL,
					 stream_secret_tag = NULL, stream_secret_hash = NULL WHERE id = $1`,
							[created.id],
						),
					)
					yield* service.update(orgId, created.id, {
						metricStream: { regions: [region], namespaces: ["AWS/Lambda"] },
					})
					const first = yield* service.setup(orgId, created.id)
					const again = yield* service.setup(orgId, created.id)
					const keyOf = (script: string) => /AccessKey=(maple_aws_[\w-]+)/u.exec(script)?.[1]
					assert.isDefined(keyOf(first.setupScript))
					assert.strictEqual(keyOf(again.setupScript), keyOf(first.setupScript))
				}).pipe(Effect.provide(makeLayer(testDb, aws)))
			}
			{
				// a Security scan stack is up to date, and covers the audit log once that is asked for
				const testDb = freshDb()
				const aws = makeFakeAws()
				yield* Effect.gen(function* () {
					const service = yield* AwsConnectionService
					const created = yield* service.create(orgId, userId, {
						accountId: account,
						modules: ["security"],
					})
					aws.deploy(account, (yield* service.setup(orgId, created.id)).cloudformationTemplate)
					const checked = yield* later(service.check(orgId, created.id))
					// The attached policies are recorded as they are: nothing implied reads as stale.
					assert.deepStrictEqual(checked.grantedModules, ["security"])
					assert.isFalse(checked.setupOutdated)
					aws.deploy(account, (yield* service.setup(orgId, created.id)).cloudformationTemplate)
					assert.isFalse((yield* later(service.check(orgId, created.id))).setupOutdated)

					// Asking for the audit log too: SecurityAudit already allows CloudTrail, so the check passes.
					const asked = yield* service.update(orgId, created.id, { modules: ["security", "audit"] })
					assert.isFalse(asked.setupOutdated)
					const both = yield* later(service.check(orgId, created.id))
					assert.isNull(both.lastCheckError)
					assert.isFalse(both.setupOutdated)
					// Turning Security scan off leaves its policy attached until the stack is updated.
					assert.isTrue(
						(yield* service.update(orgId, created.id, { modules: ["audit"] })).setupOutdated,
					)
				}).pipe(Effect.provide(makeLayer(testDb, aws)))
			}
			{
				// hands each security connection its own events key, the same on every setup
				const testDb = freshDb()
				const aws = makeFakeAws()
				const eventsKeyOf = (script: string) => /"EventsKey=(maple_awsev_[\w-]+)"/u.exec(script)?.[1]
				yield* Effect.gen(function* () {
					const service = yield* AwsConnectionService
					const mine = yield* service.create(orgId, userId, {
						accountId: account,
						modules: ["security"],
					})
					const theirs = yield* service.create(otherOrgId, userId, {
						accountId: account,
						modules: ["security"],
					})
					const first = yield* service.setup(orgId, mine.id)
					const again = yield* service.setup(orgId, mine.id)
					const other = yield* service.setup(otherOrgId, theirs.id)
					assert.isTrue(first.containsEventsKey)
					assert.isDefined(eventsKeyOf(first.setupScript))
					assert.strictEqual(eventsKeyOf(again.setupScript), eventsKeyOf(first.setupScript))
					assert.notStrictEqual(eventsKeyOf(other.setupScript), eventsKeyOf(first.setupScript))
					// Without the module the setup carries no events key at all.
					yield* service.update(orgId, mine.id, { modules: ["cost"] })
					const costOnly = yield* service.setup(orgId, mine.id)
					assert.isFalse(costOnly.containsEventsKey)
					assert.isUndefined(eventsKeyOf(costOnly.setupScript))
				}).pipe(Effect.provide(makeLayer(testDb, aws)))
			}
		}),
	)

	it.effect("rotates a connection's events key only within its own org", () =>
		Effect.gen(function* () {
			{
				const testDb = freshDb()
				const aws = makeFakeAws()
				const eventsKeyOf = (script: string) => /"EventsKey=(maple_awsev_[\w-]+)"/u.exec(script)?.[1]
				yield* Effect.gen(function* () {
					const service = yield* AwsConnectionService
					const created = yield* service.create(orgId, userId, {
						accountId: account,
						modules: ["security"],
					})
					const before = eventsKeyOf((yield* service.setup(orgId, created.id)).setupScript)
					const foreign = yield* Effect.flip(service.rotateEventsKey(otherOrgId, created.id))
					assert.strictEqual(foreign._tag, "@maple/http/errors/IntegrationsNotFoundError")
					assert.strictEqual(
						eventsKeyOf((yield* service.setup(orgId, created.id)).setupScript),
						before,
					)
					const rotated = yield* service.rotateEventsKey(orgId, created.id)
					assert.strictEqual(rotated.id, created.id)
					const after = eventsKeyOf((yield* service.setup(orgId, created.id)).setupScript)
					assert.isDefined(after)
					assert.notStrictEqual(after, before)
				}).pipe(Effect.provide(makeLayer(testDb, aws)))
			}
			{
				// is unavailable without a usable OIDC signing key
				const testDb = freshDb()
				const aws = makeFakeAws()
				yield* Effect.gen(function* () {
					const service = yield* AwsConnectionService
					assert.isFalse((yield* service.status(orgId)).available)
					const error = yield* Effect.flip(
						service.create(orgId, userId, { accountId: account, modules: [] }),
					)
					assert.strictEqual(error._tag, "@maple/http/errors/AwsIntegrationUnavailableError")
					assert.deepStrictEqual(yield* service.checkDue, { due: 0, checked: 0, failures: 0 })
				}).pipe(Effect.provide(makeLayer(testDb, aws, { MAPLE_AWS_OIDC_SIGNING_KEY: "not a key" })))
			}
			{
				// an AWS outage after setup is recorded without failing the source
				const testDb = freshDb()
				const aws = makeFakeAws()
				yield* Effect.gen(function* () {
					const service = yield* AwsConnectionService
					const created = yield* service.create(orgId, userId, { accountId: account, modules: [] })
					aws.deploy(account, (yield* service.setup(orgId, created.id)).cloudformationTemplate)
					yield* later(service.check(orgId, created.id))
					aws.failWith = { status: 400, code: "InvalidParameterValue" }
					const checked = yield* later(service.check(orgId, created.id))
					assert.include(checked.lastCheckError ?? "", "AssumeRole")
					const source = yield* sourceOf(testDb, created.id)
					assert.isNull(source?.last_poll_error)
					assert.isNull(source?.disconnected_at)
				}).pipe(Effect.provide(makeLayer(testDb, aws)))
			}
			{
				// one sweep checks every due connection, past a single batch
				const testDb = freshDb()
				const aws = makeFakeAws()
				yield* Effect.gen(function* () {
					const service = yield* AwsConnectionService
					// More than one batch of 100, each in its own account.
					yield* Effect.forEach(
						Array.from({ length: 101 }, (_, index) => index),
						(index) =>
							service.create(orgId, userId, {
								accountId: Schema.decodeSync(AwsAccountId)(String(100000000000 + index)),
								modules: [],
							}),
						{ concurrency: 10 },
					)
					const sweep = yield* service.checkDue
					assert.deepStrictEqual(sweep, { due: 101, checked: 101, failures: 101 })
					assert.deepStrictEqual(yield* service.checkDue, { due: 0, checked: 0, failures: 0 })
				}).pipe(Effect.provide(makeLayer(testDb, aws)))
			}
			{
				// disabling security clears findings and security states, keeping cloudtrail only if audit stays on
				const testDb = freshDb()
				const aws = makeFakeAws()
				const usEast = Schema.decodeSync(AwsRegion)("us-east-1")
				yield* Effect.gen(function* () {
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
						(yield* store.listFindings(orgId, { status: "active" }, { limit: 10, offset: 0 }))
							.rows,
						[],
					)
				}).pipe(
					Effect.provide([
						makeLayer(testDb, aws),
						CloudSecurityStore.layer.pipe(Layer.provide(testDb.layer)),
					]),
				)
			}
		}),
	)
})
