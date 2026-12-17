import { afterEach, assert, describe, it } from "@effect/vitest"
import { Array as Arr, ConfigProvider, Effect, Layer, Option, Order, Schema, String as Str } from "effect"
import { HttpClient } from "effect/http"
import {
	AlertDestinations,
	DependencyFindings,
	DependencyScans,
	DevicePolicyFindings,
	OrgSsoConnections,
} from "@maple/db/tables"
import { DISABLED_ORGANIZATION_FEATURE_FLAGS } from "@maple/domain/organization-feature-flags"
import { WarehouseQueryError, type TenantContext } from "@maple/domain/http"
import { AlertDestinationId, AwsAccountId, AwsRegion, OrgId, UserId } from "@maple/primitives"
import { DependencyFindingId, DependencyScanId } from "@maple/domain/dependency-scan"
import { GitCommitSha, VcsRepositoryId } from "@maple/domain/vcs"
import * as PG from "@maple-dev/effect-orm/postgres"
import { Database } from "@maple/backend/platform/DatabaseLive"
import { Env } from "@maple/backend/platform/Env"
import { CloudSecurityStore } from "@maple/backend/services/cloud-security/CloudSecurityStore"
import { AwsConnectionService } from "@maple/backend/services/integrations/AwsConnectionService"
import { GcpConnectorService } from "@maple/backend/services/integrations/GcpConnectorService"
import { MAPLE_TEST_OIDC_KEY, makeFakeAws } from "@maple/backend/services/integrations/aws/fake-aws"
import { OrganizationFeatureFlagsService } from "@maple/backend/services/org/OrganizationFeatureFlagsService"
import { SecurityProductAccess } from "@maple/backend/services/security/SecurityProductAccess"
import { RuntimeReleaseCatalog } from "@maple/backend/services/security/RuntimeReleaseCatalog"
import { WarehouseQueryService } from "@maple/backend/services/warehouse/WarehouseQueryService"
import { cleanupTestDbs, createTestDb, type TestDb } from "@maple/backend/testing/test-pglite"
import { makeWarehouseServiceStub } from "@maple/backend/testing/warehouse-test-support"
import { ComplianceService } from "./ComplianceService"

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

const orgId = Schema.decodeSync(OrgId)("org_compliance")
const userId = Schema.decodeSync(UserId)("user_compliance")
const region = Schema.decodeSync(AwsRegion)("us-east-1")
const tenant: TenantContext = { orgId, userId, roles: [], permissions: [], authMode: "self_hosted" }

// The warehouse is down in every test: telemetry is reported unavailable and the rest still reads.
const warehouseDown = makeWarehouseServiceStub({
	compiledQuery: () => Effect.fail(new WarehouseQueryError({ message: "down", pipeName: "compliance" })),
})

const makeWorld = (flags = OrganizationFeatureFlagsService.allEnabled, plan = false) => {
	const testDb = createTestDb(trackedDbs)
	const layer = Layer.mergeAll(
		Layer.effect(ComplianceService, ComplianceService.make),
		Layer.effect(AwsConnectionService, AwsConnectionService.make),
		Layer.effect(GcpConnectorService, GcpConnectorService.make),
	).pipe(
		Layer.provideMerge(CloudSecurityStore.layer),
		Layer.provide(SecurityProductAccess.withPlans(() => plan).pipe(Layer.provide(flags))),
		Layer.provide(Layer.succeed(WarehouseQueryService, warehouseDown)),
		Layer.provide(Layer.succeed(RuntimeReleaseCatalog, { releases: () => Effect.succeed({}) })),
		Layer.provideMerge(testDb.layer),
		Layer.provide(Env.layer),
		Layer.provide(Layer.succeed(HttpClient.HttpClient, makeFakeAws().client)),
		Layer.provide(ConfigProvider.layer(ConfigProvider.fromUnknown(config))),
	)
	return { testDb, layer }
}

