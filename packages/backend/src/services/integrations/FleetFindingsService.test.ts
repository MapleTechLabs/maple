import { afterEach, assert, describe, it } from "@effect/vitest"
import { OrgId, UserId } from "@maple/domain/http"
import { Array as Arr, Effect, Layer, Option, Schema } from "effect"
import { TestClock } from "effect/testing"

import { cleanupTestDbs, createTestDb, queryFirstRow, type TestDb } from "@maple/backend/testing/test-pglite"
import { DeviceSecurityService } from "@maple/backend/services/device-security/DeviceSecurityService"
import { FleetConnectionService } from "./FleetConnectionService"
import { FleetFindingsService } from "./FleetFindingsService"
import { type FakeFleet, fakeFleetDeps, makeFakeFleet } from "./fleet/fake-fleet"

const trackedDbs: TestDb[] = []
afterEach(() => cleanupTestDbs(trackedDbs))

const ORG = Schema.decodeSync(OrgId)("org_fleet")

const USER = Schema.decodeSync(UserId)("user_fleet")
const HOUR_MS = 60 * 60_000

const run = <A, E>(
	testDb: TestDb,
	world: FakeFleet,
	effect: Effect.Effect<A, E, FleetFindingsService | FleetConnectionService | DeviceSecurityService>,
) => {
	const deps = fakeFleetDeps(testDb, world)
	const findings = Layer.effect(FleetFindingsService, FleetFindingsService.make).pipe(Layer.provide(deps))
	return effect.pipe(
		Effect.provide([
			Layer.effect(DeviceSecurityService, DeviceSecurityService.make).pipe(
				Layer.provideMerge(findings),
				Layer.provide(deps),
			),
			Layer.effect(FleetConnectionService, FleetConnectionService.make).pipe(Layer.provide(deps)),
		]),
	)
}

const connect = FleetConnectionService.use((service) =>
	service.connect(ORG, USER, { url: "https://fleet.example.com", token: "fleet-api-token-0123456789" }),
)
const syncDue = FleetFindingsService.use((service) => service.syncDue)
const devices = (orgId = ORG) => DeviceSecurityService.use((service) => service.devices(orgId))

/** Rows stored for the org, whatever the page shows. */
const storedFindings = (testDb: TestDb) =>
	Effect.promise(() =>
		queryFirstRow<{ policies: number; vulnerabilities: number }>(
			testDb,
			`SELECT (SELECT count(*)::int FROM device_policy_findings) AS policies,
				(SELECT count(*)::int FROM device_vulnerability_findings) AS vulnerabilities`,
		),
	)

const fleetWithFindings = () =>
	makeFakeFleet({
		hostCount: 40,
		policies: [
			{ id: 1, name: "Firewall on", failing_host_count: 3, passing_host_count: 37 },
			{ id: 2, name: "Disk encrypted", critical: true, failing_host_count: 1, passing_host_count: 39 },
			{ id: 3, name: "OS up to date", failing_host_count: 0, passing_host_count: 40 },
		],
		failingHosts: {
			1: [{ id: 11, hostname: "jane-mbp" }],
			2: [{ id: 12, hostname: "build-box" }],
		},
		software: [
			{
				id: 100,
				name: "openssl",
				version: "3.0.1",
				hosts_count: 5,
				vulnerabilities: [{ cve: "CVE-2026-0001", cvss_score: 7.5 }],
			},
			{
				id: 101,
				name: "openssl",
				version: "3.0.2",
				hosts_count: 2,
				vulnerabilities: [{ cve: "CVE-2026-0001", cvss_score: 7.5 }],
			},
			{
				id: 102,
				name: "chrome",
				version: "120",
				hosts_count: 9,
				vulnerabilities: [{ cve: "CVE-2026-0002", cvss_score: 9.8 }],
			},
		],
	})

