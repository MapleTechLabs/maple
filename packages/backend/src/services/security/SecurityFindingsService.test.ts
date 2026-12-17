import * as Policy from "@maple/domain/policy"
import { afterEach, assert, describe, it } from "@effect/vitest"
import { Array as Arr, Context, Effect, Exit, Layer, Schema, String as Str } from "effect"
import type { CloudSecurityFindingRow } from "@maple/db/tables"
import {
	ENABLED_ORGANIZATION_FEATURE_FLAGS,
	type OrganizationFeatureFlags,
} from "@maple/domain/organization-feature-flags"
import {
	DevicePolicyFinding,
	DevicesResponse,
	DeviceSource,
	DeviceVulnerabilityFinding,
	AlertMemberDirectoryNotConfiguredError,
	DependencyScanPersistenceError,
	AlertRecipientSelectionError,
	IntegrationsPersistenceError,
	RoleName,
	type SecurityFindingsListRequest,
	type TenantContext,
} from "@maple/domain/http"
import {
	AlertDestinationId,
	AwsAccountId,
	AwsConnectionId,
	AwsRegion,
	OrgId,
	UserId,
} from "@maple/primitives"
import { TestClock } from "effect/testing"
import { compiledQueryOf } from "@maple/query-engine/execution"
import { makeWarehouseServiceStub } from "@maple/backend/testing/warehouse-test-support"
import { cleanupTestDbs, createTestDb, type TestDb } from "@maple/backend/testing/test-pglite"
import { CloudSecurityStore } from "../cloud-security/CloudSecurityStore"
import { DependencyScanReader } from "../dependency-scan/DependencyScanService"
import { DeviceSecurityService } from "../device-security/DeviceSecurityService"
import { ErrorActorsService } from "../errors/ErrorActorsService"
import { OrganizationFeatureFlagsService } from "../org/OrganizationFeatureFlagsService"
import { SecurityProductAccess } from "./SecurityProductAccess"
import { OrgMembersService } from "../org/OrgMembersService"
import { type SecurityAuditOrgStore, SecurityAuditStore } from "../security-audit/SecurityAuditStore"
import { WarehouseQueryService } from "../warehouse/WarehouseQueryService"
import { RuntimeAdvisoryCatalog } from "./RuntimeAdvisoryCatalog"
import { RuntimeReleaseCatalog } from "./RuntimeReleaseCatalog"
import { SecurityFindingsService } from "./SecurityFindingsService"
import { SecurityFindingTrackingStore } from "./SecurityFindingTrackingStore"

const trackedDbs: TestDb[] = []
afterEach(() => cleanupTestDbs(trackedDbs))

const orgId = Schema.decodeSync(OrgId)("org_findings")
const tenant: TenantContext = {
	orgId,
	userId: Schema.decodeSync(UserId)("user_1"),
	roles: [Schema.decodeSync(RoleName)("org:admin")],
	permissions: Policy.grantsOf([Schema.decodeSync(RoleName)("org:admin")]),
	authMode: "self_hosted",
}
const connectionId = Schema.decodeSync(AwsConnectionId)("5ec0a0d1-0000-4000-8000-0000000000aa")

/** An org store whose every member fails as unimplemented: these tests never read code findings. */
class UnusedOrgStore extends Context.Service<UnusedOrgStore, SecurityAuditOrgStore>()(
	"test/UnusedOrgStore",
) {}
const unusedOrgStore = Effect.runSync(
	Effect.service(UnusedOrgStore).pipe(Effect.provide(Layer.mock(UnusedOrgStore)({}))),
)

