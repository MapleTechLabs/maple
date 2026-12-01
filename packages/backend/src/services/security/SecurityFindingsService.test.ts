import * as Policy from "@maple/domain/policy"
import { assert, describe, it } from "@effect/vitest"
import { Array as Arr, Effect, Exit, Layer, Schema, String as Str } from "effect"
import type { CloudSecurityFindingRow } from "@maple/db/tables"
import {
	DISABLED_ORGANIZATION_FEATURE_FLAGS,
	ENABLED_ORGANIZATION_FEATURE_FLAGS,
	type OrganizationFeatureFlags,
} from "@maple/domain/organization-feature-flags"
import {
	DevicePolicyFinding,
	DevicesResponse,
	DeviceSource,
	DeviceVulnerabilityFinding,
	IntegrationsPersistenceError,
	RoleName,
	type SecurityFindingsListRequest,
	type TenantContext,
} from "@maple/domain/http"
import { AwsAccountId, AwsConnectionId, AwsRegion, OrgId, UserId } from "@maple/primitives"
import { compiledQueryOf } from "@maple/query-engine/execution"
import { makeWarehouseServiceStub } from "@maple/backend/testing/warehouse-test-support"
import { CloudSecurityStore } from "../cloud-security/CloudSecurityStore"
import { DependencyScanReader } from "../dependency-scan/DependencyScanService"
import { DeviceSecurityService } from "../device-security/DeviceSecurityService"
import { OrganizationFeatureFlagsService } from "../org/OrganizationFeatureFlagsService"
import { SecurityAuditStore } from "../security-audit/SecurityAuditStore"
import { WarehouseQueryService } from "../warehouse/WarehouseQueryService"
import { RuntimeAdvisoryCatalog } from "./RuntimeAdvisoryCatalog"
import { RuntimeReleaseCatalog } from "./RuntimeReleaseCatalog"
import { SecurityFindingsService } from "./SecurityFindingsService"

const orgId = Schema.decodeSync(OrgId)("org_findings")
const tenant: TenantContext = {
	orgId,
	userId: Schema.decodeSync(UserId)("user_1"),
	roles: [Schema.decodeSync(RoleName)("org:admin")],
	permissions: Policy.grantsOf([Schema.decodeSync(RoleName)("org:admin")]),
	authMode: "self_hosted",
}
const connectionId = Schema.decodeSync(AwsConnectionId)("5ec0a0d1-0000-4000-8000-0000000000aa")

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

interface World {
	readonly flags?: OrganizationFeatureFlags
	readonly cloud?: ReadonlyArray<CloudSecurityFindingRow>
	readonly failingDevices?: number
	readonly cloudFails?: boolean
}

const serviceOf = (world: World) =>
	Layer.effect(SecurityFindingsService, SecurityFindingsService.make).pipe(
		Layer.provide(
			Layer.mergeAll(
				OrganizationFeatureFlagsService.fixed(world.flags ?? ENABLED_ORGANIZATION_FEATURE_FLAGS),
				// Code, dependencies and telemetry are covered where their worlds are seeded (apps/ai security tools).
				Layer.mock(SecurityAuditStore)({}),
				Layer.mock(DependencyScanReader)({}),
				Layer.mock(RuntimeReleaseCatalog)({}),
				Layer.mock(RuntimeAdvisoryCatalog)({}),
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
								.pipe(Effect.orDie),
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

	it.effect("says a source outside its own rollout is not enabled", () =>
		Effect.gen(function* () {
			const read = yield* list(
				{ flags: { ...DISABLED_ORGANIZATION_FEATURE_FLAGS, securityPosture: true } },
				STORED,
			)
			assert.deepStrictEqual(
				Arr.map(read.sources, (source) => [source.source, source.state]),
				[
					["cloud", "not_enabled"],
					["devices", "findings"],
				],
			)
		}),
	)
})
