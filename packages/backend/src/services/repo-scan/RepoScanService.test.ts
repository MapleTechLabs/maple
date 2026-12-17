import { afterEach, assert, describe, it } from "@effect/vitest"
import {
	DISABLED_ORGANIZATION_FEATURE_FLAGS,
	ENABLED_ORGANIZATION_FEATURE_FLAGS,
} from "@maple/domain/organization-feature-flags"
import { GitCommitSha, VcsRepositoryId, type VcsSyncJob } from "@maple/domain/http"
import { OrgId, UserId } from "@maple/primitives"
import { Duration, Effect, Layer, Option, Result, Schema, Array as Arr, String as Str } from "effect"
import { TestClock } from "effect/testing"
import { REPO_SCAN_MANUAL_COOLDOWN_MS } from "@maple/domain/repo-scan"
import { cleanupTestDbs, createTestDb, type TestDb } from "@maple/backend/testing/test-pglite"
import { VcsRepository } from "@maple/backend/services/integrations/vcs/VcsRepository"
import {
	recordingQueueLayer,
	testRepoLayer,
} from "@maple/backend/services/integrations/vcs/__tests__/harness"
import { OrganizationFeatureFlagsService } from "@maple/backend/services/org/OrganizationFeatureFlagsService"
import { SecurityProductAccess } from "@maple/backend/services/security/SecurityProductAccess"
import { SandboxFetcher } from "@maple/backend/platform/bindings"
import { envPorts, SANDBOX_BINDING } from "@maple/backend/platform/env-ports"
import { RepoScanService } from "./RepoScanService"
import { RepoScanStore } from "./RepoScanStore"

const trackedDbs: TestDb[] = []
afterEach(() => cleanupTestDbs(trackedDbs))

const org = Schema.decodeSync(OrgId)("org_repo_scan")
const otherOrg = Schema.decodeSync(OrgId)("org_other")
const admin = Schema.decodeSync(UserId)("user_admin")
const sha = (digit: string) => Schema.decodeSync(GitCommitSha)(Str.repeat(40)(digit))

// A deployment with the sandbox binding, or (`sandbox: false`) one without.
const sandboxPort = (sandbox: boolean) =>
	sandbox
		? envPorts({ [SANDBOX_BINDING]: { fetch: () => Promise.resolve(new Response(null)) } })
		: SandboxFetcher.none

const serviceFor = (sent: Array<VcsSyncJob>, enabled = true, sandbox = true, plan = false) => {
	const db = createTestDb(trackedDbs)
	return Layer.effect(RepoScanService, RepoScanService.make).pipe(
		Layer.provideMerge(
			Layer.mergeAll(
				RepoScanStore.layer.pipe(Layer.provide(db.layer)),
				testRepoLayer(db),
				recordingQueueLayer(sent),
				sandboxPort(sandbox),
				SecurityProductAccess.withPlans(() => plan).pipe(
					Layer.provide(
						OrganizationFeatureFlagsService.fixed(
							enabled
								? ENABLED_ORGANIZATION_FEATURE_FLAGS
								: DISABLED_ORGANIZATION_FEATURE_FLAGS,
						),
					),
				),
			),
		),
	)
}

/** One active installation with one repository; returns it. */
const seed = Effect.gen(function* () {
	const vcs = yield* VcsRepository
	const installation = yield* vcs.upsertInstallation({
		orgId: org,
		provider: "github",
		externalInstallationId: "42",
		accountLogin: "octo",
		accountType: "organization",
		externalAccountId: "100",
		accountAvatarUrl: null,
		repositorySelection: "all",
		installedByUserId: admin,
	})
	yield* vcs.upsertRepositories(installation, [
		{
			externalRepoId: "7",
			owner: "octo",
			name: "api",
			fullName: "octo/api",
			defaultBranch: "main",
			htmlUrl: "https://github.com/octo/api",
			isPrivate: true,
			isArchived: false,
		},
	])
	const [repository] = yield* vcs.listRepositoriesByInstallation(installation.id, "active")
	if (repository === undefined) return yield* Effect.die("seeding did not store octo/api")
	return repository
})