const cloudRow = (overrides: Partial<CloudSecurityFindingRow> = {}): CloudSecurityFindingRow => ({
	orgId,
	provider: "aws",
	connectionId,
	awsConnectionId: connectionId,
	gcpConnectorId: null,
	accountId: Schema.decodeSync(AwsAccountId)("111111111111"),
	region: Schema.decodeSync(AwsRegion)("us-east-1"),
	source: "guardduty",
	findingId: "f-1",
	type: "UnauthorizedAccess:EC2/SSHBruteForce",
	title: "SSH brute force against i-0abc",
	description: "An EC2 instance is being probed.",
	severity: "high",
	status: "active",
	resourceType: "Instance",
	resourceId: "i-0abc1234def567890",
	resourceName: null,
	occurrences: 3,
	firstSeenAt: 1_000,
	lastSeenAt: 2_000,
	providerUpdatedAt: 2_000,
	closedAt: null,
	securityControlId: null,
	relatedRequirements: [],
	complianceStatus: null,
	detail: null,
	syncedAt: 2_000,
	...overrides,
})

const devices = (failing: number) =>
	new DevicesResponse({
		sources: [
			new DeviceSource({
				kind: "fleet",
				connectionId: "fleet-1",
				label: "Acme",
				url: "https://fleet.acme.test",
				deviceCount: 40,
				syncedAt: 5_000,
				error: null,
				authFailed: false,
				vulnerabilitiesUrl: null,
				moreVulnerabilities: 0,
				knownExploitedVulnerabilities: 1,
			}),
		],
		policies: [
			new DevicePolicyFinding({
				source: "fleet",
				connectionId: "fleet-1",
				policyId: "7",
				name: "Disk encryption on",
				groupName: "Laptops",
				description: null,
				resolution: "Turn on FileVault.",
				critical: true,
				platform: "darwin",
				failingDeviceCount: failing,
				passingDeviceCount: 30,
				failingDevices: [],
				countedAt: 5_000,
				firstSeenAt: 3_000,
				url: "https://fleet.acme.test/policies/7",
			}),
		],
		vulnerabilities: [
			new DeviceVulnerabilityFinding({
				source: "fleet",
				connectionId: "fleet-1",
				cve: "CVE-2024-1111",
				cvssScore: 9.8,
				epssProbability: null,
				knownExploited: true,
				detailsLink: null,
				deviceCount: 4,
				software: [
					{
						name: "openssl",
						version: "3.0.1",
						packageSource: "deb_packages",
						deviceCount: 4,
						resolvedInVersion: "3.0.13",
					},
				],
				firstSeenAt: 4_000,
				url: "https://fleet.acme.test/cves/CVE-2024-1111",
			}),
			new DeviceVulnerabilityFinding({
				source: "fleet",
				connectionId: "fleet-1",
				cve: "CVE-2023-2222",
				cvssScore: null,
				epssProbability: null,
				knownExploited: null,
				detailsLink: null,
				deviceCount: 1,
				software: [],
				firstSeenAt: 4_500,
				url: "https://fleet.acme.test/cves/CVE-2023-2222",
			}),
		],
		moreVulnerabilities: 0,
	})

const teammate = Schema.decodeSync(UserId)("user_2")
const MEMBERS: ReadonlySet<string> = new Set([tenant.userId, teammate])

interface World {
	readonly flags?: OrganizationFeatureFlags
	readonly cloud?: ReadonlyArray<CloudSecurityFindingRow>
	readonly failingDevices?: number
	readonly cloudFails?: boolean
	/** A deployment without a member directory (self-hosted without Clerk). */
	readonly noDirectory?: boolean
	/** The org holds a plan carrying the security product. */
	readonly plan?: boolean
}

