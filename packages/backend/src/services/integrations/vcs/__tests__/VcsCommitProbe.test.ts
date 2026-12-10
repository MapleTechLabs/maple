import { afterEach, assert, describe, it } from "@effect/vitest"
import { AfterResponse } from "@maple/backend/platform/after-response"
import { EdgeCacheService } from "@maple/cache"
import type { VcsProviderClient } from "@maple/backend/services/integrations/vcs/VcsProviderClient"
import { VcsCommitService } from "@maple/backend/services/integrations/vcs/VcsCommitService"
import { VcsProviderRegistry } from "@maple/backend/services/integrations/vcs/VcsProviderRegistry"
import { VcsRepository } from "@maple/backend/services/integrations/vcs/VcsRepository"
import { cleanupTestDbs, createTestDb, type TestDb, testEdgeCache } from "@maple/backend/testing/test-pglite"
import { unusedVcsProvider } from "@maple/backend/testing/vcs-provider-test-support"
import { type OrgId, VcsCommitNotFoundError, type VcsRepositoryId } from "@maple/domain/http"
import { Array as Arr, Deferred, Effect, Fiber, Layer, Option, Ref, Schema, String as Str } from "effect"
import { TestClock } from "effect/testing"
import { decodeGitCommitSha } from "./fixtures"
import { asOrgId, asUserId, expectSome, findError, testEnv, type VcsRepo } from "./harness"

const trackedDbs: TestDb[] = []
afterEach(() => cleanupTestDbs(trackedDbs))

const ORG = asOrgId("org_probe")
const UNKNOWN = Str.repeat(40)("d")

const commitInput = (sha: string, committedAt: number) => ({
	sha,
	message: `commit ${Str.slice(0, 4)(sha)}`,
	authorName: null,
	authorEmail: null,
	authorLogin: null,
	authorAvatarUrl: null,
	authoredAt: null,
	committedAt,
	htmlUrl: `https://github.com/octo/repo/commit/${sha}`,
})

const repoName = (index: number) => `r${Str.padStart(2, "0")(String(index))}`

// One installation with `count` repos named r00, r01, ...; `archived` names are archived.
const seedRepos = (repo: VcsRepo, orgId: OrgId, count: number, archived: ReadonlyArray<string> = []) =>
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
		const installation = expectSome(yield* repo.resolveInstallation("github", "42"))
		yield* repo.upsertRepositories(
			installation,
			Arr.makeBy(count, (index) => ({
				externalRepoId: String(1000 + index),
				owner: "octo",
				name: repoName(index),
				fullName: `octo/${repoName(index)}`,
				defaultBranch: "main",
				htmlUrl: `https://github.com/octo/${repoName(index)}`,
				isPrivate: false,
				isArchived: Arr.contains(archived, repoName(index)),
			})),
		)
	})

// The service as one isolate builds it: its own instance over the shared database and edge cache.
const isolate = (testDb: TestDb, fetchCommit: VcsProviderClient["fetchCommit"]) => {
	const data = VcsRepository.layer.pipe(Layer.provide(testDb.layer), Layer.provide(testEnv()))
	const registry = Layer.succeed(VcsProviderRegistry)({
		ids: ["github"],
		resolve: () => Effect.succeed({ ...unusedVcsProvider, fetchCommit }),
	})
	return Layer.fresh(
		Layer.effect(VcsCommitService, VcsCommitService.make).pipe(
			Layer.provide(Layer.mergeAll(data, registry, testEdgeCache(testDb))),
		),
	)
}

const storage = (testDb: TestDb) =>
	VcsRepository.layer.pipe(Layer.provide(testDb.layer), Layer.provide(testEnv()))

// Records every repo asked, then answers with `answer`.
const recordingProvider = (
	calls: Ref.Ref<ReadonlyArray<string>>,
	answer: (repo: string, sha: string) => Effect.Effect<boolean>,
): VcsProviderClient["fetchCommit"] => {
	return (_installation, repo, sha) =>
		Ref.update(calls, (asked) => [...asked, repo.name]).pipe(
			Effect.andThen(answer(repo.name, sha)),
			Effect.map((found) => (found ? Option.some(commitInput(sha, 9000)) : Option.none())),
		)
}

