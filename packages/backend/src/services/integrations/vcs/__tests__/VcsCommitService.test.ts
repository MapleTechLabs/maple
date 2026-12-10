import { afterEach, assert, describe, it } from "@effect/vitest"
import { nth } from "@maple/backend/testing/nth"
import {
	IntegrationsNotConnectedError,
	type OrgId,
	VcsCommitNotFoundError,
	VcsCommitShaInvalidError,
} from "@maple/domain/http"
import { Effect, Layer, Schema, Array as Arr, String as Str, Option, Order } from "effect"
import { cleanupTestDbs, createTestDb, type TestDb, testEdgeCache } from "@maple/backend/testing/test-pglite"
import { GithubAppClient } from "@maple/backend/services/integrations/vcs/vendor/github/GithubAppClient"
import type { HttpClient } from "effect/http"
import { GithubProvider } from "@maple/backend/services/integrations/vcs/vendor/github/GithubProvider"
import { VcsCommitService } from "@maple/backend/services/integrations/vcs/VcsCommitService"
import { VcsProviderRegistry } from "@maple/backend/services/integrations/vcs/VcsProviderRegistry"
import { VcsRepository } from "@maple/backend/services/integrations/vcs/VcsRepository"
import {
	asOrgId,
	asUserId,
	expectSome,
	findError,
	GITHUB_APP_CONFIG,
	fakeGithubHttp,
	jsonResponse,
	testEnv,
	type VcsRepo,
} from "./harness"
import { decodeGitCommitSha } from "./fixtures"

const trackedDbs: TestDb[] = []
afterEach(() => cleanupTestDbs(trackedDbs))

const commitBody = (sha: string) => ({
	sha,
	html_url: `https://github.com/octo/repo/commit/${sha}`,
	commit: {
		message: "Fix the thing\n\nlonger body",
		author: { name: "Octo Cat", email: "octo@example.com", date: "2026-06-01T00:00:00Z" },
		committer: { name: "Octo Cat", email: "octo@example.com", date: "2026-06-02T00:00:00Z" },
	},
	author: { login: "octocat", avatar_url: "https://avatars/u/1" },
})

// HttpClient seam: access-token POSTs always succeed; commit GETs return the canned
// body or 404 based on `resolvable`. Counts GETs so tests can verify the negative cache.
const routedHttp = (resolvable: (repoName: string, sha: string) => boolean) => {
	const calls = { commitGets: 0 }
	const layer = fakeGithubHttp(({ url, method }) => {
		if (Str.includes("/access_tokens")(url) && method === "POST") {
			return jsonResponse({ token: "ghs_test", expires_at: "2999-01-01T00:00:00Z" })
		}
		const commitMatch = Str.match(/\/repos\/[^/]+\/([^/]+)\/commits\/([0-9a-fA-F]+)/)(url)
		if (Option.isSome(commitMatch)) {
			const match = commitMatch.value
			calls.commitGets += 1
			const repoName = nth(match, 1)
			const sha = nth(match, 2)
			return resolvable(repoName, Str.toLowerCase(sha))
				? jsonResponse(commitBody(Str.toLowerCase(sha)))
				: jsonResponse({ message: "No commit found for SHA" }, { status: 404 })
		}
		return jsonResponse({ message: `unexpected ${method} ${url}` }, { status: 500 })
	})
	return { layer, calls }
}

// Full layer stack over an in-memory PGlite + stubbed HttpClient. `data` appears in
// both the service deps and the returned merge so Effect memoizes one shared repo
// instance.
const commitLayer = (testDb: TestDb, http: Layer.Layer<HttpClient.HttpClient>) => {
	const env = testEnv(GITHUB_APP_CONFIG)
	const data = VcsRepository.layer.pipe(Layer.provide(testDb.layer), Layer.provide(env))
	const githubAppClient = Layer.effect(GithubAppClient, GithubAppClient.make).pipe(
		Layer.provide(http),
		Layer.provide(env),
	)
	const provider = Layer.effect(GithubProvider, GithubProvider.make).pipe(
		Layer.provide(Layer.mergeAll(env, githubAppClient)),
	)
	const registry = Layer.effect(VcsProviderRegistry, VcsProviderRegistry.make).pipe(Layer.provide(provider))
	const service = Layer.effect(VcsCommitService, VcsCommitService.make).pipe(
		Layer.provide(Layer.mergeAll(data, registry, testEdgeCache(testDb))),
	)
	return Layer.mergeAll(service, data)
}