const serviceOf = (world: World) =>
	Layer.effect(SecurityFindingsService, SecurityFindingsService.make).pipe(
		// The store stays readable to the test, on the same database.
		Layer.provideMerge(
			Layer.mergeAll(
				SecurityProductAccess.withPlans(() => world.plan === true).pipe(
					Layer.provideMerge(
						OrganizationFeatureFlagsService.fixed(
							world.flags ?? ENABLED_ORGANIZATION_FEATURE_FLAGS,
						),
					),
				),
				// Code, dependencies and telemetry are covered where their worlds are seeded (apps/ai security tools).
				Layer.mock(SecurityAuditStore)({ forOrg: () => unusedOrgStore }),
				Layer.mock(DependencyScanReader)({
					listRepositories: () =>
						Effect.fail(new DependencyScanPersistenceError({ message: "not seeded" })),
				}),
				Layer.mock(RuntimeReleaseCatalog)({ releases: () => Effect.succeed({}) }),
				Layer.mock(RuntimeAdvisoryCatalog)({
					advisories: () => Effect.succeed({ advisories: {}, skipped: [] }),
				}),
				Layer.succeed(
					WarehouseQueryService,
					makeWarehouseServiceStub({
						compiledQuery: (_tenant, compiled) =>
							compiledQueryOf(compiled)
								.decodeRows([
									{
										match: "host.id\u001f\u001fi-0abc1234def567890",
										service: "checkout-api",
										requests: "120",
									},
								])
								// Scanner and runtime queries do not fit this row: they read as empty.
								.pipe(Effect.orElseSucceed(() => [])),
					}),
				),
				Layer.mock(CloudSecurityStore)({
					orgServiceStates: () => Effect.succeed([]),
					listFindings: (_orgId, filters) =>
						world.cloudFails === true
							? Effect.fail(new IntegrationsPersistenceError({ message: "store down" }))
							: Effect.succeed({
									rows: Arr.filter(
										world.cloud ?? [],
										(row) => row.status === filters.status,
									),
									hasMore: false,
								}),
				}),
				Layer.mock(DeviceSecurityService)({
					devices: () => Effect.succeed(devices(world.failingDevices ?? 6)),
				}),
				Layer.mergeAll(SecurityFindingTrackingStore.layer, ErrorActorsService.layer).pipe(
					Layer.provide(createTestDb(trackedDbs).layer),
				),
				Layer.mock(OrgMembersService)({
					resolveMembers: (_orgId, userIds) => {
						if (world.noDirectory === true)
							return Effect.fail(
								new AlertMemberDirectoryNotConfiguredError({ message: "none" }),
							)
						const unknownUserIds = Arr.filter(userIds, (id) => !MEMBERS.has(id))
						return Arr.isReadonlyArrayNonEmpty(unknownUserIds)
							? Effect.fail(
									new AlertRecipientSelectionError({
										message: "not members",
										unknownUserIds,
									}),
								)
							: Effect.succeed(
									Arr.map(userIds, (userId) => ({
										userId,
										email: `${userId}@acme.test`,
										name: null,
										imageUrl: null,
									})),
								)
					},
				}),
			),
		),
	)

const list = (world: World, request: SecurityFindingsListRequest) =>
	SecurityFindingsService.use((service) => service.list(tenant, request)).pipe(
		Effect.provide(serviceOf(world)),
	)

const STORED = { sources: ["cloud", "devices"] } as const