/** A completed scan with one secret and one misconfiguration. */
const recordScan = (repositoryId: VcsRepositoryId, orgId: OrgId = org) =>
	Effect.gen(function* () {
		const store = yield* RepoScanStore
		const started = yield* store.startScan({
			orgId,
			repositoryId,
			commitSha: sha("a"),
			ref: "main",
			trigger: "push",
			secretBaseSha: null,
		})
		return yield* store.completeScan({
			orgId,
			scanId: started.id,
			secretMode: "full",
			secretStatus: "complete",
			secrets: [
				{
					ruleId: "aws-access-token",
					description: "AWS access key",
					severity: "critical",
					filePath: "config.ini",
					startLine: 1,
					endLine: 1,
					commitSha: sha("1"),
					authoredAt: 1,
					fingerprint: `${sha("1")}:config.ini:aws-access-token:1`,
				},
			],
			misconfigurations: [
				{
					ruleId: "AWS-0086",
					title: "S3 Access block should block public ACL",
					description: null,
					severity: "high",
					filePath: "infra/main.tf",
					startLine: 7,
					endLine: 7,
					resolution: "Enable blocking any PUT calls with a public ACL specified",
					resourceType: "terraform",
					resource: "aws_s3_bucket_public_access_block.assets",
					primaryUrl: null,
				},
			],
			misconfigurationsComplete: true,
		})
	})

