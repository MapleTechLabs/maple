import { afterEach, assert, it } from "@effect/vitest"
import { GitCommitSha, VcsRepositoryId } from "@maple/domain/http/vcs"
import { OrgId } from "@maple/primitives"
import { Effect, Layer, Schema, String as Str } from "effect"
import { cleanupTestDbs, createTestDb, type TestDb } from "@maple/backend/testing/test-pglite"
import { DependencyScanStore } from "../dependency-scan/DependencyScanStore"
import { RepoScanStore } from "../repo-scan/RepoScanStore"

const trackedDbs: TestDb[] = []
afterEach(() => cleanupTestDbs(trackedDbs))

const orgId = Schema.decodeSync(OrgId)("org_a")
const otherOrg = Schema.decodeSync(OrgId)("org_b")
const repositoryId = Schema.decodeSync(VcsRepositoryId)("7f0c1a52-4d8e-4b6a-9b1e-2a3c4d5e6f70")
const otherRepo = Schema.decodeSync(VcsRepositoryId)("8f0c1a52-4d8e-4b6a-9b1e-2a3c4d5e6f70")
const start = {
	orgId,
	repositoryId,
	commitSha: Schema.decodeSync(GitCommitSha)(Str.repeat(40)("a")),
	ref: "main",
	trigger: "push",
} as const

it.effect("both scanners scope expiry by org, repository and strict cutoff and settle only once", () =>
	Effect.gen(function* () {
		const repository = yield* RepoScanStore
		const dependency = yield* DependencyScanStore
		const repoScan = yield* repository.startScan({ ...start, secretBaseSha: null })
		const depScan = yield* dependency.startScan({ ...start, defaultBranchHead: true })
		for (const [store, scan] of [
			[repository, repoScan],
			[dependency, depScan],
		] as const) {
			const stale = { orgId, repositoryId, startedBefore: scan.startedAt + 1 }
			assert.strictEqual(yield* store.failAbandonedScans({ ...stale, orgId: otherOrg }), 0)
			assert.strictEqual(yield* store.failAbandonedScans({ ...stale, repositoryId: otherRepo }), 0)
			assert.strictEqual(
				yield* store.failAbandonedScans({ ...stale, startedBefore: scan.startedAt }),
				0,
			)
			assert.strictEqual(yield* store.failAbandonedScans(stale), 1)
			assert.strictEqual(yield* store.failAbandonedScans(stale), 0)
		}
		const repoError = yield* Effect.flip(
			repository.failScan({ orgId, scanId: repoScan.id, error: "late" }),
		)
		const depError = yield* Effect.flip(dependency.failScan({ orgId, scanId: depScan.id, error: "late" }))
		assert.strictEqual(repoError._tag, "@maple/repo-scan/RepoScanNotRunningError")
		assert.strictEqual(depError._tag, "@maple/dependency-scan/DependencyScanNotRunningError")
	}).pipe(
		Effect.provide(
			Layer.merge(RepoScanStore.layer, DependencyScanStore.layer).pipe(
				Layer.provide(createTestDb(trackedDbs).layer),
			),
		),
	),
)
