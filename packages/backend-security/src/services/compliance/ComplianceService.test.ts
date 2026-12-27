import { assert, it } from "@effect/vitest"
import { Array as Arr, ConfigProvider, Effect, Layer, Option, Schema, String as Str } from "effect"
import { HttpClient } from "effect/http"
import {
	AlertDestinations,
	DependencyFindings,
	DependencyScans,
	DevicePolicyFindings,
	FleetConnections,
	OrgSsoConnections,
	SecurityAuditTargets,
	Sources,
	VcsInstallations,
	VcsRepositories,
} from "@maple/db/tables"
import { compiledQueryOf } from "@maple/query-engine/execution"
import type { RuntimeProduct, RuntimeRelease } from "@maple/domain/runtime-posture"
import { DISABLED_ORGANIZATION_FEATURE_FLAGS } from "@maple/domain/organization-feature-flags"
import { WarehouseQueryError, type TenantContext } from "@maple/domain/http"
import { AlertDestinationId, AwsAccountId, AwsRegion, OrgId, SourceId, UserId } from "@maple/primitives"
import { SecurityAuditRunId, SecurityAuditTargetId } from "@maple/domain/security-audit"
import { DependencyFindingId, DependencyScanId } from "@maple/domain/dependency-scan"
import { GitCommitSha, VcsInstallationId, VcsRepositoryId } from "@maple/domain/vcs"
import * as PG from "@maple-dev/effect-orm/postgres"
import { Database } from "@maple/backend-platform/DatabaseLive"
import { EnvTestLive } from "@maple/backend-testing/env-test-support"
import { CloudSecurityStore } from "@maple/backend-security/cloud-security/CloudSecurityStore"
import { AwsConnectionService } from "@maple/backend-integrations/AwsConnectionService"
import { GcpConnectorService } from "@maple/backend-integrations/GcpConnectorService"
import { MAPLE_TEST_OIDC_KEY, makeFakeAws } from "@maple/backend-integrations/aws/fake-aws"
import { OrganizationFeatureFlagsService } from "@maple/backend-core/org/OrganizationFeatureFlagsService"
import { SecurityProductAccess } from "@maple/backend-security/security/SecurityProductAccess"
import { RuntimeReleaseCatalog } from "@maple/backend-security/security/RuntimeReleaseCatalog"
import { WarehouseQueryService } from "@maple/backend-core/warehouse/WarehouseQueryService"
import { executeSql, useFreshTestDb } from "@maple/backend-testing/test-pglite"
import { makeWarehouseServiceStub } from "@maple/backend-core/warehouse/warehouse-test-support"
import { ComplianceService } from "./ComplianceService"
import {
	IntegrationCostLifecycle,
	IntegrationSecurityLifecycle,
} from "@maple/backend-integrations/integration-lifecycle-hooks"

const freshDb = useFreshTestDb()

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

/** One service on Node.js 22; the scanner queries do not fit this row and read as empty. */
const warehouseWithNode = makeWarehouseServiceStub({
	compiledQuery: (_tenant, compiled) =>
		compiledQueryOf(compiled)
			.decodeRows([
				{
					service: "checkout-api",
					environment: "production",
					runtimeName: "nodejs",
					runtimeVersion: "22.12.0",
					executableName: "node",
					sdkLanguage: "nodejs",
					sdkName: "opentelemetry",
					sdkVersion: "2.0.0",
					spans: "120",
					lastSeen: "2026-12-01 10:00:00",
				},
			])
			.pipe(Effect.orElseSucceed(() => [])),
})