const seed = (repo: VcsRepo, orgId: OrgId, repos: ReadonlyArray<{ externalRepoId: string; name: string }>) =>
	Effect.gen(function* () {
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
		const inst = expectSome(yield* repo.resolveInstallation("github", "42"))
		yield* repo.upsertRepositories(
			inst,
			Arr.map(repos, (r) => ({
				externalRepoId: r.externalRepoId,
				owner: "octo",
				name: r.name,
				fullName: `octo/${r.name}`,
				defaultBranch: "main",
				htmlUrl: `https://github.com/octo/${r.name}`,
				isPrivate: false,
				isArchived: false,
			})),
		)
	})

describe("VcsCommitService.resolveCommitDetail", () => {
	it.effect("returns a stored commit without calling the provider", () => {
		const testDb = createTestDb(trackedDbs)
		const { layer, calls } = routedHttp(() => false)
		const SHA = Str.repeat(40)("a")
		return Effect.gen(function* () {
			const svc = yield* VcsCommitService
			const repo = yield* VcsRepository
			const orgId = asOrgId("org_test")
			yield* seed(repo, orgId, [{ externalRepoId: "7", name: "repo" }])
			const r = expectSome(yield* repo.resolveRepository(orgId, "github", "7"))
			yield* repo.upsertCommits(r, [
				{
					sha: SHA,
					message: "stored message",
					authorName: "Stored Author",
					authorEmail: "s@example.com",
					authorLogin: "storedlogin",
					authorAvatarUrl: null,
					authoredAt: 1000,
					committedAt: 2000,
					htmlUrl: `https://github.com/octo/repo/commit/${SHA}`,
				},
			])

			const detail = yield* svc.resolveCommitDetail(orgId, SHA)
			assert.strictEqual(detail.resolved, "stored")
			assert.strictEqual(detail.sha, SHA)
			assert.strictEqual(detail.message, "stored message")
			assert.strictEqual(detail.repoFullName, "octo/repo")
			assert.strictEqual(calls.commitGets, 0)
		}).pipe(Effect.provide(commitLayer(testDb, layer)))
	})

	it.effect("uppercase SHA resolves the same stored commit (normalized)", () => {
		const testDb = createTestDb(trackedDbs)
		const { layer } = routedHttp(() => false)
		const SHA = Str.repeat(40)("a")
		return Effect.gen(function* () {
			const svc = yield* VcsCommitService
			const repo = yield* VcsRepository
			const orgId = asOrgId("org_test")
			yield* seed(repo, orgId, [{ externalRepoId: "7", name: "repo" }])
			const r = expectSome(yield* repo.resolveRepository(orgId, "github", "7"))
			yield* repo.upsertCommits(r, [
				{
					sha: SHA,
					message: "m",
					authorName: null,
					authorEmail: null,
					authorLogin: null,
					authorAvatarUrl: null,
					authoredAt: null,
					committedAt: 1,
					htmlUrl: `https://github.com/octo/repo/commit/${SHA}`,
				},
			])
			const detail = yield* svc.resolveCommitDetail(orgId, Str.repeat(40)("A"))
			assert.strictEqual(detail.resolved, "stored")
			assert.strictEqual(detail.sha, SHA)
		}).pipe(Effect.provide(commitLayer(testDb, layer)))
	})

	it.effect(
		"fetches an unstored commit from the provider, persists it, then serves it from storage",
		() => {
			const testDb = createTestDb(trackedDbs)
			const { layer, calls } = routedHttp((name) => name === "repo")
			const SHA = Str.repeat(40)("c")
			return Effect.gen(function* () {
				const svc = yield* VcsCommitService
				const repo = yield* VcsRepository
				const orgId = asOrgId("org_test")
				// One repo 404s and one resolves: a 404 never ends the probe. Repos are asked
				// concurrently and the first hit stops the rest, so the call count is not fixed.
				yield* seed(repo, orgId, [
					{ externalRepoId: "6", name: "other" },
					{ externalRepoId: "7", name: "repo" },
				])

				const detail = yield* svc.resolveCommitDetail(orgId, SHA)
				assert.strictEqual(detail.resolved, "fetched")
				assert.strictEqual(detail.sha, SHA)
				assert.strictEqual(detail.repoFullName, "octo/repo")
				assert.strictEqual(detail.authorLogin, "octocat")
				assert.strictEqual(Str.split("\n")(detail.message)[0], "Fix the thing")

				// It was persisted: now stored, no further provider calls.
				const before = calls.commitGets
				const stored = expectSome(yield* repo.findCommitBySha(orgId, decodeGitCommitSha(SHA)))
				assert.strictEqual(
					stored.repositoryId,
					expectSome(yield* repo.resolveRepository(orgId, "github", "7")).id,
				)
				const second = yield* svc.resolveCommitDetail(orgId, SHA)
				assert.strictEqual(second.resolved, "stored")
				assert.strictEqual(calls.commitGets, before)
			}).pipe(Effect.provide(commitLayer(testDb, layer)))
		},
	)

	it.effect("returns VcsCommitNotFoundError when no repo has the SHA, and caches the miss", () => {
		const testDb = createTestDb(trackedDbs)
		const { layer, calls } = routedHttp(() => false)
		const SHA = Str.repeat(40)("d")
		return Effect.gen(function* () {
			const svc = yield* VcsCommitService
			const repo = yield* VcsRepository
			const orgId = asOrgId("org_test")
			yield* seed(repo, orgId, [{ externalRepoId: "7", name: "repo" }])

			const exit = yield* svc.resolveCommitDetail(orgId, SHA).pipe(Effect.exit)
			assert.ok(Schema.is(VcsCommitNotFoundError)(findError(exit)))
			const afterFirst = calls.commitGets
			assert.ok(afterFirst >= 1)

			// Second lookup is served from the negative cache — no new provider probe.
			const exit2 = yield* svc.resolveCommitDetail(orgId, SHA).pipe(Effect.exit)
			assert.ok(Schema.is(VcsCommitNotFoundError)(findError(exit2)))
			assert.strictEqual(calls.commitGets, afterFirst)
		}).pipe(Effect.provide(commitLayer(testDb, layer)))
	})

	it.effect("rejects a non-40-hex SHA with VcsCommitShaInvalidError before any provider call", () => {
		const testDb = createTestDb(trackedDbs)
		const { layer, calls } = routedHttp(() => true)
		return Effect.gen(function* () {
			const svc = yield* VcsCommitService
			const repo = yield* VcsRepository
			const orgId = asOrgId("org_test")
			yield* seed(repo, orgId, [{ externalRepoId: "7", name: "repo" }])

			for (const bad of ["abc1234", "not-a-sha", Str.repeat(40)("g"), Str.repeat(39)("a")]) {
				const exit = yield* svc.resolveCommitDetail(orgId, bad).pipe(Effect.exit)
				assert.ok(
					Schema.is(VcsCommitShaInvalidError)(findError(exit)),
					`expected invalid-sha error for "${bad}"`,
				)
			}
			assert.strictEqual(calls.commitGets, 0)
		}).pipe(Effect.provide(commitLayer(testDb, layer)))
	})

	it.effect("returns IntegrationsNotConnectedError when the org has no active installation", () => {
		const testDb = createTestDb(trackedDbs)
		const { layer } = routedHttp(() => true)
		const SHA = Str.repeat(40)("e")
		return Effect.gen(function* () {
			const svc = yield* VcsCommitService
			const orgId = asOrgId("org_test")
			const exit = yield* svc.resolveCommitDetail(orgId, SHA).pipe(Effect.exit)
			assert.ok(Schema.is(IntegrationsNotConnectedError)(findError(exit)))
		}).pipe(Effect.provide(commitLayer(testDb, layer)))
	})
})