const seedCloud = Effect.gen(function* () {
	const store = yield* CloudSecurityStore
	const connection = yield* AwsConnectionService.use((connections) =>
		connections.create(orgId, userId, {
			accountId: Schema.decodeSync(AwsAccountId)("111111111111"),
			modules: ["security"],
		}),
	)
	const base = {
		orgId,
		provider: "aws" as const,
		connectionId: connection.id,
		accountId: connection.accountId,
		region,
		description: null,
		resourceType: "AwsAccount",
		resourceId: "AWS::::Account:111111111111",
		resourceName: null,
		occurrences: 1,
		firstSeenAt: 1_000,
		lastSeenAt: 1_000,
		providerUpdatedAt: 1_000,
		detail: null,
	}
	yield* store.upsertFindings(
		[
			{
				...base,
				source: "guardduty",
				findingId: "gd-1",
				type: "Backdoor:EC2/C&CActivity.B",
				title: "EC2 instance is talking to a command and control server",
				severity: "high",
				status: "active",
			},
			{
				...base,
				source: "securityhub",
				findingId: "sh-iam4",
				type: "security-control/IAM.4",
				title: "IAM root user access key should not exist",
				severity: "critical",
				status: "active",
				securityControlId: "IAM.4",
				relatedRequirements: ["CIS AWS Foundations Benchmark v3.0.0/1.4"],
				complianceStatus: "FAILED",
			},
			{
				...base,
				source: "securityhub",
				findingId: "sh-ec27",
				type: "security-control/EC2.7",
				title: "EBS default encryption should be enabled",
				severity: "medium",
				status: "resolved",
				securityControlId: "EC2.7",
				relatedRequirements: ["CIS AWS Foundations Benchmark v3.0.0/2.2.1"],
				complianceStatus: "PASSED",
			},
		],
		10,
	)
	yield* Effect.forEach(
		["guardduty", "securityhub"] as const,
		(source) =>
			store.recordServiceState({
				orgId,
				provider: "aws",
				connectionId: connection.id,
				region,
				source,
				state: "enabled",
				cursorAt: null,
				windowMs: null,
				lastError: null,
				checkedAt: 10,
			}),
		{ discard: true },
	)
	return connection
})

const repositoryId = Schema.decodeSync(VcsRepositoryId)("0b6f4f0e-2c1a-4c3e-9a51-5b7e1d2f3a40")
const scanId = Schema.decodeSync(DependencyScanId)("7d3c2b1a-0f9e-4d8c-8b7a-6f5e4d3c2b1a")
const sha = Schema.decodeSync(GitCommitSha)(Str.repeat(40)("a"))

const seedMaple = Effect.gen(function* () {
	const database = yield* Database
	yield* database.execute((db) =>
		db.run(
			PG.insertInto(DependencyScans).values({
				id: scanId,
				orgId,
				repositoryId,
				commitSha: sha,
				ref: "main",
				trigger: "push",
				defaultBranchHead: true,
				status: "completed",
				lockfiles: [],
				startedAt: 1,
				finishedAt: 2,
			}),
		),
	)
	yield* database.execute((db) =>
		db.run(
			PG.insertInto(DependencyFindings).values({
				id: Schema.decodeSync(DependencyFindingId)("0123456789abcdef0123456789abcdef"),
				orgId,
				repositoryId,
				lockfilePath: "bun.lock",
				ecosystem: "npm",
				packageName: "lodash",
				advisoryId: "GHSA-35jh-r3h4-6jhm",
				aliases: ["CVE-2021-23337"],
				severity: "high",
				summary: "Command injection in lodash",
				versions: ["4.17.20"],
				fixedIn: "4.17.21",
				relation: "direct",
				firstSeenScanId: scanId,
				lastSeenScanId: scanId,
				firstSeenSha: sha,
				lastSeenSha: sha,
				createdAt: 1,
				updatedAt: 1,
			}),
		),
	)
	yield* database.execute((db) =>
		db.run(
			PG.insertInto(DevicePolicyFindings).values({
				orgId,
				source: "fleet",
				connectionId: "fleet-1",
				policyId: "7",
				name: "Disk encryption enabled",
				groupName: null,
				description: null,
				resolution: null,
				critical: true,
				platform: "darwin",
				failingDeviceCount: 2,
				passingDeviceCount: 10,
				failingDevices: [],
				countedAt: 1,
				url: "https://fleet.example.com/policies/7",
				firstSeenAt: 1,
				lastSeenAt: 1,
			}),
		),
	)
	yield* database.execute((db) =>
		db.run(
			PG.insertInto(OrgSsoConnections).values({
				orgId,
				clerkConnectionId: "samlc_1",
				clerkDirectoryId: null,
				createdAt: 1,
				createdBy: userId,
				updatedAt: 1,
			}),
		),
	)
	yield* database.execute((db) =>
		db.run(
			PG.insertInto(AlertDestinations).values({
				id: Schema.decodeSync(AlertDestinationId)("5c4b3a29-1807-4f6e-9d5c-4b3a29180716"),
				orgId,
				name: "On-call",
				type: "slack",
				configJson: {},
				secretCiphertext: "c",
				secretIv: "i",
				secretTag: "t",
				createdAt: 1,
				updatedAt: 1,
				createdBy: "user_compliance",
				updatedBy: "user_compliance",
			}),
		),
	)
})