const makeWorld = (
	flags = OrganizationFeatureFlagsService.allEnabled,
	plan = false,
	warehouse = warehouseDown,
	releases: Partial<Record<RuntimeProduct, ReadonlyArray<RuntimeRelease>>> = {},
) => {
	const testDb = freshDb()
	const layer = Layer.mergeAll(
		Layer.effect(ComplianceService, ComplianceService.make),
		Layer.effect(AwsConnectionService, AwsConnectionService.make),
		Layer.effect(GcpConnectorService, GcpConnectorService.make),
	).pipe(
		Layer.provideMerge(CloudSecurityStore.layer),
		Layer.provide(SecurityProductAccess.withPlans(() => plan).pipe(Layer.provide(flags))),
		Layer.provide(Layer.succeed(WarehouseQueryService, warehouse)),
		Layer.provide(Layer.succeed(RuntimeReleaseCatalog, { releases: () => Effect.succeed(releases) })),
		Layer.provideMerge(testDb.layer),
		Layer.provide(IntegrationCostLifecycle.noop),
		Layer.provide(IntegrationSecurityLifecycle.noop),
		Layer.provide(EnvTestLive),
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

const sourceId = Schema.decodeSync(SourceId)("3a2b1c0d-4e5f-4a6b-8c7d-9e0f1a2b3c4d")
const installationId = Schema.decodeSync(VcsInstallationId)("1b2c3d4e-5f6a-4b7c-8d9e-0f1a2b3c4d5e")
const repositoryId = Schema.decodeSync(VcsRepositoryId)("0b6f4f0e-2c1a-4c3e-9a51-5b7e1d2f3a40")
const scanId = Schema.decodeSync(DependencyScanId)("7d3c2b1a-0f9e-4d8c-8b7a-6f5e4d3c2b1a")
const sha = Schema.decodeSync(GitCommitSha)(Str.repeat(40)("a"))

const seedVcsRepo = (options?: {
	readonly installationStatus?: "active" | "suspended" | "disconnected"
	readonly repoStatus?: "active" | "removed"
}) =>
	Effect.gen(function* () {
		const database = yield* Database
		yield* database.execute((db) =>
			db.run(
				PG.insertInto(Sources).values({
					id: sourceId,
					orgId,
					name: "GitHub",
					platform: "github",
					kind: "integration",
					createdAt: 1,
					updatedAt: 1,
					createdBy: userId,
				}),
			),
		)
		yield* database.execute((db) =>
			db.run(
				PG.insertInto(VcsInstallations).values({
					id: installationId,
					orgId,
					sourceId,
					provider: "github",
					externalInstallationId: "42",
					accountLogin: "acme",
					accountType: "organization",
					externalAccountId: "100",
					accountAvatarUrl: null,
					status: options?.installationStatus ?? "active",
					installedByUserId: userId,
					createdAt: 1,
					updatedAt: 1,
				}),
			),
		)
		yield* database.execute((db) =>
			db.run(
				PG.insertInto(VcsRepositories).values({
					id: repositoryId,
					orgId,
					provider: "github",
					installationId,
					externalRepoId: "7",
					owner: "acme",
					name: "api",
					fullName: "acme/api",
					htmlUrl: "https://github.com/acme/api",
					status: options?.repoStatus ?? "active",
					createdAt: 1,
					updatedAt: 1,
				}),
			),
		)
	})

const seedMaple = Effect.gen(function* () {
	const database = yield* Database
	yield* seedVcsRepo()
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

it.effect("ComplianceService", () =>
	Effect.gen(function* () {
		{
			// reads every source into each framework's controls
			const world = makeWorld()
			yield* Effect.gen(function* () {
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
						(entry) =>
							entry.key === "sso_configured" && entry.present && entry.supporting === true,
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
		}
		{
			// ignores orphaned dependency findings and scans from removed repositories or disconnected installations
			for (const scenario of [
				{ installationStatus: "active" as const, repoStatus: "removed" as const },
				{ installationStatus: "disconnected" as const, repoStatus: "active" as const },
			]) {
				const world = makeWorld()
				yield* Effect.gen(function* () {
					const database = yield* Database
					yield* seedVcsRepo(scenario)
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
								id: Schema.decodeSync(DependencyFindingId)(
									"0123456789abcdef0123456789abcdef",
								),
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
					const compliance = yield* ComplianceService
					const soc2 = yield* compliance.controls(tenant, "soc2")
					const cc71 = find(soc2.controls, "CC7.1")
					assert.notStrictEqual(cc71?.status, "failing")
					assert.deepStrictEqual(cc71?.failing ?? [], [])
					assert.isFalse(
						Arr.some(
							cc71?.coverage ?? [],
							(entry) => entry.key === "dependency_scanning" && entry.present,
						),
					)
				}).pipe(Effect.provide(world.layer))
			}
		}
		{
			// counts a connected Fleet server as evidence only once its policies have been read
			for (const findingsSyncedAt of [null, 1]) {
				const world = makeWorld()
				yield* Effect.gen(function* () {
					const database = yield* Database
					yield* database.execute((db) =>
						db.run(
							PG.insertInto(FleetConnections).values({
								id: "fleet-1",
								orgId,
								baseUrl: "https://fleet.example.com",
								tokenCiphertext: "c",
								tokenIv: "i",
								tokenTag: "t",
								connectedByUserId: userId,
								findingsSyncedAt,
								createdAt: 1,
								updatedAt: 1,
							}),
						),
					)
					const compliance = yield* ComplianceService
					const iso = yield* compliance.controls(tenant, "iso27001")
					assert.strictEqual(
						statusOf(iso.controls, "A.8.1"),
						findingsSyncedAt === null ? "no_evidence" : "passing",
					)
				}).pipe(Effect.provide(world.layer))
			}
		}
		{
			// tolerates legacy JSONB records in security_audit_findings without failing the code source
			const world = makeWorld()
			yield* Effect.gen(function* () {
				const database = yield* Database
				const targetId = Schema.decodeSync(SecurityAuditTargetId)(
					"2c3d4e5f-6a7b-4c8d-9e0f-1a2b3c4d5e6f",
				)
				const runId = Schema.decodeSync(SecurityAuditRunId)("3d4e5f6a-7b8c-4d9e-af01-2b3c4d5e6f7a")
				yield* database.execute((db) =>
					db.run(
						PG.insertInto(SecurityAuditTargets).values({
							id: targetId,
							orgId,
							repository: "acme/api",
							branch: "main",
							enabled: true,
							profile: "deep",
							scopePaths: [],
							budgetPerRun: 5,
							createdBy: userId,
							createdAt: 1,
							updatedAt: 1,
						}),
					),
				)
				yield* Effect.promise(() =>
					executeSql(
						world.testDb,
						`INSERT INTO security_audit_findings
							(id, org_id, target_id, fingerprint, verdict, overall_severity, record, status,
							 first_seen_run_id, last_seen_run_id, first_seen_ref, last_seen_ref, created_at, updated_at)
						 VALUES
							($1, $2, $3, 'fp-titled', 'confirmed', 'high', '{"legacy":true,"title":"Legacy SQL injection"}'::jsonb, 'open',
							 $4, $4, 'main', 'main', now(), now()),
							($5, $2, $3, 'fp-untitled', 'confirmed', 'critical', '{"legacy":true}'::jsonb, 'open',
							 $4, $4, 'main', 'main', now(), now())`,
						["legacy-1", orgId, targetId, runId, "legacy-2"],
					),
				)
				const compliance = yield* ComplianceService
				const soc2 = yield* compliance.controls(tenant, "soc2")
				assert.isFalse(soc2.unavailable.includes("code"))
				const codeFindings = Arr.flatMap(soc2.controls, (control) =>
					Arr.filter(control.failing, (finding) => finding.source === "code_audit"),
				)
				const titles = new Set(Arr.map(codeFindings, (finding) => finding.title))
				assert.isTrue(titles.has("Legacy SQL injection"))
				assert.isTrue(titles.has("Security audit finding"))
			}).pipe(Effect.provide(world.layer))
		}
		{
			// a runtime whose release dates could not be read is not a runtime that passed
			const statusWith = (releases: Partial<Record<RuntimeProduct, ReadonlyArray<RuntimeRelease>>>) =>
				Effect.gen(function* () {
					const soc2 = yield* (yield* ComplianceService).controls(tenant, "soc2")
					assert.deepStrictEqual(soc2.unavailable, [])
					return statusOf(soc2.controls, "CC7.1")
				}).pipe(Effect.provide(makeWorld(undefined, undefined, warehouseWithNode, releases).layer))
			assert.strictEqual(
				yield* statusWith({
					nodejs: [{ cycle: "22", isEol: false, eolFrom: "2027-04-30", latest: "22.12.0" }],
				}),
				"passing",
			)
			assert.strictEqual(yield* statusWith({}), "no_evidence")
		}
		{
			// refuses an org outside the securityPosture rollout
			const world = makeWorld(
				OrganizationFeatureFlagsService.fixed(DISABLED_ORGANIZATION_FEATURE_FLAGS),
			)
			yield* Effect.gen(function* () {
				const error = yield* Effect.flip((yield* ComplianceService).summary(tenant))
				assert.strictEqual(error._tag, "@maple/http/errors/ComplianceDisabledError")
			}).pipe(Effect.provide(world.layer))
		}
		{
			// opens for an org outside the rollout that holds a security product plan
			const world = makeWorld(
				OrganizationFeatureFlagsService.fixed(DISABLED_ORGANIZATION_FEATURE_FLAGS),
				true,
			)
			yield* Effect.gen(function* () {
				const summary = yield* (yield* ComplianceService).summary(tenant)
				assert.isAbove(summary.frameworks.length, 0)
			}).pipe(Effect.provide(world.layer))
		}
	}),
)
