import { afterEach, assert, describe, it } from "@effect/vitest"
import { unusedVcsProvider } from "@maple/backend/testing/vcs-provider-test-support"
import { cleanupTestDbs, createTestDb, type TestDb } from "@maple/backend/testing/test-pglite"
import { type GitCommitSha, OrgId, VcsProviderError } from "@maple/domain/http"
import {
	Cause,
	Deferred,
	Duration,
	Effect,
	Exit,
	Layer,
	Option,
	Predicate,
	Schema,
	Array as Arr,
	String as Str,
} from "effect"
import { TestClock } from "effect/testing"
import {
	asUserId,
	markInstStatusFor,
	markRemovedFor,
	purgeInstallationFor,
	repoFor,
	testRepoLayer,
	upsertReposFor,
} from "./__tests__/harness"
import { VcsProviderRegistry } from "./VcsProviderRegistry"
import { VcsRepository } from "./VcsRepository"
import { CLONE_CREDENTIALS_REUSE, VcsSourceService } from "./VcsSourceService"
import type { VcsProviderClient } from "./VcsProviderClient"

const trackedDbs: TestDb[] = []
afterEach(() => cleanupTestDbs(trackedDbs))

const ORG = Schema.decodeSync(OrgId)("org_source_test")
const OTHER_ORG = Schema.decodeSync(OrgId)("org_other")

const installation = {
	id: "00000000-0000-4000-8000-000000000001",
	orgId: ORG,
	provider: "github",
	status: "active",
} as const

const repository = {
	id: "00000000-0000-4000-8000-000000000002",
	orgId: ORG,
	provider: "github",
	installationId: installation.id,
	externalRepoId: "7",
	owner: "octo",
	name: "shop",
	fullName: "octo/shop",
	defaultBranch: "main",
	trackedBranch: "production",
	htmlUrl: "https://github.com/octo/shop",
	isPrivate: true,
	isArchived: false,
	status: "active",
	syncStatus: "ready",
} as const

const repoInput = (externalRepoId: string, name: string, isArchived = false) => ({
	externalRepoId,
	owner: "octo",
	name,
	fullName: `octo/${name}`,
	defaultBranch: "main",
	htmlUrl: `https://github.com/octo/${name}`,
	isPrivate: true,
	isArchived,
})

/** Connects an installation for `orgId` the way the GitHub connect flow stores it. */
const connectInstallation = (
	orgId: OrgId,
	externalInstallationId: string,
	repos: ReadonlyArray<ReturnType<typeof repoInput>>,
) =>
	Effect.gen(function* () {
		const store = yield* VcsRepository
		yield* store.upsertInstallation({
			orgId,
			provider: "github",
			externalInstallationId,
			accountLogin: "octo",
			accountType: "organization",
			externalAccountId: `account-${externalInstallationId}`,
			accountAvatarUrl: null,
			repositorySelection: "all",
			installedByUserId: asUserId("user_1"),
		})
		yield* upsertReposFor(store, externalInstallationId, repos)
	})

/** ORG's installation "42" with octo/shop tracking `production`. */
const seedOrg = Effect.gen(function* () {
	const store = yield* VcsRepository
	yield* connectInstallation(ORG, "42", [repoInput("7", "shop")])
	const shop = yield* repoFor(store, ORG, "7")
	yield* store.changeTrackedBranch(ORG, shop.id, "production")
})

const OUT_OF_REACH =
	"There is at least one repository that does not exist or is not accessible to the parent installation."

