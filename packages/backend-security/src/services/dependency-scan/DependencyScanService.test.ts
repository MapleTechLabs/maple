import { assert, describe, it } from "@effect/vitest"
import { DependencyFindingId } from "@maple/domain/dependency-scan"
import { GitCommitSha, VcsRepositoryId, type VcsSyncJob } from "@maple/domain/http"
import { OrgId, UserId } from "@maple/primitives"
import { Effect, Layer, Schema, Array as Arr, String as Str, Option } from "effect"
import { TestClock } from "effect/testing"
import { useFreshTestDb } from "@maple/backend-testing/test-pglite"
import { VcsRepository } from "@maple/backend-vcs/VcsRepository"
import { recordingQueueLayer, testRepoLayer } from "@maple/backend-vcs/__tests__/harness"
import { ALERTING_SYSTEM_USER_ID, systemTenant } from "@maple/backend-core/auth/system-tenant"
import {
	DependencyScanReader,
	DependencyScanService,
	type RunningCommitRow,
	RunningCommits,
	RunningCommitsReadError,
} from "./DependencyScanService"
import { DependencyScanStore, type DependencyScanStoreApi } from "./DependencyScanStore"

const freshDb = useFreshTestDb()

const org = Schema.decodeSync(OrgId)("org_deps")
const admin = Schema.decodeSync(UserId)("user_admin")
const sha = (digit: string) => Schema.decodeSync(GitCommitSha)(Str.repeat(40)(digit))

const tenant = systemTenant(org, ALERTING_SYSTEM_USER_ID)

/** What telemetry says services ran; `undefined` makes the read fail. */
interface Telemetry {
	rows: ReadonlyArray<RunningCommitRow> | undefined
}

const serviceFor = (
	sent: Array<VcsSyncJob>,
	telemetry: Telemetry = { rows: [] },
	overrides: Partial<DependencyScanStoreApi> = {},
) => {
	const db = freshDb()
	const store = Layer.effect(
		DependencyScanStore,
		Effect.map(DependencyScanStore, (store) => ({ ...store, ...overrides })),
	).pipe(Layer.provide(DependencyScanStore.layer), Layer.provide(db.layer))
	const vcs = testRepoLayer(db)
	const running = Layer.succeed(RunningCommits, {
		read: () =>
			telemetry.rows === undefined
				? Effect.fail(new RunningCommitsReadError({ message: "warehouse down", cause: undefined }))
				: Effect.succeed(telemetry.rows),
	})
	return Layer.effect(DependencyScanService, DependencyScanService.make).pipe(
		Layer.provideMerge(Layer.mergeAll(store, vcs, recordingQueueLayer(sent), running)),
	)
}

/** One active installation with two repositories; returns the first one's id. */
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
	const repo = (externalRepoId: string, name: string) => ({
		externalRepoId,
		owner: "octo",
		name,
		fullName: `octo/${name}`,
		defaultBranch: "main",
		htmlUrl: `https://github.com/octo/${name}`,
		isPrivate: true,
		isArchived: false,
	})
	yield* vcs.upsertRepositories(installation, [repo("8", "web"), repo("7", "api")])
	const repositories = yield* vcs.listRepositoriesByInstallation(installation.id, "active")
	const api = Option.getOrUndefined(
		Arr.findFirst(repositories, (repository) => repository.fullName === "octo/api"),
	)
	if (api === undefined) return yield* Effect.die("seeding did not store octo/api")
	return api
})