describe("VcsCommitService.resolveCommitDetails", () => {
	const seedCommits = (repo: VcsRepo, orgId: OrgId, shas: ReadonlyArray<string>) =>
		Effect.gen(function* () {
			yield* seed(repo, orgId, [{ externalRepoId: "7", name: "repo" }])
			const r = expectSome(yield* repo.resolveRepository(orgId, "github", "7"))
			yield* repo.upsertCommits(
				r,
				Arr.map(shas, (sha) => ({
					sha,
					message: `msg ${Str.slice(0, 4)(sha)}\n\nbody`,
					authorName: "Stored Author",
					authorEmail: "s@example.com",
					authorLogin: "storedlogin",
					authorAvatarUrl: null,
					authoredAt: 1000,
					committedAt: 2000,
					htmlUrl: `https://github.com/octo/repo/commit/${sha}`,
				})),
			)
		})

	it.effect("resolves every stored SHA without touching the provider", () => {
		const testDb = createTestDb(trackedDbs)
		const { layer, calls } = routedHttp(() => false)
		const SHAS = Arr.map(["a", "b", "c"], (c) => Str.repeat(40)(c))
		return Effect.gen(function* () {
			const svc = yield* VcsCommitService
			const repo = yield* VcsRepository
			const orgId = asOrgId("org_test")
			yield* seedCommits(repo, orgId, SHAS)

			const details = yield* svc.resolveCommitDetails(orgId, SHAS)
			assert.strictEqual(details.length, 3)
			assert.deepStrictEqual(
				Arr.sort(
					Arr.map(details, (d) => d.sha),
					Order.String,
				),
				Arr.sort(SHAS, Order.String),
			)
			assert.ok(Arr.every(details, (d) => d.resolved === "stored"))
			assert.strictEqual(nth(details, 0).repoFullName, "octo/repo")
			// The whole batch must be two reads, not one per SHA.
			assert.strictEqual(calls.commitGets, 0)
		}).pipe(Effect.provide(commitLayer(testDb, layer)))
	})

	it.effect("drops unresolvable SHAs instead of failing the batch", () => {
		const testDb = createTestDb(trackedDbs)
		// Nothing resolves at the provider, so the unknown SHA 404s.
		const { layer } = routedHttp(() => false)
		const STORED = Str.repeat(40)("a")
		return Effect.gen(function* () {
			const svc = yield* VcsCommitService
			const repo = yield* VcsRepository
			const orgId = asOrgId("org_test")
			yield* seedCommits(repo, orgId, [STORED])

			const details = yield* svc.resolveCommitDetails(orgId, [
				STORED,
				Str.repeat(40)("f"), // valid shape, no repo has it
				"not-a-sha", // invalid shape
				"",
			])
			assert.deepStrictEqual(
				Arr.map(details, (d) => d.sha),
				[STORED],
			)
		}).pipe(Effect.provide(commitLayer(testDb, layer)))
	})

	it.effect("dedupes repeated SHAs", () => {
		const testDb = createTestDb(trackedDbs)
		const { layer } = routedHttp(() => false)
		const SHA = Str.repeat(40)("a")
		return Effect.gen(function* () {
			const svc = yield* VcsCommitService
			const repo = yield* VcsRepository
			const orgId = asOrgId("org_test")
			yield* seedCommits(repo, orgId, [SHA])

			const details = yield* svc.resolveCommitDetails(orgId, [SHA, SHA, SHA])
			assert.strictEqual(details.length, 1)
		}).pipe(Effect.provide(commitLayer(testDb, layer)))
	})

	it.effect("caps how many unknown SHAs it probes against the provider", () => {
		const testDb = createTestDb(trackedDbs)
		// Everything resolves upstream, so only the cap limits the probe count.
		const { layer, calls } = routedHttp(() => true)
		// 12 distinct valid SHAs, none stored — above the BULK_PROBE_LIMIT of 8.
		const SHAS = Arr.map(Str.split("")("0123456789ab"), (c) => Str.repeat(40)(c))
		return Effect.gen(function* () {
			const svc = yield* VcsCommitService
			const repo = yield* VcsRepository
			const orgId = asOrgId("org_test")
			yield* seed(repo, orgId, [{ externalRepoId: "7", name: "repo" }])

			const details = yield* svc.resolveCommitDetails(orgId, SHAS)
			assert.strictEqual(details.length, 8)
			assert.strictEqual(calls.commitGets, 8)
		}).pipe(Effect.provide(commitLayer(testDb, layer)))
	})
})