describe("SecurityFindingsService.list", () => {
	it.effect("refuses an org outside the securityPosture rollout", () =>
		Effect.gen(function* () {
			const exit = yield* Effect.exit(
				list({ flags: { ...ENABLED_ORGANIZATION_FEATURE_FLAGS, securityPosture: false } }, {}),
			)
			assert.isTrue(Exit.isFailure(exit))
			assert.include(JSON.stringify(exit), "SecurityPostureDisabledError")
		}),
	)

	it.effect("serves an org outside the rollout that holds a security product plan", () =>
		Effect.gen(function* () {
			const read = yield* list(
				{
					flags: { ...ENABLED_ORGANIZATION_FEATURE_FLAGS, securityPosture: false },
					plan: true,
					cloud: [cloudRow()],
				},
				STORED,
			)
			assert.include(
				Arr.map(read.findings, (row) => row.source),
				"cloud",
			)
		}),
	)

	it.effect("ranks cloud and device findings on one scale, with keys, first sightings and links", () =>
		Effect.gen(function* () {
			const read = yield* list(
				{
					cloud: [
						cloudRow(),
						cloudRow({ findingId: "f-2", severity: "low", resourceId: "bucket-1" }),
					],
				},
				STORED,
			)
			assert.deepStrictEqual(
				Arr.map(read.findings, (row) => [row.source, row.severity, row.findingKey]),
				[
					["devices", "critical", "cve:fleet:fleet-1:CVE-2024-1111"],
					// A high cloud finding a production service touches ranks before a high one none does.
					["cloud", "high", `${connectionId}:us-east-1:guardduty:f-1`],
					["devices", "high", "policy:fleet:fleet-1:7"],
					["cloud", "low", `${connectionId}:us-east-1:guardduty:f-2`],
					["devices", "unknown", "cve:fleet:fleet-1:CVE-2023-2222"],
				],
			)
			const cloud = read.findings[1]
			assert.deepStrictEqual(cloud?.services, [{ service: "checkout-api", environment: "" }])
			assert.deepStrictEqual(cloud?.link, {
				_tag: "cloud",
				connectionId,
				region: "us-east-1",
				source: "guardduty",
				findingId: "f-1",
			})
			assert.deepStrictEqual(
				Arr.map(read.findings, (row) => row.firstSeenAt),
				[4_000, 1_000, 3_000, 1_000, 4_500],
			)
			assert.deepStrictEqual(
				Arr.map(read.sources, (source) => [source.source, source.state, source.matched]),
				[
					["cloud", "findings", 2],
					["devices", "findings", 3],
				],
			)
		}),
	)

	it.effect("keeps every key when a re-sync changes counts and sightings", () =>
		Effect.gen(function* () {
			const before = yield* list({ cloud: [cloudRow()], failingDevices: 6 }, STORED)
			const after = yield* list(
				{
					cloud: [cloudRow({ occurrences: 40, lastSeenAt: 9_000, syncedAt: 9_000 })],
					failingDevices: 2,
				},
				STORED,
			)
			const keys = (read: typeof before) =>
				Arr.sort(
					Arr.map(read.findings, (row) => `${row.source} ${row.findingKey}`),
					(a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0),
				)
			assert.deepStrictEqual(keys(after), keys(before))
			assert.strictEqual(new Set(keys(before)).size, before.findings.length)
		}),
	)

	it.effect("maps cloud statuses onto the triage scale and reads only what the filter asks for", () =>
		Effect.gen(function* () {
			const world = {
				cloud: [
					cloudRow(),
					cloudRow({ findingId: "f-old", status: "resolved" }),
					cloudRow({ findingId: "f-arch", status: "archived" }),
				],
			}
			const open = yield* list(world, { sources: ["cloud"] })
			const fixed = yield* list(world, { sources: ["cloud"], status: "fixed" })
			const all = yield* list(world, { sources: ["cloud"], status: "all" })
			assert.deepStrictEqual(
				Arr.map(open.findings, (row) => row.status),
				["open"],
			)
			assert.deepStrictEqual(
				Arr.map(fixed.findings, (row) => [row.status, Str.endsWith("f-old")(row.findingKey)]),
				[["fixed", true]],
			)
			assert.deepStrictEqual(
				Arr.sort(
					Arr.map(all.findings, (row) => row.status),
					(a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0),
				),
				["dismissed", "fixed", "open"],
			)
		}),
	)

	it.effect("filters by severity floor and search, and pages", () =>
		Effect.gen(function* () {
			const world = { cloud: [cloudRow()] }
			const high = yield* list(world, { ...STORED, severity: "high" })
			assert.deepStrictEqual(
				Arr.map(high.findings, (row) => row.severity),
				["critical", "high", "high"],
			)
			const searched = yield* list(world, { ...STORED, search: "  OPENSSL " })
			assert.deepStrictEqual(
				Arr.map(searched.findings, (row) => row.findingKey),
				["cve:fleet:fleet-1:CVE-2024-1111"],
			)
			const page = yield* list(world, { ...STORED, limit: 2 })
			assert.strictEqual(page.findings.length, 2)
			assert.strictEqual(page.total, 4)
			assert.strictEqual(page.nextOffset, 2)
		}),
	)

	it.effect("reads a source that fails as unavailable and keeps the others", () =>
		Effect.gen(function* () {
			const read = yield* list({ cloudFails: true }, STORED)
			assert.deepStrictEqual(
				Arr.map(read.sources, (source) => source.state),
				["unavailable", "findings"],
			)
		}),
	)
})

