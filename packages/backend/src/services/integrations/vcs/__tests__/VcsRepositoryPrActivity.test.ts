import { afterEach, assert, describe, it } from "@effect/vitest"
import { Array as Arr, Effect } from "effect"
import { cleanupTestDbs, createTestDb, queryFirstRow, type TestDb } from "@maple/backend/testing/test-pglite"
import { VcsRepository } from "@maple/backend/services/integrations/vcs/VcsRepository"
import {
	asOrgId,
	asUserId,
	installationFor,
	markRemovedFor,
	repoFor,
	testRepoLayer,
	upsertReposFor,
} from "./harness"

const trackedDbs: TestDb[] = []
afterEach(() => cleanupTestDbs(trackedDbs))

const DAY = 86_400_000
const NOW = Date.UTC(2026, 11, 12, 15)

const seed = Effect.fn(function* (orgId: ReturnType<typeof asOrgId>) {
	const repo = yield* VcsRepository
	yield* repo.upsertInstallation({
		orgId,
		provider: "github",
		externalInstallationId: "42",
		accountLogin: "octo",
		accountType: "organization",
		externalAccountId: "100",
		accountAvatarUrl: null,
		repositorySelection: "all",
		installedByUserId: asUserId("user_1"),
	})
	yield* upsertReposFor(
		repo,
		"42",
		Arr.map(["api", "web", "docs"], (name, index) => ({
			externalRepoId: String(index + 1),
			owner: "octo",
			name,
			fullName: `octo/${name}`,
			defaultBranch: "main",
			htmlUrl: `https://github.com/octo/${name}`,
			isPrivate: true,
			isArchived: false,
		})),
	)
	return {
		repo,
		api: yield* repoFor(repo, orgId, "1"),
		web: yield* repoFor(repo, orgId, "2"),
		docs: yield* repoFor(repo, orgId, "3"),
	}
})

describe("VcsRepository pull request activity", () => {
	it.effect("counts opened pull requests per repository and UTC day, and reads a window of days", () => {
		const testDb = createTestDb(trackedDbs)
		return Effect.gen(function* () {
			const orgId = asOrgId("org_activity")
			const { repo, api, web } = yield* seed(orgId)
			yield* repo.recordPullRequestOpened(orgId, api.id, NOW)
			yield* repo.recordPullRequestOpened(orgId, api.id, NOW - 3_600_000)
			yield* repo.recordPullRequestOpened(orgId, api.id, NOW - 6 * DAY)
			// Outside a 7-day window that starts 6 days back.
			yield* repo.recordPullRequestOpened(orgId, api.id, NOW - 7 * DAY)
			yield* repo.recordPullRequestOpened(orgId, web.id, NOW - DAY)

			const rows = yield* Effect.promise(() =>
				queryFirstRow<{ n: number }>(
					testDb,
					"SELECT count(*)::int AS n FROM vcs_repository_pr_activity",
				),
			)
			assert.strictEqual(rows?.n, 4)

			const opened = yield* repo.pullRequestsOpenedByRepository(orgId, NOW - 6 * DAY)
			assert.strictEqual(opened.get(api.id), 3)
			assert.strictEqual(opened.get(web.id), 1)

			// Another org reads nothing of this one.
			const other = yield* repo.pullRequestsOpenedByRepository(asOrgId("org_other"), NOW - 6 * DAY)
			assert.strictEqual(other.size, 0)
		}).pipe(Effect.provide(testRepoLayer(testDb)))
	})

	it.effect("switches review on for many repositories and leaves other orgs alone", () => {
		const testDb = createTestDb(trackedDbs)
		return Effect.gen(function* () {
			const orgId = asOrgId("org_bulk")
			const { repo, api, web, docs } = yield* seed(orgId)
			yield* repo.setPrReviewEnabledMany(orgId, [api.id, web.id], true)
			yield* repo.setPrReviewEnabledMany(asOrgId("org_other"), [docs.id], true)
			const after = yield* repo.getRepositoriesByIds(orgId, [api.id, web.id, docs.id])
			const enabled = new Map(Arr.map(after, (r) => [r.id, r.prReviewEnabled] as const))
			assert.strictEqual(enabled.get(api.id), true)
			assert.strictEqual(enabled.get(web.id), true)
			assert.strictEqual(enabled.get(docs.id), false)
		}).pipe(Effect.provide(testRepoLayer(testDb)))
	})

	it.effect("purging a repository or its installation deletes its activity", () => {
		const testDb = createTestDb(trackedDbs)
		const count = () =>
			Effect.promise(() =>
				queryFirstRow<{ n: number }>(
					testDb,
					"SELECT count(*)::int AS n FROM vcs_repository_pr_activity",
				),
			).pipe(Effect.map((row) => row?.n ?? 0))
		return Effect.gen(function* () {
			const orgId = asOrgId("org_purge")
			const { repo, api, web } = yield* seed(orgId)
			yield* repo.recordPullRequestOpened(orgId, api.id, NOW)
			yield* repo.recordPullRequestOpened(orgId, web.id, NOW)
			assert.ok(yield* repo.purgeRepository(orgId, api.id))
			assert.strictEqual(yield* count(), 1)
			const installation = yield* installationFor(repo, "42")
			yield* repo.purgeInstallation(orgId, installation.id)
			assert.strictEqual(yield* count(), 0)
		}).pipe(Effect.provide(testRepoLayer(testDb)))
	})

	it.effect("a removed repository keeps its row and still reads its activity", () => {
		const testDb = createTestDb(trackedDbs)
		return Effect.gen(function* () {
			const orgId = asOrgId("org_removed")
			const { repo, docs } = yield* seed(orgId)
			yield* repo.recordPullRequestOpened(orgId, docs.id, NOW)
			yield* markRemovedFor(repo, orgId, "3")
			const opened = yield* repo.pullRequestsOpenedByRepository(orgId, NOW - 6 * DAY)
			assert.strictEqual(opened.get(docs.id), 1)
		}).pipe(Effect.provide(testRepoLayer(testDb)))
	})
})