describe("VcsCommitService.resolveCommitRanges", () => {
	// Five commits on one repo, a..e, committed at 1000..5000.
	const SHAS = Arr.map(["a", "b", "c", "d", "e"], (c) => Str.repeat(40)(c))
	const seedHistory = (repo: VcsRepo, orgId: OrgId) =>
		Effect.gen(function* () {
			yield* seed(repo, orgId, [{ externalRepoId: "7", name: "repo" }])
			const r = expectSome(yield* repo.resolveRepository(orgId, "github", "7"))
			yield* repo.upsertCommits(
				r,
				Arr.map(SHAS, (sha, index) => ({
					sha,
					message: `commit ${index}`,
					authorName: null,
					authorEmail: null,
					authorLogin: null,
					authorAvatarUrl: null,
					authoredAt: null,
					committedAt: (index + 1) * 1000,
					htmlUrl: `https://github.com/octo/repo/commit/${sha}`,
				})),
			)
		})

	it.effect("lists what shipped after the base up to the head, newest first", () => {
		const testDb = createTestDb(trackedDbs)
		const { layer, calls } = routedHttp(() => false)
		return Effect.gen(function* () {
			const svc = yield* VcsCommitService
			const repo = yield* VcsRepository
			const orgId = asOrgId("org_test")
			yield* seedHistory(repo, orgId)

			const ranges = yield* svc.resolveCommitRanges(
				orgId,
				[
					{ base: nth(SHAS, 0), head: nth(SHAS, 4) },
					{ base: nth(SHAS, 2), head: nth(SHAS, 3) },
				],
				{ limit: 2 },
			)
			const wide = nth(ranges, 0)
			const narrow = nth(ranges, 1)
			assert.strictEqual(wide.status, "resolved")
			assert.strictEqual(wide.totalCount, 4)
			assert.deepStrictEqual(
				Arr.map(wide.commits, (c) => c.sha),
				[SHAS[4], SHAS[3]],
			)
			assert.strictEqual(wide.repoFullName, "octo/repo")
			assert.strictEqual(narrow.totalCount, 1)
			assert.strictEqual(nth(narrow.commits, 0).sha, nth(SHAS, 3))
			assert.strictEqual(calls.commitGets, 0)
		}).pipe(Effect.provide(commitLayer(testDb, layer)))
	})

	it.effect("reads unavailable for an unknown end or a backwards range", () => {
		const testDb = createTestDb(trackedDbs)
		const { layer } = routedHttp(() => false)
		return Effect.gen(function* () {
			const svc = yield* VcsCommitService
			const repo = yield* VcsRepository
			const orgId = asOrgId("org_test")
			yield* seedHistory(repo, orgId)

			const results = yield* svc.resolveCommitRanges(
				orgId,
				[
					{ base: Str.repeat(40)("f"), head: nth(SHAS, 4) },
					{ base: nth(SHAS, 4), head: nth(SHAS, 0) },
					{ base: "v1.2.0", head: nth(SHAS, 1) },
				],
				{ limit: 10 },
			)
			assert.deepStrictEqual(
				Arr.map(results, (r) => r.status),
				["unavailable", "unavailable", "unavailable"],
			)
		}).pipe(Effect.provide(commitLayer(testDb, layer)))
	})
})
