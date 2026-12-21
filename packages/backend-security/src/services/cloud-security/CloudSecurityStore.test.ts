import { afterEach, assert, describe, it } from "@effect/vitest"
import { DateTime, Array as Arr, ConfigProvider, Effect, Layer, Option, Order, Result, Schema } from "effect"
import { HttpClient } from "effect/http"
import { AwsAccountId, AwsRegion, GcpLocation, GcpProjectId, OrgId, UserId } from "@maple/primitives"
import { EnvTestLive } from "@maple/backend-testing/env-test-support"
import { cleanupTestDbs, createTestDb, useFreshTestDb, type TestDb } from "@maple/backend-testing/test-pglite"
import { AwsConnectionService } from "@maple/backend-integrations/AwsConnectionService"
import { GcpConnectorService } from "@maple/backend-integrations/GcpConnectorService"
import { MAPLE_TEST_OIDC_KEY, makeFakeAws } from "@maple/backend-integrations/aws/fake-aws"
import {
	type AwsFindingWrite,
	COMPLIANCE_BACKFILL_BATCH,
	COMPLIANCE_FINDINGS_LIMIT,
	type CloudFindingWrite,
	CloudSecurityStore,
} from "./CloudSecurityStore"
import { IntegrationSecurityLifecycleLive } from "./IntegrationSecurityLifecycleLive"
import { IntegrationCostLifecycle } from "@maple/backend-integrations/integration-lifecycle-hooks"

const freshDb = useFreshTestDb()
// The test that changes the schema needs a separate database.
const trackedDbs: TestDb[] = []
afterEach(() => cleanupTestDbs(trackedDbs))

const config = {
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
	MAPLE_GCP_SERVICE_ACCOUNT_EMAIL: "collector@maple-prod.iam.gserviceaccount.com",
}

const orgId = Schema.decodeSync(OrgId)("org_sec")
const otherOrgId = Schema.decodeSync(OrgId)("org_other")
const userId = Schema.decodeSync(UserId)("user_1")
const region = Schema.decodeSync(AwsRegion)("us-east-1")

const queryRows = <T>(db: TestDb, sql: string) => db.pglite.query<T>(sql).then((result) => result.rows)

const makeWorld = (testDb = freshDb()) => {
	const layer = Layer.mergeAll(
		CloudSecurityStore.layer,
		Layer.effect(AwsConnectionService, AwsConnectionService.make),
		Layer.effect(GcpConnectorService, GcpConnectorService.make),
	).pipe(
		Layer.provide(IntegrationSecurityLifecycleLive),
		Layer.provide(IntegrationCostLifecycle.noop),
		Layer.provide(testDb.layer),
		Layer.provide(EnvTestLive),
		Layer.provide(Layer.succeed(HttpClient.HttpClient, makeFakeAws().client)),
		Layer.provide(ConfigProvider.layer(ConfigProvider.fromUnknown(config))),
	)
	return { testDb, layer }
}

const connect = (org: OrgId, account: string) =>
	AwsConnectionService.use((connections) =>
		connections.create(org, userId, {
			accountId: Schema.decodeSync(AwsAccountId)(account),
			modules: ["security"],
		}),
	)

const finding = (
	connection: {
		readonly id: AwsFindingWrite["connectionId"]
		readonly accountId: AwsFindingWrite["accountId"]
	},
	org: OrgId,
	overrides: Partial<AwsFindingWrite> = {},
): AwsFindingWrite => ({
	orgId: org,
	provider: "aws" as const,
	connectionId: connection.id,
	accountId: connection.accountId,
	region,
	source: "guardduty",
	findingId: "f-1",
	type: "UnauthorizedAccess:EC2/SSHBruteForce",
	title: "SSH brute force against i-0abc",
	description: null,
	severity: "medium",
	status: "active",
	resourceType: "Instance",
	resourceId: "i-0abc",
	resourceName: null,
	occurrences: 1,
	firstSeenAt: 1_000,
	lastSeenAt: 1_000,
	providerUpdatedAt: 1_000,
	detail: null,
	...overrides,
})