const recordScan = (repositoryId: VcsRepositoryId, commit: string, defaultBranchHead: boolean) =>
	Effect.gen(function* () {
		const store = yield* DependencyScanStore
		// Scans of one repository start at distinct times; "latest" is by start time.
		yield* TestClock.adjust("1 second")
		const scan = yield* store.startScan({
			orgId: org,
			repositoryId,
			commitSha: sha(commit),
			ref: defaultBranchHead ? "main" : null,
			trigger: defaultBranchHead ? "schedule" : "production",
			defaultBranchHead,
		})
		return yield* store.completeScan({
			orgId: org,
			scanId: scan.id,
			lockfiles: [
				{
					path: "bun.lock",
					kind: "bun-lock",
					blobSha: commit,
					packageCount: 1,
					status: "parsed",
					message: null,
				},
			],
			packageCount: 1,
			matches: [
				{
					lockfilePath: "bun.lock",
					ecosystem: "npm",
					packageName: "lodash",
					version: "4.17.15",
					relation: "direct",
					advisoryId: "GHSA-p6mc-m468-83gw",
					aliases: ["CVE-2020-8203"],
					severity: "high",
					summary: "Prototype pollution in lodash",
					fixedIn: "4.17.19",
				},
			],
		})
	})

it.effect("DependencyScanService", () =>
	Effect.gen(function* () {
		{
			// hides the findings of a repository the org no longer has access to
			const sent: Array<VcsSyncJob> = []
			yield* Effect.gen(function* () {
				const service = yield* DependencyScanService
				const vcs = yield* VcsRepository
				const api = yield* seed
				yield* recordScan(api.id, "a", true)
				assert.strictEqual((yield* service.listFindings(tenant, {})).findings.length, 1)
				const [finding] = (yield* service.listFindings(tenant, {})).findings
				yield* vcs.markRepositoryRemoved(api.id)
				assert.deepStrictEqual((yield* service.listFindings(tenant, {})).findings, [])
				if (finding === undefined) return
				const error = yield* Effect.flip(
					service.updateFinding(org, admin, finding.id, { status: "dismissed", reason: "gone" }),
				)
				assert.strictEqual(error._tag, "@maple/http/dependency-scan/DependencyFindingNotFoundError")
			}).pipe(Effect.provide(serviceFor(sent)))
		}
		{
			// names each finding's repository and records who dismissed it and why
			const sent: Array<VcsSyncJob> = []
			yield* Effect.gen(function* () {
				const service = yield* DependencyScanService
				const api = yield* seed
				yield* recordScan(api.id, "a", true)
				const { findings } = yield* service.listFindings(tenant, {})
				assert.deepStrictEqual(
					Arr.map(findings, (finding) => [
						finding.repositoryFullName,
						finding.packageName,
						finding.status,
					]),
					[["octo/api", "lodash", "open"]],
				)
				const [finding] = findings
				if (finding === undefined) return
				const dismissed = yield* service.updateFinding(org, admin, finding.id, {
					status: "dismissed",
					reason: "Only used in a build script",
				})
				assert.deepStrictEqual(
					[dismissed.status, dismissed.statusReason, dismissed.statusChangedBy],
					["dismissed", "Only used in a build script", admin],
				)
				assert.deepStrictEqual((yield* service.listFindings(tenant, { status: "open" })).findings, [])

				const missing = Schema.decodeSync(DependencyFindingId)(Str.repeat(32)("0"))
				const error = yield* Effect.flip(
					service.updateFinding(org, admin, missing, { status: "open" }),
				)
				assert.strictEqual(error._tag, "@maple/http/dependency-scan/DependencyFindingNotFoundError")
			}).pipe(Effect.provide(serviceFor(sent)))
		}
	}),
)

const commitOf = (digit: string) => ({
	sha: Str.repeat(40)(digit),
	message: `commit ${digit}`,
	authorName: null,
	authorEmail: null,
	authorLogin: null,
	authorAvatarUrl: null,
	authoredAt: null,
	committedAt: 1,
	htmlUrl: `https://github.com/octo/api/commit/${Str.repeat(40)(digit)}`,
})

const running = (
	serviceName: string,
	environment: string,
	commit: string,
	spanCount: number,
): RunningCommitRow => ({
	serviceName,
	environment,
	commitSha: commit.length === 1 ? Str.repeat(40)(commit) : commit,
	spanCount,
})