const isNotFound = Schema.is(VcsCommitNotFoundError)

// Leaves "found in `repository`" answers in the shared cache, as another isolate's probes would.
const seedFoundAnswers = (
	testDb: TestDb,
	repository: { readonly id: VcsRepositoryId; readonly fullName: string },
	shas: ReadonlyArray<string>,
) =>
	EdgeCacheService.use((edgeCache) =>
		Effect.forEach(shas, (sha) =>
			edgeCache.rawPut(
				"vcs-commit-probe",
				`${ORG}:${sha}`,
				{
					_tag: "found",
					repositoryId: repository.id,
					repoFullName: repository.fullName,
					provider: "github",
					commit: commitInput(sha, 9000),
				},
				60,
			),
		),
	).pipe(Effect.provide(testEdgeCache(testDb)))

describe("VcsCommitService probe", () => {
	it.effect("an unknown SHA asks at most 40 repos, and the miss is shared with another isolate", () => {
		const testDb = createTestDb(trackedDbs)
		return Effect.gen(function* () {
			const repo = yield* VcsRepository
			yield* seedRepos(repo, ORG, 60)
			const calls = yield* Ref.make<ReadonlyArray<string>>([])
			const fetchCommit = recordingProvider(calls, () => Effect.succeed(false))

			const first = yield* VcsCommitService.use((svc) => svc.resolveCommitDetail(ORG, UNKNOWN)).pipe(
				Effect.provide(isolate(testDb, fetchCommit)),
				Effect.exit,
			)
			assert.ok(isNotFound(findError(first)))
			assert.strictEqual((yield* Ref.get(calls)).length, 40)

			const second = yield* VcsCommitService.use((svc) => svc.resolveCommitDetail(ORG, UNKNOWN)).pipe(
				Effect.provide(isolate(testDb, fetchCommit)),
				Effect.exit,
			)
			assert.ok(isNotFound(findError(second)))
			assert.strictEqual((yield* Ref.get(calls)).length, 40)
		}).pipe(Effect.provide(storage(testDb)))
	})

	it.effect("ends at the deadline, and caches that miss only briefly", () => {
		const testDb = createTestDb(trackedDbs)
		return Effect.gen(function* () {
			const repo = yield* VcsRepository
			yield* seedRepos(repo, ORG, 20)
			const calls = yield* Ref.make<ReadonlyArray<string>>([])
			const stalled = yield* Ref.make(true)
			const firstWaveStarted = yield* Deferred.make<void>()
			const fetchCommit = recordingProvider(calls, () =>
				Effect.gen(function* () {
					if ((yield* Ref.get(calls)).length === 8)
						yield* Deferred.succeed(firstWaveStarted, undefined)
					return (yield* Ref.get(stalled)) ? yield* Effect.never : false
				}),
			)
			const resolve = VcsCommitService.use((svc) => svc.resolveCommitDetail(ORG, UNKNOWN)).pipe(
				Effect.provide(isolate(testDb, fetchCommit)),
				Effect.exit,
			)

			const fiber = yield* Effect.forkChild(resolve)
			yield* Deferred.await(firstWaveStarted)
			yield* TestClock.adjust("8 seconds")
			assert.ok(isNotFound(findError(yield* Fiber.join(fiber))))
			// Eight calls were in flight when the deadline hit; none started after it.
			assert.strictEqual((yield* Ref.get(calls)).length, 8)

			yield* Ref.set(stalled, false)
			assert.ok(isNotFound(findError(yield* resolve)))
			assert.strictEqual((yield* Ref.get(calls)).length, 8)

			yield* TestClock.adjust("121 seconds")
			assert.ok(isNotFound(findError(yield* resolve)))
			assert.strictEqual((yield* Ref.get(calls)).length, 28)
		}).pipe(Effect.provide(storage(testDb)))
	})

	it.effect("asks the most active repo first and stops at the first hit", () => {
		const testDb = createTestDb(trackedDbs)
		return Effect.gen(function* () {
			const repo = yield* VcsRepository
			yield* seedRepos(repo, ORG, 60)
			const active = expectSome(yield* repo.resolveRepository(ORG, "github", "1055"))
			yield* repo.upsertCommits(active, [commitInput(Str.repeat(40)("e"), 5000)])
			const calls = yield* Ref.make<ReadonlyArray<string>>([])
			const fetchCommit = recordingProvider(calls, (name) => Effect.succeed(name === "r55"))

			const detail = yield* VcsCommitService.use((svc) => svc.resolveCommitDetail(ORG, UNKNOWN)).pipe(
				Effect.provide(isolate(testDb, fetchCommit)),
			)
			assert.strictEqual(detail.repoFullName, "octo/r55")
			const asked = yield* Ref.get(calls)
			assert.strictEqual(asked[0], "r55")
			assert.ok(asked.length <= 8, `asked ${asked.length} repos after the hit`)
			assert.ok(Option.isSome(yield* repo.findCommitBySha(ORG, decodeGitCommitSha(UNKNOWN))))
		}).pipe(Effect.provide(storage(testDb)))
	})

	it.effect("never asks an archived repo", () => {
		const testDb = createTestDb(trackedDbs)
		return Effect.gen(function* () {
			const repo = yield* VcsRepository
			yield* seedRepos(repo, ORG, 3, ["r01"])
			const calls = yield* Ref.make<ReadonlyArray<string>>([])
			const fetchCommit = recordingProvider(calls, (name) => Effect.succeed(name === "r01"))

			const exit = yield* VcsCommitService.use((svc) => svc.resolveCommitDetail(ORG, UNKNOWN)).pipe(
				Effect.provide(isolate(testDb, fetchCommit)),
				Effect.exit,
			)
			assert.ok(isNotFound(findError(exit)))
			assert.deepStrictEqual(Arr.sort(yield* Ref.get(calls), Str.Order), ["r00", "r02"])
		}).pipe(Effect.provide(storage(testDb)))
	})

	it.effect("the bulk read answers from storage now and probes the misses after the response", () => {
		const testDb = createTestDb(trackedDbs)
		const STORED = Str.repeat(40)("a")
		return Effect.gen(function* () {
			const repo = yield* VcsRepository
			yield* seedRepos(repo, ORG, 3)
			const r00 = expectSome(yield* repo.resolveRepository(ORG, "github", "1000"))
			yield* repo.upsertCommits(r00, [commitInput(STORED, 5000)])
			const calls = yield* Ref.make<ReadonlyArray<string>>([])
			const gate = yield* Deferred.make<void>()
			const fetchCommit = recordingProvider(calls, (name) =>
				Effect.as(Deferred.await(gate), name === "r02"),
			)
			const deferred = yield* Ref.make<ReadonlyArray<Fiber.Fiber<void>>>([])
			const afterResponse = (work: Effect.Effect<void>) =>
				Effect.forkDetach(work).pipe(
					Effect.flatMap((fiber) => Ref.update(deferred, (all) => [...all, fiber])),
				)
			const resolveAll = VcsCommitService.use((svc) =>
				svc.resolveCommitDetails(ORG, [STORED, UNKNOWN], { probe: "deferred" }),
			).pipe(
				Effect.provide(isolate(testDb, fetchCommit)),
				Effect.provideService(AfterResponse, afterResponse),
			)

			// The provider is still blocked, so this returned without waiting on it.
			const first = yield* resolveAll
			assert.deepStrictEqual(
				Arr.map(first, (detail) => detail.sha),
				[STORED],
			)
			yield* Deferred.succeed(gate, undefined)
			yield* Fiber.joinAll(yield* Ref.get(deferred))

			// The background probe's answer reached the shared cache; this read stores it.
			const second = yield* resolveAll
			const fetched = expectSome(Arr.findFirst(second, (detail) => detail.sha === UNKNOWN))
			assert.strictEqual(fetched.repoFullName, "octo/r02")
			assert.ok(Option.isSome(yield* repo.findCommitBySha(ORG, decodeGitCommitSha(UNKNOWN))))
		}).pipe(Effect.provide(storage(testDb)))
	})

	it.effect("the bulk read probes inline by default, even where a response could be deferred", () => {
		const testDb = createTestDb(trackedDbs)
		return Effect.gen(function* () {
			const repo = yield* VcsRepository
			yield* seedRepos(repo, ORG, 3)
			const calls = yield* Ref.make<ReadonlyArray<string>>([])
			const fetchCommit = recordingProvider(calls, (name) => Effect.succeed(name === "r02"))
			const deferredCount = yield* Ref.make(0)
			const afterResponse = (_work: Effect.Effect<void>) => Ref.update(deferredCount, (n) => n + 1)

			const details = yield* VcsCommitService.use((svc) =>
				svc.resolveCommitDetails(ORG, [UNKNOWN]),
			).pipe(
				Effect.provide(isolate(testDb, fetchCommit)),
				Effect.provideService(AfterResponse, afterResponse),
			)
			const fetched = expectSome(Arr.findFirst(details, (detail) => detail.sha === UNKNOWN))
			assert.strictEqual(fetched.repoFullName, "octo/r02")
			assert.strictEqual(yield* Ref.get(deferredCount), 0)
		}).pipe(Effect.provide(storage(testDb)))
	})

	it.effect("the bulk read answers every cached miss, beyond the probe cap", () => {
		const testDb = createTestDb(trackedDbs)
		const SHAS = Arr.makeBy(12, (index) => Str.repeat(40)(index.toString(16)))
		return Effect.gen(function* () {
			const repo = yield* VcsRepository
			yield* seedRepos(repo, ORG, 1)
			const r00 = expectSome(yield* repo.resolveRepository(ORG, "github", "1000"))
			yield* seedFoundAnswers(testDb, r00, SHAS)
			const calls = yield* Ref.make<ReadonlyArray<string>>([])
			const fetchCommit = recordingProvider(calls, () => Effect.succeed(false))

			const details = yield* VcsCommitService.use((svc) => svc.resolveCommitDetails(ORG, SHAS)).pipe(
				Effect.provide(isolate(testDb, fetchCommit)),
			)
			assert.strictEqual(details.length, 12)
			assert.strictEqual((yield* Ref.get(calls)).length, 0)
		}).pipe(Effect.provide(storage(testDb)))
	})

	it.effect("a cached answer from a purged repository is not returned", () => {
		const testDb = createTestDb(trackedDbs)
		return Effect.gen(function* () {
			const repo = yield* VcsRepository
			yield* seedRepos(repo, ORG, 2)
			const r00 = expectSome(yield* repo.resolveRepository(ORG, "github", "1000"))
			yield* seedFoundAnswers(testDb, r00, [UNKNOWN])
			yield* repo.purgeRepository(ORG, r00.id)
			const fetchCommit = recordingProvider(yield* Ref.make<ReadonlyArray<string>>([]), () =>
				Effect.succeed(false),
			)
			const service = isolate(testDb, fetchCommit)

			const details = yield* VcsCommitService.use((svc) =>
				svc.resolveCommitDetails(ORG, [UNKNOWN]),
			).pipe(Effect.provide(service))
			assert.deepStrictEqual(details, [])
			const single = yield* VcsCommitService.use((svc) => svc.resolveCommitDetail(ORG, UNKNOWN)).pipe(
				Effect.provide(service),
				Effect.exit,
			)
			assert.ok(isNotFound(findError(single)))
		}).pipe(Effect.provide(storage(testDb)))
	})
})