const makeLayer = (providerCalls: string[] = [], cloneRefusal?: number, refusalMessage = "refused") => {
	const provider: VcsProviderClient = {
		...unusedVcsProvider,
		searchCode: (_installation, repo, query) =>
			Effect.sync(() => {
				providerCalls.push(`search:${repo.owner}/${repo.name}:${query}`)
				return [
					{
						path: "src/checkout.ts",
						sha: "blob",
						htmlUrl: "https://github.com/octo/shop/blob/main/src/checkout.ts",
						snippets: ["checkout"],
					},
				]
			}),
		resolveRef: (_installation, repo, ref) =>
			Effect.sync(() => {
				providerCalls.push(`resolve:${repo.owner}/${repo.name}:${ref}`)
				if (ref === "gone" || ref === Str.repeat(40)("f")) return Option.none()
				return Option.some((/^[0-9a-f]{40}$/.test(ref) ? ref : Str.repeat(40)("d")) as GitCommitSha)
			}),
		repositorySizeBytes: (_installation, repo) =>
			Effect.sync(() => {
				providerCalls.push(`size:${repo.owner}/${repo.name}`)
				return 5 * 1024 * 1024
			}),
		fetchCloneCredentials: (_installation, repo) =>
			Effect.suspend(() => {
				providerCalls.push(`clone:${repo.owner}/${repo.name}`)
				if (cloneRefusal !== undefined)
					return Effect.fail(
						new VcsProviderError({ message: refusalMessage, status: cloneRefusal }),
					)
				return Effect.succeed({
					remoteUrl: `https://github.test/${repo.owner}/${repo.name}.git`,
					token: "ghs_scoped",
				})
			}),
		fetchSourceFile: (_installation, repo, path, ref) =>
			Effect.sync(() => {
				providerCalls.push(`read:${repo.owner}/${repo.name}:${path}:${ref}`)
				return Option.some({
					path,
					sha: "blob",
					htmlUrl: "https://github.com/octo/shop/blob/production/src/checkout.ts",
					size: 8,
					content: "checkout",
				})
			}),
	}

	const store = Layer.effectDiscard(seedOrg).pipe(
		Layer.provideMerge(testRepoLayer(createTestDb(trackedDbs))),
	)
	const registryLayer = Layer.succeed(VcsProviderRegistry, {
		ids: ["github"],
		resolve: () => Effect.succeed(provider),
	})
	return Layer.effect(VcsSourceService, VcsSourceService.make).pipe(
		Layer.provideMerge(Layer.mergeAll(store, registryLayer)),
	)
}

const failureTag = <A, E>(exit: Exit.Exit<A, E>) => {
	const error = Exit.isFailure(exit) ? Cause.squash(exit.cause) : undefined
	return Predicate.hasProperty(error, "_tag") ? error._tag : undefined
}

const NOT_FOUND = "@maple/backend/vcs/VcsSourceRepositoryNotFoundError"
const NOT_CONNECTED = "@maple/http/errors/IntegrationsNotConnectedError"