const DAY = 24 * 60 * 60 * 1000
const CVE_KEY = "cve:fleet:fleet-1:CVE-2024-1111"
const cloudKey = `${connectionId}:us-east-1:guardduty:f-1`

/** One service and database for a whole test, so writes show up in later reads. */
const withService = <A, E>(
	world: World,
	body: Effect.Effect<A, E, SecurityFindingsService | SecurityFindingTrackingStore>,
) => body.pipe(Effect.provide(serviceOf(world)))

describe("SecurityFindingsService triage", () => {
	it.effect("assigns owners, filters by mine and unassigned, and refuses a non-member", () =>
		withService(
			{ cloud: [cloudRow()] },
			Effect.gen(function* () {
				const service = yield* SecurityFindingsService
				const saved = yield* service.setTracking(tenant, {
					source: "devices",
					findingKey: CVE_KEY,
					owner: tenant.userId,
				})
				assert.strictEqual(saved.owner?.userId, tenant.userId)
				yield* service.setTracking(tenant, { source: "cloud", findingKey: cloudKey, owner: teammate })

				const mine = yield* service.list(tenant, { ...STORED, owner: "mine" })
				assert.deepStrictEqual(
					Arr.map(mine.findings, (row) => row.findingKey),
					[CVE_KEY],
				)
				const theirs = yield* service.list(tenant, { ...STORED, owner: teammate })
				assert.deepStrictEqual(
					Arr.map(theirs.findings, (row) => row.findingKey),
					[cloudKey],
				)
				const unassigned = yield* service.list(tenant, { ...STORED, owner: "unassigned" })
				assert.strictEqual(unassigned.total, 2)
				assert.isTrue(Arr.every(unassigned.findings, (row) => row.owner === null))

				const stranger = Schema.decodeSync(UserId)("user_outside")
				const exit = yield* Effect.exit(
					service.setTracking(tenant, { source: "cloud", findingKey: cloudKey, owner: stranger }),
				)
				assert.include(JSON.stringify(exit), "SecurityFindingOwnerInvalidError")
			}),
		),
	)

	it.effect(
		"dates findings from first seen and the policy, lets a hand-set date win, and filters overdue",
		() =>
			withService(
				{ cloud: [cloudRow()] },
				Effect.gen(function* () {
					const service = yield* SecurityFindingsService
					yield* TestClock.setTime(10 * DAY)
					const read = yield* service.list(tenant, STORED)
					const byKey = new Map(Arr.map(read.findings, (row) => [row.findingKey, row] as const))
					assert.deepStrictEqual(byKey.get(CVE_KEY)?.due, { at: 4_000 + 7 * DAY, source: "policy" })
					assert.isTrue(byKey.get(CVE_KEY)?.overdue)
					assert.deepStrictEqual(byKey.get(cloudKey)?.due, {
						at: 1_000 + 30 * DAY,
						source: "policy",
					})
					assert.isFalse(byKey.get(cloudKey)?.overdue)

					yield* service.setTracking(tenant, {
						source: "cloud",
						findingKey: cloudKey,
						dueAt: 5 * DAY,
					})
					const overdue = yield* service.list(tenant, { ...STORED, overdue: true })
					assert.deepStrictEqual(
						Arr.map(overdue.findings, (row) => [row.findingKey, row.due?.source]),
						[
							[CVE_KEY, "policy"],
							[cloudKey, "manual"],
						],
					)

					yield* service.setTracking(tenant, { source: "cloud", findingKey: cloudKey, dueAt: null })
					yield* service.updatePolicy(tenant, {
						dueDays: { critical: 30, high: 30, medium: 90, low: 180 },
						overdueDestinationIds: [],
					})
					const relaxed = yield* service.list(tenant, { ...STORED, overdue: true })
					assert.strictEqual(relaxed.total, 0)
				}),
			),
	)

	it.effect("refuses a policy naming another org's destination", () =>
		withService(
			{},
			Effect.gen(function* () {
				const service = yield* SecurityFindingsService
				const exit = yield* Effect.exit(
					service.updatePolicy(tenant, {
						dueDays: { critical: 7, high: 30, medium: 90, low: 180 },
						overdueDestinationIds: [
							Schema.decodeSync(AlertDestinationId)("00000000-0000-4000-8000-000000000001"),
						],
					}),
				)
				assert.include(JSON.stringify(exit), "SecurityFindingPolicyInvalidError")
				assert.deepStrictEqual((yield* service.policy(tenant)).overdueDestinationIds, [])
			}),
		),
	)

	it.effect("finds a finding by its exact key, never by a key that only contains it", () =>
		withService(
			{
				cloud: [cloudRow({ findingId: "f-10" }), cloudRow({ findingId: "f-1", status: "resolved" })],
			},
			Effect.gen(function* () {
				const service = yield* SecurityFindingsService
				const found = yield* service.findingOf(tenant, { source: "cloud", findingKey: cloudKey })
				assert.strictEqual(found.findingKey, cloudKey)
				assert.strictEqual(found.status, "fixed")
				const missing = yield* Effect.exit(
					service.findingOf(tenant, { source: "cloud", findingKey: `${connectionId}:us-east-1` }),
				)
				assert.include(JSON.stringify(missing), "SecurityFindingNotFoundError")
			}),
		),
	)

	it.effect("refuses to track a finding that does not exist", () =>
		withService(
			{ cloud: [cloudRow()] },
			Effect.gen(function* () {
				const service = yield* SecurityFindingsService
				const exit = yield* Effect.exit(
					service.setTracking(tenant, { source: "cloud", findingKey: "junk", dueAt: 5 * DAY }),
				)
				assert.include(JSON.stringify(exit), "SecurityFindingNotFoundError")
				const store = yield* SecurityFindingTrackingStore
				assert.strictEqual((yield* store.listTracked(orgId)).size, 0)
			}),
		),
	)

	it.effect("without a member directory, only the caller or a known actor can own a finding", () =>
		withService(
			{ cloud: [cloudRow()], noDirectory: true },
			Effect.gen(function* () {
				const service = yield* SecurityFindingsService
				const stranger = Schema.decodeSync(UserId)("user_outside")
				const exit = yield* Effect.exit(
					service.setTracking(tenant, { source: "cloud", findingKey: cloudKey, owner: stranger }),
				)
				assert.include(JSON.stringify(exit), "SecurityFindingOwnerInvalidError")
				const mine = yield* service.setTracking(tenant, {
					source: "cloud",
					findingKey: cloudKey,
					owner: tenant.userId,
				})
				assert.strictEqual(mine.owner?.userId, tenant.userId)
			}),
		),
	)

	it.effect("leaves findings already noticed for their due date out of the overdue read", () =>
		withService(
			{ cloud: [cloudRow()], flags: { ...ENABLED_ORGANIZATION_FEATURE_FLAGS, securityAudit: false } },
			Effect.gen(function* () {
				const service = yield* SecurityFindingsService
				yield* TestClock.setTime(40 * DAY)
				const before = yield* service.overdueToNotify(tenant, 10)
				assert.deepStrictEqual(
					Arr.map(before, (row) => row.findingKey),
					[CVE_KEY, cloudKey, "policy:fleet:fleet-1:7"],
				)
				assert.strictEqual((yield* service.overdueToNotify(tenant, 1)).length, 1)
				const store = yield* SecurityFindingTrackingStore
				const first = before[0]
				if (first?.due == null) return assert.fail("expected a due date")
				yield* store.claimOverdueNotice(
					orgId,
					{ source: first.source, findingKey: first.findingKey },
					first.due.at,
				)
				const after = yield* service.overdueToNotify(tenant, 10)
				assert.deepStrictEqual(
					Arr.map(after, (row) => row.findingKey),
					[cloudKey, "policy:fleet:fleet-1:7"],
				)
			}),
		),
	)
})