describe("CloudSecurityStore", () => {
	it.effect("keeps a finding at the latest version the service reported", () => {
		const world = makeWorld()
		return Effect.gen(function* () {
			const store = yield* CloudSecurityStore
			const connection = yield* connect(orgId, "111111111111")
			yield* store.upsertFindings([finding(connection, orgId)], 10)
			yield* store.upsertFindings(
				[
					finding(connection, orgId, {
						occurrences: 7,
						lastSeenAt: 5_000,
						providerUpdatedAt: 5_000,
						severity: "high",
					}),
				],
				20,
			)
			const rows = yield* Effect.promise(() =>
				queryRows<{ occurrences: number; severity: string }>(
					world.testDb,
					"SELECT occurrences, severity FROM cloud_security_findings",
				),
			)
			assert.deepStrictEqual(rows, [{ occurrences: 7, severity: "high" }])
		}).pipe(Effect.provide(world.layer))
	})

	it.effect("keeps the cursor when a poll records a state without one", () => {
		const world = makeWorld()
		return Effect.gen(function* () {
			const store = yield* CloudSecurityStore
			const connection = yield* connect(orgId, "111111111111")
			const base = {
				orgId,
				provider: "aws" as const,
				connectionId: connection.id,
				region,
				source: "guardduty" as const,
			}
			yield* store.recordServiceState({
				...base,
				state: "enabled",
				cursorAt: 4_000,
				windowMs: null,
				lastError: null,
				checkedAt: 1,
			})
			yield* store.recordServiceState({
				...base,
				state: "failing",
				cursorAt: null,
				windowMs: null,
				lastError: "throttled",
				checkedAt: 2,
			})
			const [state] = yield* store.serviceStates(orgId, connection.id)
			assert.strictEqual(state?.windowMs, null)
			assert.strictEqual(state?.state, "failing")
			assert.strictEqual(state?.cursorAt, 4_000)
			assert.strictEqual(state?.lastError, "throttled")
		}).pipe(Effect.provide(world.layer))
	})

	it.effect("prunes only the org's findings closed before the cutoff", () => {
		const world = makeWorld()
		return Effect.gen(function* () {
			const store = yield* CloudSecurityStore
			const mine = yield* connect(orgId, "111111111111")
			const theirs = yield* connect(otherOrgId, "222222222222")
			// A finding is stored while open; its closed version then replaces it.
			const open = [
				finding(mine, orgId, { findingId: "old-closed", providerUpdatedAt: 50 }),
				finding(mine, orgId, { findingId: "new-closed", providerUpdatedAt: 50 }),
				finding(theirs, otherOrgId, { findingId: "their-closed", providerUpdatedAt: 50 }),
			]
			yield* store.upsertFindings(
				[...open, finding(mine, orgId, { findingId: "old-active", providerUpdatedAt: 50 })],
				1,
			)
			// Closed at sync 100 (theirs too) and at sync 900: pruning counts from when Maple saw it close.
			yield* store.upsertFindings(
				[
					finding(mine, orgId, {
						findingId: "old-closed",
						status: "resolved",
						providerUpdatedAt: 60,
					}),
					finding(theirs, otherOrgId, {
						findingId: "their-closed",
						status: "resolved",
						providerUpdatedAt: 60,
					}),
				],
				100,
			)
			yield* store.upsertFindings(
				[
					finding(mine, orgId, {
						findingId: "new-closed",
						status: "archived",
						providerUpdatedAt: 60,
					}),
				],
				900,
			)
			assert.strictEqual(yield* store.pruneClosed(orgId, 500), 1)
			const left = yield* Effect.promise(() =>
				queryRows<{ finding_id: string }>(
					world.testDb,
					"SELECT finding_id FROM cloud_security_findings ORDER BY finding_id",
				),
			)
			assert.deepStrictEqual(
				Arr.map(left, (row) => row.finding_id),
				["new-closed", "old-active", "their-closed"],
			)
		}).pipe(Effect.provide(world.layer))
	})

	it.effect("drops a connection's findings and states with the connection", () => {
		const world = makeWorld()
		return Effect.gen(function* () {
			const store = yield* CloudSecurityStore
			const connections = yield* AwsConnectionService
			const connection = yield* connect(orgId, "111111111111")
			yield* store.upsertFindings([finding(connection, orgId)], 1)
			yield* store.recordServiceState({
				orgId,
				provider: "aws" as const,
				connectionId: connection.id,
				region,
				source: "guardduty",
				state: "enabled",
				cursorAt: null,
				windowMs: null,
				lastError: null,
				checkedAt: 1,
			})
			yield* connections.delete(orgId, connection.id)
			assert.deepStrictEqual(yield* store.serviceStates(orgId, connection.id), [])
			const rows = yield* Effect.promise(() =>
				queryRows(world.testDb, "SELECT 1 FROM cloud_security_findings"),
			)
			assert.strictEqual(rows.length, 0)
		}).pipe(Effect.provide(world.layer))
	})

	it.effect(
		"drops an AWS connection's security findings and states when security is disabled, preserving cloudtrail while audit stays on",
		() => {
			const world = makeWorld(createTestDb(trackedDbs))
			return Effect.gen(function* () {
				const store = yield* CloudSecurityStore
				const connections = yield* AwsConnectionService
				const primary = yield* connections.create(orgId, userId, {
					accountId: Schema.decodeSync(AwsAccountId)("111111111111"),
					modules: ["security", "audit"],
				})
				const other = yield* connect(orgId, "222222222222")
				const guarddutyFeed = {
					orgId,
					provider: "aws" as const,
					connectionId: primary.id,
					region,
					source: "guardduty" as const,
				}
				const guarddutyState = {
					...guarddutyFeed,
					state: "enabled" as const,
					cursorAt: null,
					windowMs: null,
					lastError: null,
					checkedAt: 1,
				}
				const cloudtrailState = {
					orgId,
					provider: "aws" as const,
					connectionId: primary.id,
					region,
					source: "cloudtrail" as const,
					state: "enabled" as const,
					cursorAt: 100,
					windowMs: null,
					lastError: null,
					checkedAt: 1,
				}
				yield* store.upsertFindings(
					[
						finding(primary, orgId, { findingId: "primary-1" }),
						finding(other, orgId, { findingId: "other-1" }),
					],
					1,
				)
				assert.isTrue(yield* store.recordServiceState(guarddutyState))
				assert.isTrue(yield* store.recordServiceState(cloudtrailState))

				// Fail the state delete: neither findings deletion nor module update may commit.
				yield* Effect.promise(() =>
					world.testDb.pglite.exec(`
						CREATE FUNCTION reject_aws_state_delete() RETURNS trigger LANGUAGE plpgsql AS $$
						BEGIN RAISE EXCEPTION 'aws state delete failed'; END $$;
						CREATE TRIGGER reject_aws_state_delete BEFORE DELETE ON cloud_security_service_states
						FOR EACH ROW EXECUTE FUNCTION reject_aws_state_delete()
					`),
				)
				const failure = yield* Effect.result(
					connections.update(orgId, primary.id, { modules: ["audit"] }),
				)
				assert.isTrue(Result.isFailure(failure))
				assert.strictEqual(
					(yield* store.listFindings(orgId, { status: "active" }, { limit: 10, offset: 0 })).rows
						.length,
					2,
				)
				yield* Effect.promise(() =>
					world.testDb.pglite.exec(
						"DROP TRIGGER reject_aws_state_delete ON cloud_security_service_states",
					),
				)

				// Disabling security while keeping audit clears findings + security states, keeping cloudtrail.
				yield* connections.update(orgId, primary.id, { modules: ["audit"] })
				assert.deepStrictEqual(
					Arr.map(yield* store.serviceStates(orgId, primary.id), (row) => row.source),
					["cloudtrail"],
				)
				// In-flight security writes against the disabled connection are rejected, while other connections
				// and CloudTrail (audit module still on) succeed.
				const otherRefreshed = finding(other, orgId, { findingId: "other-1", title: "Refreshed" })
				assert.isFalse(
					yield* store.upsertFindings(
						[finding(primary, orgId, { findingId: "late-1" }), otherRefreshed],
						2,
					),
				)
				assert.isFalse(
					yield* store.upsertFindings(
						[finding(primary, orgId, { findingId: "closed-late", status: "resolved" })],
						2,
					),
				)
				assert.isFalse(yield* store.recordServiceState({ ...guarddutyState, checkedAt: 2 }))
				assert.isFalse(yield* store.recordPush(guarddutyFeed, 2))
				assert.strictEqual(yield* store.resolve(guarddutyFeed, { except: [] }, 2), 0)
				assert.strictEqual(yield* store.pruneClosed(guarddutyFeed, 2), 0)
				assert.isTrue(yield* store.recordServiceState({ ...cloudtrailState, checkedAt: 2 }))
				assert.deepStrictEqual(
					Arr.map(
						(yield* store.listFindings(orgId, { status: "active" }, { limit: 10, offset: 0 }))
							.rows,
						(row) => [row.findingId, row.title],
					),
					[["other-1", "Refreshed"]],
				)

				// Turning audit off as well blocks subsequent CloudTrail state writes.
				yield* connections.update(orgId, primary.id, { modules: [] })
				assert.isFalse(yield* store.recordServiceState({ ...cloudtrailState, checkedAt: 3 }))
			}).pipe(Effect.provide(world.layer))
		},
	)

	it.effect("drops a GCP connector's findings and states with the connector, and keeps AWS rows", () => {
		const world = makeWorld(createTestDb(trackedDbs))
		return Effect.gen(function* () {
			const store = yield* CloudSecurityStore
			const gcp = yield* GcpConnectorService
			const aws = yield* connect(orgId, "111111111111")
			const project = Schema.decodeSync(GcpProjectId)("acme-prod")
			const connector = yield* gcp.create(orgId, userId, {
				scopeType: "project",
				scopeId: project,
				projectId: project,
				logsEnabled: true,
				metricsEnabled: false,
				securityEnabled: true,
			})
			const location = Schema.decodeSync(GcpLocation)("global")
			const feed = {
				orgId,
				provider: "gcp",
				connectionId: connector.id,
				securityGeneration: 0,
				region: location,
				source: "security_command_center",
			} as const
			const scc: CloudFindingWrite = {
				...finding(aws, orgId),
				...feed,
				accountId: project,
				findingId: "organizations/1/sources/2/locations/global/findings/abc",
			}
			const state = {
				...feed,
				state: "enabled",
				cursorAt: null,
				windowMs: null,
				lastError: null,
				checkedAt: 1,
			} as const
			yield* store.upsertFindings([finding(aws, orgId), scc], 1)
			yield* store.recordServiceState(state)
			const gcpOnly = yield* store.listFindings(
				orgId,
				{ status: "active", providers: ["gcp"] },
				{ limit: 10, offset: 0 },
			)
			assert.deepStrictEqual(
				Arr.map(gcpOnly.rows, (row) => [row.provider, row.source]),
				[["gcp", "security_command_center"]],
			)
			// Fail the second delete. Neither the first delete nor the generation bump may commit.
			yield* Effect.promise(() =>
				world.testDb.pglite.exec(`
				CREATE FUNCTION reject_state_delete() RETURNS trigger LANGUAGE plpgsql AS $$
				BEGIN RAISE EXCEPTION 'state delete failed'; END $$;
				CREATE TRIGGER reject_state_delete BEFORE DELETE ON cloud_security_service_states
				FOR EACH ROW EXECUTE FUNCTION reject_state_delete()
			`),
			)
			const failure = yield* Effect.result(gcp.update(orgId, connector.id, { securityEnabled: false }))
			assert.isTrue(Result.isFailure(failure))
			assert.strictEqual((yield* gcp.status(orgId)).connectors[0]?.securityEnabled, true)
			assert.isTrue(yield* store.recordServiceState(state))
			assert.deepStrictEqual(
				yield* store.listFindings(
					orgId,
					{ status: "active", providers: ["gcp"] },
					{ limit: 10, offset: 0 },
				),
				gcpOnly,
			)
			yield* Effect.promise(() =>
				world.testDb.pglite.exec("DROP TRIGGER reject_state_delete ON cloud_security_service_states"),
			)
			// Switching findings off clears them: nothing would close them any more.
			yield* gcp.update(orgId, connector.id, { securityEnabled: false })
			const refreshed = finding(aws, orgId, { title: "Refreshed" })
			assert.isFalse(yield* store.upsertFindings([scc, refreshed], 2))
			assert.deepStrictEqual(yield* store.serviceStates(orgId, connector.id), [])
			assert.deepStrictEqual(
				Arr.map(
					(yield* store.listFindings(orgId, { status: "active" }, { limit: 10, offset: 0 })).rows,
					(row) => [row.provider, row.title],
				),
				[["aws", "Refreshed"]],
			)
			yield* gcp.update(orgId, connector.id, { securityEnabled: true })
			const closed = { ...scc, findingId: "never-opened", status: "resolved" as const }
			assert.isFalse(yield* store.upsertFindings([closed], 3))
			assert.isTrue(yield* store.upsertFindings([{ ...closed, securityGeneration: 1 }], 3))
			const fresh = { ...scc, securityGeneration: 1, title: "Fresh" }
			assert.isFalse(yield* store.upsertFindings([fresh, closed], 3))
			// A stale copy of the same finding cannot displace the new one, even in one batch.
			assert.isFalse(yield* store.upsertFindings([fresh, scc], 3))
			assert.isTrue(yield* store.recordServiceState({ ...state, securityGeneration: 1, checkedAt: 3 }))
			assert.strictEqual(yield* store.resolve(feed, { except: [] }, 4), 0)
			assert.isFalse(yield* store.recordPush(feed, 4))
			const [current] = yield* store.serviceStates(orgId, connector.id)
			assert.strictEqual(current?.pushedAt, null)
			const active = yield* store.listFindings(
				orgId,
				{ status: "active", providers: ["gcp"] },
				{ limit: 10, offset: 0 },
			)
			assert.deepStrictEqual(
				Arr.map(active.rows, (row) => row.title),
				["Fresh"],
			)
			const currentFeed = { ...feed, securityGeneration: 1 }
			yield* store.upsertFindings([{ ...fresh, findingId: "to-prune" }], 4)
			assert.strictEqual(yield* store.resolve(currentFeed, { only: ["to-prune"] }, 5), 1)
			assert.strictEqual(yield* store.pruneClosed(feed, 6), 0)
			assert.strictEqual(yield* store.pruneClosed(currentFeed, 6), 1)
			yield* gcp.delete(orgId, connector.id)
			assert.deepStrictEqual(yield* store.serviceStates(orgId, connector.id), [])
			const rows = yield* Effect.promise(() =>
				queryRows<{ provider: string }>(world.testDb, "SELECT provider FROM cloud_security_findings"),
			)
			assert.deepStrictEqual(rows, [{ provider: "aws" }])
		}).pipe(Effect.provide(world.layer))
	})

	it.effect("lists the org's findings by severity, then the newest sighting", () => {
		const world = makeWorld()
		return Effect.gen(function* () {
			const store = yield* CloudSecurityStore
			const mine = yield* connect(orgId, "111111111111")
			const theirs = yield* connect(otherOrgId, "222222222222")
			yield* store.upsertFindings(
				[
					finding(mine, orgId, { findingId: "low-new", severity: "low", lastSeenAt: 9_000 }),
					finding(mine, orgId, { findingId: "crit-old", severity: "critical", lastSeenAt: 1_000 }),
					finding(mine, orgId, { findingId: "high-new", severity: "high", lastSeenAt: 8_000 }),
					finding(mine, orgId, { findingId: "high-old", severity: "high", lastSeenAt: 2_000 }),
					finding(mine, orgId, { findingId: "closed", severity: "critical", status: "resolved" }),
					finding(theirs, otherOrgId, { findingId: "theirs", severity: "critical" }),
				],
				1,
			)
			const first = yield* store.listFindings(orgId, { status: "active" }, { limit: 3, offset: 0 })
			assert.deepStrictEqual(
				Arr.map(first.rows, (row) => row.findingId),
				["crit-old", "high-new", "high-old"],
			)
			assert.isTrue(first.hasMore)
			const second = yield* store.listFindings(orgId, { status: "active" }, { limit: 3, offset: 3 })
			assert.deepStrictEqual(
				Arr.map(second.rows, (row) => row.findingId),
				["low-new"],
			)
			assert.isFalse(second.hasMore)
		}).pipe(Effect.provide(world.layer))
	})

	it.effect("pages findings that differ only by source without repeating one", () => {
		const world = makeWorld()
		return Effect.gen(function* () {
			const store = yield* CloudSecurityStore
			const mine = yield* connect(orgId, "111111111111")
			const sources = ["guardduty", "securityhub", "inspector", "access_analyzer"] as const
			yield* store.upsertFindings(
				Arr.map(sources, (source) => finding(mine, orgId, { source, findingId: "same" })),
				1,
			)
			const seen = yield* Effect.forEach([0, 1, 2, 3], (offset) =>
				store
					.listFindings(orgId, { status: "active" }, { limit: 1, offset })
					.pipe(Effect.map((page): string => page.rows[0]?.source ?? "none")),
			)
			assert.deepStrictEqual(Arr.sort(seen, Order.String), Arr.sort(sources, Order.String))
		}).pipe(Effect.provide(world.layer))
	})

	it.effect(
		"narrows the list by severity, source, region and a search over title, type and resource",
		() => {
			const world = makeWorld()
			return Effect.gen(function* () {
				const store = yield* CloudSecurityStore
				const connection = yield* connect(orgId, "111111111111")
				const euWest = Schema.decodeSync(AwsRegion)("eu-west-1")
				yield* store.upsertFindings(
					[
						finding(connection, orgId, { findingId: "ssh", severity: "high" }),
						finding(connection, orgId, {
							findingId: "bucket",
							source: "securityhub",
							type: "S3.8",
							title: "S3 bucket allows public access",
							resourceId: "arn:aws:s3:::assets_100%",
							severity: "critical",
						}),
						finding(connection, orgId, { findingId: "eu", region: euWest, resourceId: "i-0eu" }),
					],
					1,
				)
				const ids = (rows: { readonly rows: ReadonlyArray<{ readonly findingId: string }> }) =>
					Arr.map(rows.rows, (row) => row.findingId)
				const page = { limit: 50, offset: 0 }
				assert.deepStrictEqual(
					ids(yield* store.listFindings(orgId, { status: "active", severities: ["high"] }, page)),
					["ssh"],
				)
				assert.deepStrictEqual(
					ids(
						yield* store.listFindings(
							orgId,
							{ status: "active", sources: ["securityhub"] },
							page,
						),
					),
					["bucket"],
				)
				assert.deepStrictEqual(
					ids(yield* store.listFindings(orgId, { status: "active", region: euWest }, page)),
					["eu"],
				)
				assert.deepStrictEqual(
					ids(yield* store.listFindings(orgId, { status: "active", search: "s3.8" }, page)),
					["bucket"],
				)
				// `%` in the search is literal, not a wildcard.
				assert.deepStrictEqual(
					ids(yield* store.listFindings(orgId, { status: "active", search: "100%" }, page)),
					["bucket"],
				)
				assert.deepStrictEqual(
					ids(yield* store.listFindings(orgId, { status: "active", search: "i-0E" }, page)),
					["eu"],
				)
			}).pipe(Effect.provide(world.layer))
		},
	)

	it.effect("finds one finding by its key, only inside the org", () => {
		const world = makeWorld()
		return Effect.gen(function* () {
			const store = yield* CloudSecurityStore
			const connection = yield* connect(orgId, "111111111111")
			yield* store.upsertFindings([finding(connection, orgId, { detail: { Service: "guardduty" } })], 1)
			const key = {
				connectionId: connection.id,
				region,
				source: "guardduty" as const,
				findingId: "f-1",
			}
			const found = yield* store.getFinding(orgId, key)
			assert.deepStrictEqual(
				Option.map(found, (row) => row.detail),
				Option.some({ Service: "guardduty" }),
			)
			assert.isTrue(Option.isNone(yield* store.getFinding(otherOrgId, key)))
		}).pipe(Effect.provide(world.layer))
	})

	it.effect("counts active findings by severity and source", () => {
		const world = makeWorld()
		return Effect.gen(function* () {
			const store = yield* CloudSecurityStore
			const connection = yield* connect(orgId, "111111111111")
			yield* store.upsertFindings(
				[
					finding(connection, orgId, { findingId: "a", severity: "critical" }),
					finding(connection, orgId, { findingId: "b", severity: "critical", source: "inspector" }),
					finding(connection, orgId, { findingId: "c", severity: "low" }),
					finding(connection, orgId, { findingId: "d", severity: "high", status: "archived" }),
				],
				1,
			)
			const summary = yield* store.summary(orgId)
			assert.strictEqual(summary.total, 3)
			assert.deepStrictEqual(summary.bySeverity, { critical: 2, high: 0, medium: 0, low: 1, info: 0 })
			assert.deepStrictEqual(summary.bySource, {
				guardduty: 2,
				securityhub: 0,
				inspector: 1,
				access_analyzer: 0,
				security_command_center: 0,
			})
		}).pipe(Effect.provide(world.layer))
	})

	it.effect("reads service states across every connection of the org, and no other", () => {
		const world = makeWorld()
		return Effect.gen(function* () {
			const store = yield* CloudSecurityStore
			const first = yield* connect(orgId, "111111111111")
			const second = yield* connect(orgId, "333333333333")
			const theirs = yield* connect(otherOrgId, "222222222222")
			const state = (org: OrgId, connectionId: AwsFindingWrite["connectionId"]) =>
				store.recordServiceState({
					orgId: org,
					provider: "aws" as const,
					connectionId,
					region,
					source: "guardduty",
					state: "enabled",
					cursorAt: null,
					windowMs: null,
					lastError: null,
					checkedAt: 1,
				})
			yield* state(orgId, first.id)
			yield* state(orgId, second.id)
			yield* state(otherOrgId, theirs.id)
			const states = yield* store.orgServiceStates(orgId)
			assert.deepStrictEqual(
				Arr.sort(
					Arr.map(states, (row) => row.connectionId),
					Order.String,
				),
				Arr.sort([first.id, second.id], Order.String),
			)
		}).pipe(Effect.provide(world.layer))
	})

	it.effect("knows a region once the poller recorded a state there, for that connection only", () => {
		const world = makeWorld()
		const elsewhere = Schema.decodeSync(AwsRegion)("eu-west-1")
		return Effect.gen(function* () {
			const store = yield* CloudSecurityStore
			const first = yield* connect(orgId, "111111111111")
			const second = yield* connect(orgId, "333333333333")
			assert.isFalse(yield* store.knowsRegion(orgId, first.id, region))
			// A service found off still counts: the poller reads the region.
			yield* store.recordServiceState({
				orgId,
				provider: "aws" as const,
				connectionId: first.id,
				region,
				source: "securityhub",
				state: "not_enabled",
				cursorAt: null,
				windowMs: null,
				lastError: null,
				checkedAt: 1,
			})
			assert.isTrue(yield* store.knowsRegion(orgId, first.id, region))
			assert.isFalse(yield* store.knowsRegion(orgId, first.id, elsewhere))
			assert.isFalse(yield* store.knowsRegion(orgId, second.id, region))
			assert.isFalse(yield* store.knowsRegion(otherOrgId, first.id, region))
		}).pipe(Effect.provide(world.layer))
	})

	it.effect("keeps a finding first seen closed out, and resolves the ones a read no longer names", () => {
		const world = makeWorld()
		return Effect.gen(function* () {
			const store = yield* CloudSecurityStore
			const connection = yield* connect(orgId, "111111111111")
			yield* store.upsertFindings(
				[
					finding(connection, orgId, { findingId: "passed", status: "resolved" }),
					finding(connection, orgId, { findingId: "open-1" }),
					finding(connection, orgId, { findingId: "open-2" }),
				],
				1,
			)
			const feed = {
				orgId,
				provider: "aws" as const,
				connectionId: connection.id,
				region,
				source: "guardduty" as const,
			}
			assert.strictEqual(yield* store.resolve(feed, { except: ["open-1"] }, 9), 1)
			const rows = yield* Effect.promise(() =>
				queryRows<{ finding_id: string; status: string }>(
					world.testDb,
					"SELECT finding_id, status FROM cloud_security_findings ORDER BY finding_id",
				),
			)
			assert.deepStrictEqual(rows, [
				{ finding_id: "open-1", status: "active" },
				{ finding_id: "open-2", status: "resolved" },
			])
		}).pipe(Effect.provide(world.layer))
	})

	it.effect("moves a resolved finding still gone to the back of the recheck queue", () => {
		const world = makeWorld()
		return Effect.gen(function* () {
			const store = yield* CloudSecurityStore
			const connection = yield* connect(orgId, "111111111111")
			const feed = {
				orgId,
				provider: "aws" as const,
				connectionId: connection.id,
				region,
				source: "guardduty" as const,
			}
			yield* store.upsertFindings([finding(connection, orgId, { findingId: "gone" })], 1)
			yield* store.upsertFindings([finding(connection, orgId, { findingId: "other" })], 2)
			yield* store.resolve(feed, { only: ["gone"] }, 3)
			assert.deepStrictEqual(yield* store.staleIds(feed, 10, 1), ["other"])
			// Checked again and still gone: it waits behind the rows not checked since.
			yield* store.resolve(feed, { only: ["other"] }, 4)
			yield* store.resolve(feed, { only: ["gone"] }, 5)
			assert.deepStrictEqual(yield* store.staleIds(feed, 10, 2), ["other", "gone"])
		}).pipe(Effect.provide(world.layer))
	})

	it.effect("leaves a finding an event stored during a read out of what the read resolves", () => {
		const world = makeWorld()
		return Effect.gen(function* () {
			const store = yield* CloudSecurityStore
			const connection = yield* connect(orgId, "111111111111")
			const feed = {
				orgId,
				provider: "aws" as const,
				connectionId: connection.id,
				region,
				source: "guardduty" as const,
			}
			yield* store.upsertFindings([finding(connection, orgId, { findingId: "old" })], 1)
			// The read started at 10; an event stored "pushed" at 12, after the listing passed it.
			yield* store.upsertFindings([finding(connection, orgId, { findingId: "pushed" })], 12)
			assert.strictEqual(yield* store.resolve(feed, { except: [] }, 10), 1)
			// A recheck by id that found it gone, before the event: the event's version stays open.
			assert.strictEqual(yield* store.resolve(feed, { only: ["pushed"] }, 10), 0)
			const rows = yield* Effect.promise(() =>
				queryRows<{ finding_id: string; status: string }>(
					world.testDb,
					"SELECT finding_id, status FROM cloud_security_findings ORDER BY finding_id",
				),
			)
			assert.deepStrictEqual(rows, [
				{ finding_id: "old", status: "resolved" },
				{ finding_id: "pushed", status: "active" },
			])
		}).pipe(Effect.provide(world.layer))
	})

	it.effect("never lets an older version of a finding replace a newer one", () => {
		const world = makeWorld()
		return Effect.gen(function* () {
			const store = yield* CloudSecurityStore
			const connection = yield* connect(orgId, "111111111111")
			yield* store.upsertFindings([finding(connection, orgId, { providerUpdatedAt: 1_000 })], 1)
			yield* store.upsertFindings(
				[finding(connection, orgId, { status: "archived", providerUpdatedAt: 5_000 })],
				1,
			)
			yield* store.upsertFindings(
				[finding(connection, orgId, { status: "active", providerUpdatedAt: 4_000 })],
				2,
			)
			const rows = yield* Effect.promise(() =>
				queryRows<{ status: string }>(world.testDb, "SELECT status FROM cloud_security_findings"),
			)
			assert.deepStrictEqual(rows, [{ status: "archived" }])
		}).pipe(Effect.provide(world.layer))
	})

	it.effect("keeps when a finding first closed across re-reads, and clears it on reopen", () => {
		const world = makeWorld()
		return Effect.gen(function* () {
			const store = yield* CloudSecurityStore
			const connection = yield* connect(orgId, "111111111111")
			const closedAt = () =>
				Effect.promise(() =>
					queryRows<{ closed_at: string | null }>(
						world.testDb,
						"SELECT closed_at FROM cloud_security_findings",
					),
				)
			// Stored open, seen closed at sync 100, read again closed at sync 900.
			yield* store.upsertFindings([finding(connection, orgId, { providerUpdatedAt: 10 })], 1)
			yield* store.upsertFindings(
				[finding(connection, orgId, { status: "archived", providerUpdatedAt: 20 })],
				100,
			)
			yield* store.upsertFindings(
				[finding(connection, orgId, { status: "archived", providerUpdatedAt: 20 })],
				900,
			)
			const [first] = yield* closedAt()
			assert.strictEqual(
				first?.closed_at === null
					? null
					: (Option.getOrUndefined(DateTime.make(first?.closed_at ?? 0))?.epochMilliseconds ??
							Number.NaN),
				100,
			)
			yield* store.upsertFindings([finding(connection, orgId, { providerUpdatedAt: 30 })], 1000)
			const [reopened] = yield* closedAt()
			assert.strictEqual(reopened?.closed_at, null)
		}).pipe(Effect.provide(world.layer))
	})

	it.effect("stores the window size a state carries", () => {
		const world = makeWorld()
		return Effect.gen(function* () {
			const store = yield* CloudSecurityStore
			const connection = yield* connect(orgId, "111111111111")
			yield* store.recordServiceState({
				orgId,
				provider: "aws" as const,
				connectionId: connection.id,
				region,
				source: "inspector",
				state: "enabled",
				cursorAt: 5_000,
				windowMs: 60_000,
				lastError: null,
				checkedAt: 1,
			})
			const [state] = yield* store.serviceStates(orgId, connection.id)
			assert.strictEqual(state?.windowMs, 60_000)
		}).pipe(Effect.provide(world.layer))
	})

	it.effect("keeps the newest of two versions of one finding in a single write", () => {
		const world = makeWorld()
		return Effect.gen(function* () {
			const store = yield* CloudSecurityStore
			const connection = yield* connect(orgId, "111111111111")
			yield* store.upsertFindings(
				[
					finding(connection, orgId, { severity: "high", providerUpdatedAt: 9_000 }),
					finding(connection, orgId, { severity: "low", providerUpdatedAt: 1_000 }),
				],
				1,
			)
			const rows = yield* Effect.promise(() =>
				queryRows<{ severity: string }>(world.testDb, "SELECT severity FROM cloud_security_findings"),
			)
			assert.deepStrictEqual(rows, [{ severity: "high" }])
		}).pipe(Effect.provide(world.layer))
	})

	it.effect("stamps a closed finding written without a close time with the sync", () => {
		const world = makeWorld()
		return Effect.gen(function* () {
			const store = yield* CloudSecurityStore
			const connection = yield* connect(orgId, "111111111111")
			yield* store.upsertFindings([finding(connection, orgId, { providerUpdatedAt: 10 })], 1)
			yield* store.upsertFindings(
				[finding(connection, orgId, { status: "resolved", providerUpdatedAt: 20 })],
				5_000,
			)
			assert.strictEqual(yield* store.pruneClosed(orgId, 4_000), 0)
			assert.strictEqual(yield* store.pruneClosed(orgId, 6_000), 1)
		}).pipe(Effect.provide(world.layer))
	})

	it.effect("refuses a write that names another org's connection", () => {
		const world = makeWorld()
		return Effect.gen(function* () {
			const store = yield* CloudSecurityStore
			const theirs = yield* connect(otherOrgId, "222222222222")
			const result = yield* Effect.result(store.upsertFindings([finding(theirs, orgId)], 1))
			assert.isTrue(Result.isFailure(result))
			const rows = yield* Effect.promise(() =>
				queryRows(world.testDb, "SELECT 1 FROM cloud_security_findings"),
			)
			assert.strictEqual(rows.length, 0)
		}).pipe(Effect.provide(world.layer))
	})

	describe("passed Security Hub controls", () => {
		const control = (
			connection: Parameters<typeof finding>[0],
			overrides: Partial<AwsFindingWrite> = {},
		): AwsFindingWrite =>
			finding(connection, orgId, {
				source: "securityhub",
				findingId: "arn:aws:securityhub:us-east-1:111111111111:security-control/IAM.6/finding/1",
				type: "security-control/IAM.6",
				title: "Hardware MFA should be enabled for the root user",
				severity: "critical",
				status: "resolved",
				securityControlId: "IAM.6",
				relatedRequirements: ["CIS AWS Foundations Benchmark v3.0.0/1.6"],
				complianceStatus: "PASSED",
				...overrides,
			})

		it.effect("keeps a control first seen passing as evidence, out of every findings list", () => {
			const world = makeWorld()
			return Effect.gen(function* () {
				const store = yield* CloudSecurityStore
				const connection = yield* connect(orgId, "111111111111")
				yield* store.upsertFindings([control(connection)], 10)
				const page = { limit: 50, offset: 0 }
				const listed = yield* Effect.forEach(["active", "archived", "resolved"] as const, (status) =>
					store.listFindings(orgId, { status }, page),
				)
				assert.deepStrictEqual(
					Arr.flatMap(listed, (page) => page.rows),
					[],
				)
				const summary = yield* store.summary(orgId)
				assert.strictEqual(summary.total, 0)
				const compliance = yield* store.complianceRows(orgId)
				assert.deepStrictEqual(compliance.findings, [])
				assert.deepStrictEqual(compliance.passed, [
					{
						securityControlId: "IAM.6",
						relatedRequirements: ["CIS AWS Foundations Benchmark v3.0.0/1.6"],
						checks: 1,
					},
				])
				const rows = yield* Effect.promise(() =>
					queryRows<{ closed_at: unknown; compliance_status: string }>(
						world.testDb,
						"SELECT closed_at, compliance_status FROM cloud_security_findings",
					),
				)
				assert.deepStrictEqual(rows, [{ closed_at: null, compliance_status: "PASSED" }])
			}).pipe(Effect.provide(world.layer))
		})

		it.effect("lists a failing control as open, and as resolved once it passes", () => {
			const world = makeWorld()
			return Effect.gen(function* () {
				const store = yield* CloudSecurityStore
				const connection = yield* connect(orgId, "111111111111")
				yield* store.upsertFindings(
					[control(connection, { status: "active", complianceStatus: "FAILED" })],
					10,
				)
				const page = { limit: 50, offset: 0 }
				const open = yield* store.listFindings(orgId, { status: "active" }, page)
				assert.deepStrictEqual(
					Arr.map(open.rows, (row) => [row.securityControlId, row.complianceStatus]),
					[["IAM.6", "FAILED"]],
				)
				const failing = yield* store.complianceRows(orgId)
				assert.deepStrictEqual(
					Arr.map(failing.findings, (row) => row.relatedRequirements),
					[["CIS AWS Foundations Benchmark v3.0.0/1.6"]],
				)
				yield* store.upsertFindings([control(connection, { providerUpdatedAt: 2_000 })], 20)
				const resolved = yield* store.listFindings(orgId, { status: "resolved" }, page)
				assert.deepStrictEqual(
					Arr.map(resolved.rows, (row) => [row.closedAt, row.complianceStatus]),
					[[20, "PASSED"]],
				)
				const passing = yield* store.complianceRows(orgId)
				assert.deepStrictEqual(passing.findings, [])
				assert.strictEqual(passing.passed.length, 1)
			}).pipe(Effect.provide(world.layer))
		})

		it.effect(
			"keeps evidence hidden while it keeps passing, and prunes it once no read refreshes it",
			() => {
				const world = makeWorld()
				return Effect.gen(function* () {
					const store = yield* CloudSecurityStore
					const connection = yield* connect(orgId, "111111111111")
					yield* store.upsertFindings([control(connection)], 10)
					yield* store.upsertFindings([control(connection, { providerUpdatedAt: 2_000 })], 20)
					const listed = yield* store.listFindings(
						orgId,
						{ status: "resolved" },
						{ limit: 50, offset: 0 },
					)
					assert.deepStrictEqual(listed.rows, [])
					assert.strictEqual(yield* store.pruneClosed(orgId, 15), 0)
					assert.strictEqual(yield* store.pruneClosed(orgId, 25), 1)
				}).pipe(Effect.provide(world.layer))
			},
		)
	})

	describe("compliance results", () => {
		const check = (
			connection: Parameters<typeof finding>[0],
			id: string,
			overrides: Partial<AwsFindingWrite> = {},
		): AwsFindingWrite =>
			finding(connection, orgId, {
				source: "securityhub",
				findingId: `arn:aws:securityhub:us-east-1:111111111111:security-control/${id}/finding/1`,
				type: `security-control/${id}`,
				title: `${id} check`,
				severity: "low",
				status: "active",
				securityControlId: id,
				relatedRequirements: [],
				complianceStatus: "FAILED",
				...overrides,
			})

		const failingControls = (rows: {
			readonly failures: ReadonlyArray<{
				readonly securityControlId: string | null
				readonly count: number
			}>
		}) =>
			Arr.sort(
				Arr.flatMap(rows.failures, (row) =>
					row.securityControlId === null ? [] : [`${row.securityControlId}:${row.count}`],
				),
				Order.String,
			)

		it.effect("counts a failing check past the listing cap", () => {
			const world = makeWorld()
			return Effect.gen(function* () {
				const store = yield* CloudSecurityStore
				const connection = yield* connect(orgId, "111111111111")
				const severe = Arr.makeBy(COMPLIANCE_FINDINGS_LIMIT, (index) =>
					finding(connection, orgId, { findingId: `gd-${index}`, severity: "critical" }),
				)
				yield* store.upsertFindings([...severe, check(connection, "IAM.4")], 10)
				const rows = yield* store.complianceRows(orgId)
				assert.strictEqual(rows.findings.length, COMPLIANCE_FINDINGS_LIMIT)
				assert.isFalse(Arr.some(rows.findings, (row) => row.securityControlId === "IAM.4"))
				assert.deepStrictEqual(failingControls(rows), ["IAM.4:1"])
				const guardDuty = Arr.reduce(
					Arr.filter(rows.failures, (row) => row.source === "guardduty"),
					0,
					(total, row) => total + row.count,
				)
				assert.strictEqual(guardDuty, COMPLIANCE_FINDINGS_LIMIT)
			}).pipe(Effect.provide(world.layer))
		})

		it.effect("reads WARNING and NOT_AVAILABLE results as no evidence either way", () => {
			const world = makeWorld()
			return Effect.gen(function* () {
				const store = yield* CloudSecurityStore
				const connection = yield* connect(orgId, "111111111111")
				yield* store.upsertFindings(
					[
						check(connection, "S3.1", { complianceStatus: "WARNING" }),
						check(connection, "S3.2", { complianceStatus: "NOT_AVAILABLE" }),
					],
					10,
				)
				const rows = yield* store.complianceRows(orgId)
				assert.deepStrictEqual(rows.failures, [])
				assert.deepStrictEqual(rows.findings, [])
				assert.deepStrictEqual(rows.passed, [])
			}).pipe(Effect.provide(world.layer))
		})

		it.effect("fails a check resolved or suppressed by hand while its result is FAILED", () => {
			const world = makeWorld()
			return Effect.gen(function* () {
				const store = yield* CloudSecurityStore
				const connection = yield* connect(orgId, "111111111111")
				yield* store.upsertFindings([check(connection, "IAM.4")], 10)
				yield* store.upsertFindings(
					[
						// Open, then resolved in the console; and one first seen suppressed.
						check(connection, "IAM.4", { status: "resolved", providerUpdatedAt: 2_000 }),
						check(connection, "IAM.6", { status: "archived" }),
					],
					20,
				)
				const rows = yield* store.complianceRows(orgId)
				assert.deepStrictEqual(failingControls(rows), ["IAM.4:1", "IAM.6:1"])
				const archived = yield* store.listFindings(
					orgId,
					{ status: "archived" },
					{ limit: 50, offset: 0 },
				)
				assert.deepStrictEqual(archived.rows, [])
			}).pipe(Effect.provide(world.layer))
		})

		it.effect("keeps a passed check a read still refreshes, however long ago it closed", () => {
			const world = makeWorld()
			return Effect.gen(function* () {
				const store = yield* CloudSecurityStore
				const connection = yield* connect(orgId, "111111111111")
				yield* store.upsertFindings([check(connection, "IAM.4")], 10)
				// Passes at 20 and keeps passing: closed_at stays 20, synced_at moves on.
				yield* store.upsertFindings(
					[
						check(connection, "IAM.4", {
							status: "resolved",
							complianceStatus: "PASSED",
							providerUpdatedAt: 2_000,
						}),
					],
					20,
				)
				yield* store.upsertFindings(
					[
						check(connection, "IAM.4", {
							status: "resolved",
							complianceStatus: "PASSED",
							providerUpdatedAt: 3_000,
						}),
					],
					100,
				)
				assert.strictEqual(yield* store.pruneClosed(orgId, 50), 0)
				assert.strictEqual((yield* store.complianceRows(orgId)).passed.length, 1)
				assert.strictEqual(yield* store.pruneClosed(orgId, 150), 1)
			}).pipe(Effect.provide(world.layer))
		})

		it.effect(
			"clears complianceStatus when resolving Security Hub findings absent from the provider",
			() => {
				const world = makeWorld()
				return Effect.gen(function* () {
					const store = yield* CloudSecurityStore
					const connection = yield* connect(orgId, "111111111111")
					const feed = {
						orgId,
						provider: "aws" as const,
						connectionId: connection.id,
						region,
						source: "securityhub" as const,
					}
					const activeFail = check(connection, "IAM.4", {
						status: "active",
						complianceStatus: "FAILED",
					})
					const archivedFail = check(connection, "IAM.6", {
						status: "archived",
						complianceStatus: "FAILED",
					})
					const resolvedPass = check(connection, "EC2.7", {
						status: "resolved",
						complianceStatus: "PASSED",
					})
					yield* store.upsertFindings([activeFail, archivedFail, resolvedPass], 10)
					const before = yield* store.complianceRows(orgId)
					assert.deepStrictEqual(failingControls(before), ["IAM.4:1", "IAM.6:1"])
					assert.strictEqual(before.passed.length, 1)

					// All three findings disappear from Security Hub and are resolved as missing.
					const resolved = yield* store.resolve(
						feed,
						{ only: [activeFail.findingId, archivedFail.findingId, resolvedPass.findingId] },
						20,
					)
					assert.strictEqual(resolved, 2)
					const after = yield* store.complianceRows(orgId)
					assert.deepStrictEqual(after.failures, [])
					assert.deepStrictEqual(after.findings, [])
					assert.deepStrictEqual(after.passed, [])
				}).pipe(Effect.provide(world.layer))
			},
		)

		it.effect("backfills the compliance columns of rows stored before them, once", () => {
			const world = makeWorld()
			return Effect.gen(function* () {
				const store = yield* CloudSecurityStore
				const connection = yield* connect(orgId, "111111111111")
				const legacy = (id: string, overrides: Partial<AwsFindingWrite>) =>
					check(connection, id, {
						securityControlId: null,
						relatedRequirements: [],
						complianceStatus: null,
						...overrides,
					})
				const compliance = (id: string, status: string) => ({
					compliance: {
						SecurityControlId: id,
						RelatedRequirements: [`CIS AWS Foundations Benchmark v3.0.0/${id}`],
						Status: status,
					},
				})
				const failing = Arr.makeBy(COMPLIANCE_BACKFILL_BATCH + 1, (index) =>
					legacy("IAM.4", {
						findingId: `iam4-${index}`,
						detail: compliance("IAM.4", "FAILED"),
					}),
				)
				yield* store.upsertFindings(
					[
						...failing,
						legacy("S3.1", { detail: compliance("S3.1", "FAILED") }),
						legacy("EC2.2", { detail: null }),
						finding(connection, orgId, { findingId: "gd-1" }),
					],
					10,
				)
				// Closed since, with no record state kept: its result is left for the re-read.
				yield* store.upsertFindings(
					[
						legacy("S3.1", {
							status: "resolved",
							providerUpdatedAt: 2_000,
							detail: compliance("S3.1", "FAILED"),
						}),
					],
					20,
				)
				const filled = yield* store.backfillCompliance(orgId)
				assert.strictEqual(filled, COMPLIANCE_BACKFILL_BATCH + 2)
				assert.strictEqual(yield* store.backfillCompliance(orgId), 0)
				const rows = yield* Effect.promise(() =>
					queryRows<{
						security_control_id: string | null
						compliance_status: string | null
						related_requirements: ReadonlyArray<string>
						n: number
					}>(
						world.testDb,
						`SELECT security_control_id, compliance_status, related_requirements, count(*)::int AS n
						 FROM cloud_security_findings WHERE source = 'securityhub'
						 GROUP BY 1, 2, 3 ORDER BY 1`,
					),
				)
				assert.deepStrictEqual(rows, [
					{
						security_control_id: "IAM.4",
						compliance_status: "FAILED",
						related_requirements: ["CIS AWS Foundations Benchmark v3.0.0/IAM.4"],
						n: COMPLIANCE_BACKFILL_BATCH + 1,
					},
					{
						security_control_id: "S3.1",
						compliance_status: null,
						related_requirements: ["CIS AWS Foundations Benchmark v3.0.0/S3.1"],
						n: 1,
					},
					{
						security_control_id: null,
						compliance_status: null,
						related_requirements: [],
						n: 1,
					},
				])
			}).pipe(Effect.provide(world.layer))
		})
	})
})