describe("VcsSourceService live repository access", () => {
	it.effect("finds a connected repository by its name in any case", () =>
		Effect.gen(function* () {
			const source = yield* VcsSourceService
			const checkout = yield* source.resolveCheckout(ORG, "OCTO/Shop")
			assert.deepStrictEqual([checkout.fullName, checkout.ref], ["octo/shop", "production"])
		}).pipe(Effect.provide(makeLayer())),
	)

	it.effect("refuses the very next read after a disconnect, with no time passing", () => {
		const calls: string[] = []
		return Effect.gen(function* () {
			const source = yield* VcsSourceService
			const store = yield* VcsRepository
			yield* source.resolveCheckout(ORG, "octo/shop")
			// What GithubConnectService.disconnect does: the App stays installed upstream.
			yield* purgeInstallationFor(store, ORG, "42")
			const checkout = yield* Effect.exit(source.resolveCheckout(ORG, "octo/shop"))
			const file = yield* Effect.exit(source.readFile(ORG, "octo/shop", "src/checkout.ts"))
			assert.deepStrictEqual(
				[failureTag(checkout), failureTag(file), calls],
				[NOT_CONNECTED, NOT_CONNECTED, ["resolve:octo/shop:production", "clone:octo/shop"]],
			)
		}).pipe(Effect.provide(makeLayer(calls)))
	})

	it.effect("refuses a repository whose access was removed while others stay readable", () =>
		Effect.gen(function* () {
			const source = yield* VcsSourceService
			const store = yield* VcsRepository
			yield* upsertReposFor(store, "42", [repoInput("8", "api")])
			yield* markRemovedFor(store, ORG, "8")
			const removed = yield* Effect.exit(source.resolveCheckout(ORG, "octo/api"))
			const kept = yield* source.resolveCheckout(ORG, "octo/shop")
			assert.deepStrictEqual([failureTag(removed), kept.fullName], [NOT_FOUND, "octo/shop"])
		}).pipe(Effect.provide(makeLayer())),
	)

	it.effect("refuses repositories of an installation that is not active", () =>
		Effect.gen(function* () {
			const source = yield* VcsSourceService
			const store = yield* VcsRepository
			// A second, suspended installation: its repository is out of reach, the org stays connected.
			yield* connectInstallation(ORG, "43", [repoInput("9", "hidden")])
			yield* markInstStatusFor(store, "43", "suspended")
			const hidden = yield* Effect.exit(source.resolveCheckout(ORG, "octo/hidden"))
			// Once the only active one is suspended too, the org reads as not connected.
			yield* markInstStatusFor(store, "42", "suspended")
			const shop = yield* Effect.exit(source.resolveCheckout(ORG, "octo/shop"))
			assert.deepStrictEqual([failureTag(hidden), failureTag(shop)], [NOT_FOUND, NOT_CONNECTED])
		}).pipe(Effect.provide(makeLayer())),
	)

	it.effect("finds a repository connected later, and an archived one, on the next call", () =>
		Effect.gen(function* () {
			const source = yield* VcsSourceService
			const store = yield* VcsRepository
			const before = yield* Effect.exit(source.resolveCheckout(ORG, "octo/api"))
			yield* upsertReposFor(store, "42", [repoInput("8", "api"), repoInput("10", "old", true)])
			const api = yield* source.resolveCheckout(ORG, "Octo/API")
			const old = yield* source.resolveCheckout(ORG, "octo/old")
			assert.deepStrictEqual(
				[failureTag(before), api.fullName, old.fullName],
				[NOT_FOUND, "octo/api", "octo/old"],
			)
		}).pipe(Effect.provide(makeLayer())),
	)

	it.effect("never resolves another organization's repository", () =>
		Effect.gen(function* () {
			const source = yield* VcsSourceService
			yield* connectInstallation(OTHER_ORG, "77", [repoInput("70", "private")])
			const exit = yield* Effect.exit(source.resolveCheckout(ORG, "octo/private"))
			const other = yield* source.resolveCheckout(OTHER_ORG, "octo/private")
			assert.deepStrictEqual([failureTag(exit), other.fullName], [NOT_FOUND, "octo/private"])
		}).pipe(Effect.provide(makeLayer())),
	)
})