const find = <A extends { readonly id: string }>(items: ReadonlyArray<A>, id: string): A | undefined =>
	Option.getOrUndefined(Arr.findFirst(items, (item) => item.id === id))

const statusOf = (
	controls: ReadonlyArray<{ readonly id: string; readonly status: string }>,
	id: string,
): string | undefined => find(controls, id)?.status

describe("ComplianceService", () => {
	it.effect("reads every source into each framework's controls", () => {
		const world = makeWorld()
		return Effect.gen(function* () {
			const connection = yield* seedCloud
			yield* seedMaple
			const compliance = yield* ComplianceService

			const soc2 = yield* compliance.controls(tenant, "soc2")
			assert.deepStrictEqual(soc2.unavailable, ["telemetry"])
			// GuardDuty's backdoor and the failing device policy.
			assert.strictEqual(statusOf(soc2.controls, "CC6.8"), "failing")
			const malware = find(soc2.controls, "CC6.8")
			assert.deepStrictEqual(
				Arr.map(malware?.failing ?? [], (finding) => [finding.source, finding.severity]),
				[
					["guardduty", "high"],
					["device_policy", "high"],
				],
			)
			assert.deepStrictEqual(malware?.failing[0]?.link, {
				_tag: "cloud",
				connectionId: connection.id,
				region: "us-east-1",
				source: "guardduty",
				findingId: "gd-1",
			})
			// The lodash advisory.
			assert.strictEqual(statusOf(soc2.controls, "CC7.1"), "failing")
			// An alert destination is evidence on its own.
			assert.strictEqual(statusOf(soc2.controls, "CC7.4"), "passing")
			// SSO into Maple supports registration, and the root access key still fails it.
			const registration = find(soc2.controls, "CC6.2")
			assert.strictEqual(registration?.status, "failing")
			assert.isTrue(
				Arr.some(
					registration?.coverage ?? [],
					(entry) => entry.key === "sso_configured" && entry.present && entry.supporting === true,
				),
			)
			// Scanner probes feed public data exposure; with the warehouse down, nothing decides it.
			const exposure = find(soc2.controls, "CC6.6")
			assert.strictEqual(exposure?.status, "unknown")
			assert.deepStrictEqual(exposure?.unavailable, ["telemetry"])
			assert.strictEqual(statusOf(soc2.controls, "CC1.1"), "not_covered")

			const cis = yield* compliance.controls(tenant, "cis_aws")
			assert.strictEqual(statusOf(cis.controls, "1.4"), "failing")
			assert.strictEqual(statusOf(cis.controls, "2.2.1"), "passing")
			assert.deepStrictEqual(
				Arr.map(find(cis.controls, "2.2.1")?.passed ?? [], (check) => [
					check.securityControlId,
					check.checks,
				]),
				[["EC2.7", 1]],
			)
			assert.strictEqual(statusOf(cis.controls, "3.1"), "no_evidence")
			assert.strictEqual(cis.cisEvidence, "found")

			const iso = yield* compliance.controls(tenant, "iso27001")
			// SSO into Maple alone passes no identity control of the organization's own systems.
			assert.strictEqual(statusOf(iso.controls, "A.5.16"), "no_evidence")
			assert.strictEqual(statusOf(iso.controls, "A.8.1"), "failing")
		}).pipe(Effect.provide(world.layer))
	})

	it.effect("summarizes every framework and the coverage in place", () => {
		const world = makeWorld()
		return Effect.gen(function* () {
			yield* seedCloud
			yield* seedMaple
			const summary = yield* (yield* ComplianceService).summary(tenant)
			assert.deepStrictEqual(
				Arr.map(summary.frameworks, (framework) => framework.id),
				["soc2", "iso27001", "cis_aws"],
			)
			const present = Arr.map(
				Arr.filter(summary.coverage, (entry) => entry.present),
				(entry) => entry.key,
			)
			assert.deepStrictEqual(present, [
				"guardduty_enabled",
				"securityhub_enabled",
				"dependency_scanning",
				"sso_configured",
				"alert_destinations",
			])
			const labelOf = (key: string) =>
				Arr.findFirst(summary.coverage, (entry) => entry.key === key).pipe(
					Option.map((entry) => entry.label),
					Option.getOrUndefined,
				)
			// Telemetry could not be read: its keys say so instead of asking to set them up.
			assert.strictEqual(
				labelOf("runtime_telemetry"),
				"Not checked: the telemetry source could not be read",
			)
			assert.notInclude(labelOf("audit_detections") ?? "", "Not checked")
			const soc2 = summary.frameworks[0]
			assert.strictEqual(
				(soc2?.passing ?? 0) +
					(soc2?.failing ?? 0) +
					(soc2?.noEvidence ?? 0) +
					(soc2?.unknown ?? 0) +
					(soc2?.notCovered ?? 0),
				soc2?.total,
			)
		}).pipe(Effect.provide(world.layer))
	})

	it.effect("shows no evidence, not passing, when no source is connected", () => {
		const world = makeWorld()
		return Effect.gen(function* () {
			const soc2 = yield* (yield* ComplianceService).controls(tenant, "soc2")
			// Unknown only where the unread telemetry feeds the control.
			assert.deepStrictEqual(
				Arr.sort(Arr.dedupe(Arr.map(soc2.controls, (control) => control.status)), Order.String),
				["no_evidence", "not_covered", "unknown"],
			)
			assert.isTrue(
				Arr.every(
					Arr.filter(soc2.controls, (control) => control.status === "unknown"),
					(control) => control.unavailable.includes("telemetry"),
				),
			)
			assert.strictEqual(soc2.cisEvidence, "no_control_results")
		}).pipe(Effect.provide(world.layer))
	})

	it.effect("exports one CSV row per control", () => {
		const world = makeWorld()
		return Effect.gen(function* () {
			yield* seedCloud
			const csv = yield* (yield* ComplianceService).exportCsv(tenant, "cis_aws")
			const lines = Str.split("\r\n")(Str.trimEnd(csv))
			assert.strictEqual(lines[0], "Unavailable sources: telemetry; their controls read unknown")
			assert.strictEqual(
				lines[1],
				"Framework,Control,Name,Status,Open findings,Evidence,Missing evidence,Findings",
			)
			assert.include(
				Option.getOrElse(
					Arr.findFirst(lines, (line) => Str.includes(",1.4,")(line)),
					() => "",
				),
				"Failing,1,Security Hub is enabled (supporting),,[critical] IAM root user access key should not exist",
			)
		}).pipe(Effect.provide(world.layer))
	})

	it.effect("refuses an org outside the securityPosture rollout", () => {
		const world = makeWorld(OrganizationFeatureFlagsService.fixed(DISABLED_ORGANIZATION_FEATURE_FLAGS))
		return Effect.gen(function* () {
			const error = yield* Effect.flip((yield* ComplianceService).summary(tenant))
			assert.strictEqual(error._tag, "@maple/http/errors/ComplianceDisabledError")
		}).pipe(Effect.provide(world.layer))
	})

	it.effect("opens for an org outside the rollout that holds a security product plan", () => {
		const world = makeWorld(
			OrganizationFeatureFlagsService.fixed(DISABLED_ORGANIZATION_FEATURE_FLAGS),
			true,
		)
		return Effect.gen(function* () {
			const summary = yield* (yield* ComplianceService).summary(tenant)
			assert.isAbove(summary.frameworks.length, 0)
		}).pipe(Effect.provide(world.layer))
	})
})