describe("DependencyScanService production", () => {
	it.effect(
		"joins findings to the services running a commit whose scan matched them, and queues unscanned commits",
		() => {
			const sent: Array<VcsSyncJob> = []
			const telemetry: Telemetry = {
				rows: [
					running("api-server", "production", "c", 9000),
					running("worker", "production", "d", 50),
					running("api-server", "staging", "a", 100),
					// Not a commit of a connected repository, and a placeholder revision.
					running("billing", "production", "f", 400),
					running("legacy", "production", "unknown", 10),
				],
			}
			return Effect.gen(function* () {
				const service = yield* DependencyScanService
				const vcs = yield* VcsRepository
				const api = yield* seed
				yield* vcs.upsertCommits(api, [commitOf("a"), commitOf("c"), commitOf("d")])
				yield* recordScan(api.id, "c", false)
				yield* recordScan(api.id, "a", true)

				const { findings, production } = yield* service.listFindings(tenant, {})
				// Services, not rows: api-server runs two commits and counts once.
				assert.deepStrictEqual(production, {
					available: true,
					runningServices: 4,
					linkedServices: 2,
					complete: true,
				})
				assert.deepStrictEqual(
					Arr.map(findings[0]?.production ?? [], (s) => [
						s.serviceName,
						s.environment,
						Str.slice(0, 1)(s.commitSha),
						s.spanCount,
					]),
					[
						["api-server", "production", "c", 9000],
						["api-server", "staging", "a", 100],
					],
				)
				// Only the repositories read queues: the tab fires both reads together.
				assert.deepStrictEqual(sent, [])

				const { repositories } = yield* service.listRepositories(tenant)
				assert.deepStrictEqual(
					Arr.map(sent, (job) =>
						job.kind === "dependency-scan" ? [job.trigger, job.commitSha] : [job.kind],
					),
					[["production", sha("d")]],
				)
				assert.deepStrictEqual(
					Arr.map(repositories[0]?.runningCommits ?? [], (commit) => [
						Str.slice(0, 1)(commit.commitSha),
						commit.scanStatus,
					]),
					[
						["c", "completed"],
						["d", null],
						["a", "completed"],
					],
				)
			}).pipe(Effect.provide(serviceFor(sent, telemetry)))
		},
	)

	it.effect("reads a commit whose matches retention deleted mid-read as never scanned", () => {
		const sent: Array<VcsSyncJob> = []
		const telemetry: Telemetry = { rows: [running("api-server", "production", "c", 10)] }
		// The scan row was read, then the sweep removed it and its matches.
		const deleted = { matchesOfScans: () => Effect.succeed([]) }
		return Effect.gen(function* () {
			const service = yield* DependencyScanService
			const vcs = yield* VcsRepository
			const api = yield* seed
			yield* vcs.upsertCommits(api, [commitOf("c")])
			yield* recordScan(api.id, "c", false)

			const { repositories } = yield* service.listRepositories(tenant)
			assert.deepStrictEqual(
				Arr.map(
					Arr.flatMap(repositories, (repository) => repository.runningCommits),
					(commit) => commit.scanStatus,
				),
				[null],
			)
			assert.strictEqual(sent.length, 1)
			// The findings read says so itself: no service carries a finding, and this one is unknown.
			const reader = yield* DependencyScanReader.make
			const read = yield* reader.listFindings(tenant, {})
			assert.deepStrictEqual(
				Arr.map(read.unscannedServices, (service) => service.serviceName),
				["api-server"],
			)
			// Another repository's services say nothing about the one asked for.
			const other = Schema.decodeSync(VcsRepositoryId)("7a1e0c3b-2f4d-4c8e-9b61-5d2a7e4f1c12")
			assert.deepStrictEqual(
				(yield* reader.listFindings(tenant, { repositoryId: other })).unscannedServices,
				[],
			)
			assert.strictEqual(
				(yield* reader.listFindings(tenant, { repositoryId: api.id })).unscannedServices.length,
				1,
			)
		}).pipe(Effect.provide(serviceFor(sent, telemetry, deleted)))
	})
})