describe("VcsSourceService", () => {
	it.effect("uses only the current organization's active installation and tracked ref", () => {
		const calls: string[] = []
		return Effect.gen(function* () {
			const source = yield* VcsSourceService
			const repositories = yield* source.listRepositories(ORG)
			assert.deepStrictEqual(
				Arr.map(repositories, (repo) => repo.fullName),
				["octo/shop"],
			)
			assert.strictEqual(repositories[0]?.trackedBranch, "production")

			const matches = yield* source.searchCode(ORG, "OCTO/SHOP", "checkout", { limit: 5 })
			assert.strictEqual(matches[0]?.path, "src/checkout.ts")
			const file = yield* source.readFile(ORG, "octo/shop", "src/checkout.ts")
			assert.strictEqual(file.ref, "production")
			assert.deepStrictEqual(calls, [
				"search:octo/shop:checkout",
				"read:octo/shop:src/checkout.ts:production",
			])
		}).pipe(Effect.provide(makeLayer(calls)))
	})

	it.effect("reads a connected repository's size from its provider, and only the org's own", () => {
		const calls: string[] = []
		return Effect.gen(function* () {
			const source = yield* VcsSourceService
			const bytes = yield* source.repositorySizeBytes(ORG, "Octo/Shop")
			const other = yield* Effect.exit(source.repositorySizeBytes(OTHER_ORG, "octo/shop"))
			assert.deepStrictEqual(
				[bytes, Exit.isFailure(other), calls],
				[5 * 1024 * 1024, true, ["size:octo/shop"]],
			)
		}).pipe(Effect.provide(makeLayer(calls)))
	})

	it.effect("resolves a checkout at the tracked branch, at a named ref, and at a confirmed SHA", () => {
		const calls: string[] = []
		return Effect.gen(function* () {
			const source = yield* VcsSourceService
			const tracked = yield* source.resolveCheckout(ORG, "octo/shop")
			assert.strictEqual(tracked.ref, "production")
			assert.strictEqual(tracked.sha, Str.repeat(40)("d"))
			assert.strictEqual(tracked.remoteUrl, "https://github.test/octo/shop.git")
			// The credential stays apart from the URL, so nothing downstream can put it
			// in a command's arguments by accident.
			assert.strictEqual(tracked.token, "ghs_scoped")
			assert.notInclude(tracked.remoteUrl, "ghs_scoped")
			const pinned = yield* source.resolveCheckout(ORG, "octo/shop", Str.repeat(40)("e"))
			assert.strictEqual(pinned.sha, Str.repeat(40)("e"))
			const missing = yield* Effect.exit(source.resolveCheckout(ORG, "octo/shop", "gone"))
			assert.isTrue(Exit.isFailure(missing))
			assert.deepStrictEqual(calls, [
				"resolve:octo/shop:production",
				"clone:octo/shop",
				// The second checkout reuses the first one's clone token.
				`resolve:octo/shop:${Str.repeat(40)("e")}`,
				"resolve:octo/shop:gone",
			])
		}).pipe(Effect.provide(makeLayer(calls)))
	})

	it.effect("reuses a clone token while fresh but checks repository access on every checkout", () => {
		const calls: string[] = []
		const sha = Str.repeat(40)("e")
		return Effect.gen(function* () {
			const source = yield* VcsSourceService
			const store = yield* VcsRepository
			yield* source.resolveCheckout(ORG, "octo/shop", sha)
			yield* source.resolveCheckout(ORG, "octo/shop", sha)
			assert.deepStrictEqual(calls, [`resolve:octo/shop:${sha}`, "clone:octo/shop"])

			yield* TestClock.adjust(Duration.sum(CLONE_CREDENTIALS_REUSE, Duration.seconds(1)))
			yield* source.resolveCheckout(ORG, "octo/shop", sha)
			assert.deepStrictEqual(calls, [`resolve:octo/shop:${sha}`, "clone:octo/shop", "clone:octo/shop"])

			// Disconnected inside the token's reuse window: the cached token is never handed out,
			// and no time has to pass first.
			yield* purgeInstallationFor(store, ORG, "42")
			const gone = yield* Effect.exit(source.resolveCheckout(ORG, "octo/shop", sha))
			assert.strictEqual(failureTag(gone), NOT_CONNECTED)
		}).pipe(Effect.provide(makeLayer(calls)))
	})

	it.effect.each([
		[422, OUT_OF_REACH, "@maple/backend/vcs/VcsSourceRepositoryNotFoundError"],
		[422, "Validation Failed", "@maple/http/errors/IntegrationsUpstreamError"],
		[502, "Bad Gateway", "@maple/http/errors/IntegrationsUpstreamError"],
	] as const)("reads a %s clone credential refusal (%s) as %s", ([status, message, tag]) =>
		Effect.gen(function* () {
			const source = yield* VcsSourceService
			const exit = yield* Effect.exit(source.resolveCheckout(ORG, "octo/shop"))
			const error = Exit.isFailure(exit) ? Cause.squash(exit.cause) : undefined
			assert.strictEqual(Predicate.hasProperty(error, "_tag") ? error._tag : undefined, tag)
		}).pipe(Effect.provide(makeLayer([], status, message))),
	)

	it.effect("refuses a SHA the repository does not have, and asks again on the next call", () => {
		const calls: string[] = []
		const invented = Str.repeat(40)("f")
		return Effect.gen(function* () {
			const source = yield* VcsSourceService
			const first = yield* Effect.exit(source.resolveCheckout(ORG, "octo/shop", invented))
			const second = yield* Effect.exit(source.resolveCheckout(ORG, "octo/shop", invented))
			const tagOf = (exit: typeof first) => {
				const error = Exit.isFailure(exit) ? Cause.squash(exit.cause) : undefined
				return Predicate.hasProperty(error, "_tag") ? error._tag : undefined
			}
			assert.deepStrictEqual(Arr.map([first, second], tagOf), [
				"@maple/backend/vcs/VcsSourceRefNotFoundError",
				"@maple/backend/vcs/VcsSourceRefNotFoundError",
			])
			assert.deepStrictEqual(calls, [`resolve:octo/shop:${invented}`, `resolve:octo/shop:${invented}`])
		}).pipe(Effect.provide(makeLayer(calls)))
	})

	it.effect("does not expose repositories across organizations", () => {
		const calls: string[] = []
		return Effect.gen(function* () {
			const source = yield* VcsSourceService
			const result = yield* Effect.exit(
				source.searchCode(OTHER_ORG, "octo/shop", "checkout", { limit: 5 }),
			)
			assert.ok(Exit.isFailure(result))
			assert.deepStrictEqual(calls, [])
		}).pipe(Effect.provide(makeLayer(calls)))
	})

	it.live("reads installations and repositories at the same time, one repository read per call", () =>
		Effect.gen(function* () {
			const repositoriesStarted = yield* Deferred.make<void>()
			const repositoryReads: OrgId[] = []
			const suspended = {
				...installation,
				id: "00000000-0000-4000-8000-000000000003",
				status: "suspended",
			}
			const second = { ...installation, id: "00000000-0000-4000-8000-000000000004" }
			const repoLayer = Layer.succeed(VcsRepository, {
				// Resolves only once the repository read has begun, so a sequential read never finishes.
				listInstallationsByOrg: () =>
					Deferred.await(repositoriesStarted).pipe(Effect.as([installation, suspended, second])),
				listActiveRepositoriesByOrg: (orgId: OrgId) =>
					Effect.sync(() => repositoryReads.push(orgId)).pipe(
						Effect.andThen(Deferred.succeed(repositoriesStarted, undefined)),
						Effect.as([
							repository,
							{
								...repository,
								id: "00000000-0000-4000-8000-000000000005",
								installationId: suspended.id,
								fullName: "octo/hidden",
							},
							{
								...repository,
								id: "00000000-0000-4000-8000-000000000006",
								installationId: second.id,
								fullName: "octo/api",
							},
						]),
					),
			} as never)
			const registryLayer = Layer.succeed(VcsProviderRegistry, {
				ids: ["github"],
				resolve: () => Effect.die("unused"),
			} as never)
			const repositories = yield* Effect.gen(function* () {
				const source = yield* VcsSourceService
				return yield* source.listRepositories(ORG)
			}).pipe(
				Effect.provide(
					Layer.effect(VcsSourceService, VcsSourceService.make).pipe(
						Layer.provide(Layer.mergeAll(repoLayer, registryLayer)),
					),
				),
				Effect.timeoutOrElse({
					duration: Duration.seconds(2),
					orElse: () => Effect.die("reads ran in sequence"),
				}),
			)
			assert.deepStrictEqual(
				[Arr.map(repositories, (repo) => repo.fullName), repositoryReads],
				[["octo/api", "octo/shop"], [ORG]],
			)
		}),
	)
})