describe("FleetFindingsService", () => {
	it.effect("keeps the findings when the same server gets a new token", () => {
		const testDb = createTestDb(trackedDbs)
		const world = fleetWithFindings()
		return run(
			testDb,
			world,
			Effect.gen(function* () {
				yield* connect
				yield* syncDue
				yield* connect
				assert.deepStrictEqual(yield* storedFindings(testDb), { policies: 2, vulnerabilities: 2 })
				assert.lengthOf((yield* devices()).policies, 2)
			}),
		)
	})

	it.effect("stops both readers when Fleet rejects the token", () => {
		const testDb = createTestDb(trackedDbs)
		const world = fleetWithFindings()
		return run(
			testDb,
			world,
			Effect.gen(function* () {
				yield* connect
				world.status = 401
				assert.strictEqual((yield* syncDue).failedConnections, 1)
				const page = yield* devices()
				assert.isTrue(page.sources[0]?.authFailed)
				// Nothing is due while the token stays rejected, even an hour on.
				yield* TestClock.adjust(HOUR_MS)
				const calls = world.fake.calls.length
				assert.strictEqual((yield* syncDue).connections, 0)
				assert.strictEqual(world.fake.calls.length, calls)
			}),
		)
	})

	/** A Premium server as most are set up: a few global policies, most on fleets. */
	const fleetWithFleets = (version: string) =>
		makeFakeFleet({
			version,
			tier: "premium",
			hostCount: 4,
			policies: [
				{
					id: 1,
					name: "No compromised packages",
					critical: true,
					failing_host_count: 4,
					passing_host_count: 0,
				},
				{ id: 2, name: "Agent reporting", failing_host_count: 0, passing_host_count: 4 },
			],
			fleets: [
				{ id: 2, name: "Workstations" },
				{ id: 3, name: "Servers" },
			],
			fleetPolicies: {
				0: [{ id: 8, name: "Enrolled in a fleet", failing_host_count: 1, passing_host_count: 0 }],
				2: [
					{
						id: 4,
						name: "Disk encrypted",
						critical: true,
						failing_host_count: 1,
						passing_host_count: 1,
					},
					{ id: 5, name: "Screen lock on", failing_host_count: 2, passing_host_count: 0 },
					{ id: 6, name: "OS up to date", failing_host_count: 0, passing_host_count: 2 },
				],
				3: [{ id: 7, name: "SSH root login off", failing_host_count: 1, passing_host_count: 0 }],
			},
			failingHosts: { 4: [{ id: 12, hostname: "ws-bob" }] },
		})

	const listedPolicies = Effect.map(devices(), (page) =>
		Arr.map(page.policies, (policy) => [policy.name, policy.groupName, policy.failingDeviceCount]),
	)

	const EVERY_SCOPE = [
		["No compromised packages", null, 4],
		["Disk encrypted", "Workstations", 1],
		["Screen lock on", "Workstations", 2],
		["Enrolled in a fleet", "Unassigned", 1],
		["SSH root login off", "Servers", 1],
	]

	// Each version keeps fleets and their policies somewhere else; the fake answers as each does.
	it.effect.each([
		["4.62.0", "before fleets were renamed from teams"],
		["4.95.0", "Fleet 4 with fleets"],
		["5.0.0", "Fleet 5, which removed the per-scope paths"],
		["5.0.0-rc.2611231818", "a Fleet 5 release candidate"],
	] as const)("lists global, fleet and unassigned policies with their fleet on %s (%s)", ([version]) => {
		const testDb = createTestDb(trackedDbs)
		const world = fleetWithFleets(version)
		return run(
			testDb,
			world,
			Effect.gen(function* () {
				yield* connect
				assert.deepStrictEqual(yield* syncDue, {
					connections: 1,
					failedConnections: 0,
					policies: 5,
					vulnerabilities: 0,
				})
				assert.sameDeepMembers(yield* listedPolicies, EVERY_SCOPE)
				// A fleet's policy samples its failing devices like a global one.
				const page = yield* devices()
				assert.deepStrictEqual(
					Arr.map(
						Arr.filter(page.policies, (policy) => policy.name === "Disk encrypted"),
						(policy) => Arr.map(policy.failingDevices, (device) => device.name),
					),
					[["ws-bob"]],
				)
			}),
		)
	})

	it.effect.each([["4.56.0"], ["unknown"]] as const)(
		"skips the devices in no fleet on a server from before they had policies (%s)",
		([version]) => {
			const testDb = createTestDb(trackedDbs)
			// Before 4.57 fleet 0 is not a fleet: asking for its policies answers 404.
			const world = fleetWithFleets(version)
			world.era = "legacy"
			return run(
				testDb,
				world,
				Effect.gen(function* () {
					yield* connect
					assert.strictEqual((yield* syncDue).failedConnections, 0)
					assert.sameDeepMembers(
						yield* listedPolicies,
						Arr.filter(EVERY_SCOPE, ([, fleet]) => fleet !== "Unassigned"),
					)
				}),
			)
		},
	)

	it.effect.each([["4.62.0"], ["4.95.0"], ["5.0.0"]] as const)(
		"reads only global policies on Fleet Free, which has no fleets (%s)",
		([version]) => {
			const testDb = createTestDb(trackedDbs)
			const world = makeFakeFleet({
				version,
				policies: [{ id: 1, name: "Firewall on", failing_host_count: 3, passing_host_count: 1 }],
			})
			return run(
				testDb,
				world,
				Effect.gen(function* () {
					yield* connect
					assert.strictEqual((yield* syncDue).failedConnections, 0)
					assert.deepStrictEqual(yield* listedPolicies, [["Firewall on", null, 3]])
				}),
			)
		},
	)

	// A build from a commit reports no release, so the paths are found by trying each era's.
	it.effect.each([
		["unknown", "teams"],
		["a1b2c3d", "fleets"],
		["unknown", "fleet5"],
	] as const)("finds the paths of a server whose version %s names no release (%s)", ([version, era]) => {
		const testDb = createTestDb(trackedDbs)
		const world = fleetWithFleets(version)
		world.era = era
		return run(
			testDb,
			world,
			Effect.gen(function* () {
				yield* connect
				assert.strictEqual((yield* syncDue).failedConnections, 0)
				assert.sameDeepMembers(yield* listedPolicies, EVERY_SCOPE)
			}),
		)
	})

	it.effect("stores a policy once when a fleet's read repeats a global one", () => {
		const testDb = createTestDb(trackedDbs)
		const world = fleetWithFleets("5.0.0")
		world.fleetPolicies = {
			...world.fleetPolicies,
			3: [
				{
					id: 1,
					name: "No compromised packages",
					critical: true,
					failing_host_count: 4,
					passing_host_count: 0,
				},
				{ id: 7, name: "SSH root login off", failing_host_count: 1, passing_host_count: 0 },
			],
		}
		return run(
			testDb,
			world,
			Effect.gen(function* () {
				yield* connect
				assert.strictEqual((yield* syncDue).failedConnections, 0)
				assert.sameDeepMembers(yield* listedPolicies, EVERY_SCOPE)
			}),
		)
	})

	it.effect("reads every global policy across pages", () => {
		const testDb = createTestDb(trackedDbs)
		const world = makeFakeFleet({
			policies: Arr.makeBy(1_050, (index) => ({
				id: index + 1,
				name: `policy-${index + 1}`,
				failing_host_count: 1,
				passing_host_count: 0,
			})),
		})
		return run(
			testDb,
			world,
			Effect.gen(function* () {
				yield* connect
				// The fake answers 100 to a request without per_page, so only paging reads them all.
				assert.strictEqual((yield* syncDue).policies, 1_050)
			}),
		)
	})

	it.effect("counts each device once per CVE, from Fleet's own CVE list, and its total", () => {
		const testDb = createTestDb(trackedDbs)
		const world = fleetWithFindings()
		// One device carries both openssl versions: Fleet counts it once, the versions sum to 7.
		world.cves = [
			{ cve: "CVE-2026-0001", hosts_count: 6, cvss_score: 7.5 },
			{ cve: "CVE-2026-0002", hosts_count: 9, cvss_score: 9.8 },
			...Arr.makeBy(1_200, (index) => ({ cve: `CVE-2025-${index}`, hosts_count: 1 })),
		]
		return run(
			testDb,
			world,
			Effect.gen(function* () {
				yield* connect
				yield* syncDue
				const page = yield* devices()
				const openssl = Arr.findFirst(
					page.vulnerabilities,
					(finding) => finding.cve === "CVE-2026-0001",
				)
				assert.deepStrictEqual(
					Option.map(openssl, (finding) => [finding.deviceCount, finding.software.length]),
					Option.some([6, 2]),
				)
				// Ten pages of 100 are stored; the rest past the 500 listed comes from Fleet's total.
				assert.strictEqual(page.moreVulnerabilities, 1_202 - 500)
			}),
		)
	})

	it.effect("reads vulnerable software in pages, up to ten", () => {
		const testDb = createTestDb(trackedDbs)
		const world = makeFakeFleet({
			software: Arr.makeBy(1_050, (index) => ({
				id: index,
				name: `pkg-${index}`,
				version: "1.0",
				hosts_count: 1,
				vulnerabilities: [{ cve: `CVE-2026-${index}` }],
			})),
		})
		return run(
			testDb,
			world,
			Effect.gen(function* () {
				yield* connect
				assert.strictEqual((yield* syncDue).vulnerabilities, 1_000)
				const page = yield* devices()
				assert.lengthOf(page.vulnerabilities, 500)
				assert.strictEqual(page.moreVulnerabilities, 500)
			}),
		)
	})

	it.effect("starts over when the org connects another server", () => {
		const testDb = createTestDb(trackedDbs)
		const world = fleetWithFindings()
		return run(
			testDb,
			world,
			Effect.gen(function* () {
				yield* connect
				yield* syncDue
				world.policies = []
				world.software = []
				world.hostCount = 3
				yield* FleetConnectionService.use((service) =>
					service.connect(ORG, USER, {
						url: "https://devices.example.com",
						token: "fleet-api-token-0123456789",
					}),
				)
				const pending = yield* devices()
				assert.deepStrictEqual(
					[pending.sources[0]?.url, pending.sources[0]?.syncedAt, pending.policies.length],
					["https://devices.example.com", null, 0],
				)
				assert.deepStrictEqual(yield* storedFindings(testDb), { policies: 0, vulnerabilities: 0 })
				// A new server is due at once, not an hour after the old one's sync.
				yield* syncDue
				assert.strictEqual((yield* devices()).sources[0]?.deviceCount, 3)
			}),
		)
	})
})