describe("RepoScanService", () => {
	it.effect("lists repositories with their latest scan and open findings per kind", () => {
		const sent: Array<VcsSyncJob> = []
		return Effect.gen(function* () {
			const service = yield* RepoScanService
			const repository = yield* seed
			const scan = yield* recordScan(repository.id)
			const { repositories } = yield* service.listRepositories(org)
			assert.deepStrictEqual(
				Arr.map(repositories, (r) => [
					r.fullName,
					r.latestScan?.id,
					r.openSecrets,
					r.openMisconfigurations,
				]),
				[["octo/api", scan.id, 1, 1]],
			)
			const secrets = yield* service.listFindings(org, { kind: "secret" })
			assert.deepStrictEqual(
				Arr.map(secrets.findings, (f) => [f.kind, f.repositoryFullName, f.repositoryHtmlUrl]),
				[["secret", "octo/api", "https://github.com/octo/api"]],
			)
		}).pipe(Effect.provide(serviceFor(sent)))
	})

	it.effect("serves an org outside the rollout that holds a security product plan", () => {
		const sent: Array<VcsSyncJob> = []
		return Effect.gen(function* () {
			const service = yield* RepoScanService
			yield* seed
			const listed = yield* service.listRepositories(org)
			assert.strictEqual(listed.repositories.length, 1)
		}).pipe(Effect.provide(serviceFor(sent, false, true, true)))
	})

	it.effect("refuses every endpoint for an org outside the securityPosture rollout", () => {
		const sent: Array<VcsSyncJob> = []
		const failureTag = <A, E extends { readonly _tag: string }>(effect: Effect.Effect<A, E>) =>
			Effect.map(Effect.result(effect), (result) =>
				Result.isFailure(result) ? result.failure._tag : "ok",
			)
		return Effect.gen(function* () {
			const service = yield* RepoScanService
			const repository = yield* seed
			const tags = yield* Effect.all([
				failureTag(service.listRepositories(org)),
				failureTag(service.listFindings(org, { kind: "secret" })),
				failureTag(service.requestScan(org, repository.id)),
			])
			assert.deepStrictEqual(tags, [
				"@maple/http/repo-scan/RepoScanForbiddenError",
				"@maple/http/repo-scan/RepoScanForbiddenError",
				"@maple/http/repo-scan/RepoScanForbiddenError",
			])
			assert.deepStrictEqual(sent, [])
		}).pipe(Effect.provide(serviceFor(sent, false)))
	})

	it.effect("queues a manual scan of a connected repository and refuses an unknown one", () => {
		const sent: Array<VcsSyncJob> = []
		return Effect.gen(function* () {
			const service = yield* RepoScanService
			const repository = yield* seed
			assert.deepStrictEqual(yield* service.requestScan(org, repository.id), { queued: true })
			assert.deepStrictEqual(sent, [
				{
					kind: "repo-scan",
					provider: "github",
					externalInstallationId: "42",
					externalRepoId: "7",
					trigger: "manual",
				},
			])
			const unknown = yield* Effect.result(
				service.requestScan(
					org,
					Schema.decodeSync(VcsRepositoryId)("0b0c1a52-4d8e-4b6a-9b1e-2a3c4d5e6f70"),
				),
			)
			assert.isTrue(
				Result.isFailure(unknown) &&
					unknown.failure._tag === "@maple/http/repo-scan/RepoScanRepositoryNotFoundError",
			)
		}).pipe(Effect.provide(serviceFor(sent)))
	})

	it.effect("refuses Scan now while a scan runs and moments after one, then queues again", () => {
		const sent: Array<VcsSyncJob> = []
		return Effect.gen(function* () {
			const service = yield* RepoScanService
			const store = yield* RepoScanStore
			const repository = yield* seed
			const running = yield* store.startScan({
				orgId: org,
				repositoryId: repository.id,
				commitSha: sha("a"),
				ref: "main",
				trigger: "push",
				secretBaseSha: null,
			})
			const conflict = Effect.map(Effect.flip(service.requestScan(org, repository.id)), (error) =>
				error._tag === "@maple/http/repo-scan/RepoScanConflictError" ? error.reason : error._tag,
			)
			assert.strictEqual(yield* conflict, "running")
			yield* store.failScan({ orgId: org, scanId: running.id, error: "boom" })
			assert.strictEqual(yield* conflict, "cooldown")
			yield* TestClock.adjust(Duration.millis(REPO_SCAN_MANUAL_COOLDOWN_MS))
			assert.deepStrictEqual(yield* service.requestScan(org, repository.id), { queued: true })
			assert.strictEqual(sent.length, 1)
		}).pipe(Effect.provide(serviceFor(sent)))
	})

	it.effect("refuses Scan now and says so on a deployment without the sandbox", () => {
		const sent: Array<VcsSyncJob> = []
		return Effect.gen(function* () {
			const service = yield* RepoScanService
			const repository = yield* seed
			const listed = yield* service.listRepositories(org)
			assert.strictEqual(listed.scanAvailable, false)
			const error = yield* Effect.flip(service.requestScan(org, repository.id))
			assert.deepStrictEqual(
				[
					error._tag,
					error._tag === "@maple/http/repo-scan/RepoScanConflictError" ? error.reason : null,
				],
				["@maple/http/repo-scan/RepoScanConflictError", "no_sandbox"],
			)
			assert.deepStrictEqual(sent, [])
		}).pipe(Effect.provide(serviceFor(sent, true, false)))
	})

	it.effect("triages a finding with who and why, and refuses another org's", () => {
		const sent: Array<VcsSyncJob> = []
		return Effect.gen(function* () {
			const service = yield* RepoScanService
			const repository = yield* seed
			yield* recordScan(repository.id)
			const [secret] = (yield* service.listFindings(org, { kind: "secret" })).findings
			assert.isDefined(secret)
			if (secret === undefined) return
			const { finding: triaged, previousStatus } = yield* service.updateFinding(org, admin, secret.id, {
				status: "dismissed",
				reason: "rotated on 2026-11-30",
			})
			assert.strictEqual(previousStatus, "open")
			assert.deepStrictEqual(
				[triaged.status, triaged.statusReason, triaged.statusChangedBy, triaged.repositoryFullName],
				["dismissed", "rotated on 2026-11-30", admin, "octo/api"],
			)
			const foreign = yield* Effect.result(
				service.updateFinding(otherOrg, admin, secret.id, { status: "accepted_risk" }),
			)
			assert.isTrue(
				Result.isFailure(foreign) &&
					foreign.failure._tag === "@maple/http/repo-scan/RepoScanFindingNotFoundError",
			)
			const open = yield* service.listFindings(org, { kind: "secret", status: "open" })
			assert.deepStrictEqual(open.findings, [])
			const store = yield* RepoScanStore
			const row = yield* store.getFinding({ orgId: org, id: secret.id })
			assert.strictEqual(Option.getOrUndefined(row)?.status, "dismissed")
		}).pipe(Effect.provide(serviceFor(sent)))
	})
})
