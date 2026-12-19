import { assert, describe, it } from "@effect/vitest"
import { EdgeCacheService, MemoryCacheBackendLive } from "@maple/cache"
import {
	DependencyScanJob,
	GitCommitSha,
	VcsInstallation,
	VcsInstallationGoneError,
	VcsRepo,
	VcsRepositoryBlockedError,
	VcsRepoUnavailableError,
} from "@maple/domain/http"
import {
	Deferred,
	Effect,
	Fiber,
	Layer,
	Option,
	Schema,
	Array as Arr,
	Record as Rec,
	String as Str,
} from "effect"
import { HttpClient, type HttpClientRequest, HttpClientResponse } from "effect/http"
import { TestClock } from "effect/testing"
import { useFreshTestDb } from "@maple/backend/testing/test-pglite"
import type { VcsTreeFile } from "@maple/backend/services/integrations/vcs/VcsProviderClient"
import { DependencyScanSink } from "@maple/backend/services/integrations/vcs/PullRequestEventSink"
import { PackageAdvisoryCatalog } from "@maple/backend/services/security/PackageAdvisoryCatalog"

import osvFixture from "../security/__fixtures__/osv.json"
import { DependencyScanner, DependencyScanSinkFromScanner, DependencySources } from "./DependencyScanner"
import { DependencyScanStore } from "./DependencyScanStore"

import { MAX_LOCKFILES, MAX_MANIFEST_BYTES, MAX_SKIPPED_LOCKFILES } from "./lockfile-selection"

const freshDb = useFreshTestDb()

const sha = (digit: string) => Schema.decodeSync(GitCommitSha)(Str.repeat(40)(digit))

const installation = Schema.decodeSync(VcsInstallation)({
	id: "5d7f8a52-1c3e-4b6a-9b1e-2a3c4d5e6f71",
	orgId: "org_scan",
	provider: "github",
	externalInstallationId: "42",
	accountLogin: "octo",
	accountType: "organization",
	externalAccountId: "1",
	accountAvatarUrl: null,
	repositorySelection: "all",
	status: "active",
	suspendedAt: null,
	ciTracesEnabled: true,
	auditLogEnabled: true,
	auditCategories: {},
	repositoryDiscovery: null,
	installedByUserId: "user_scan",
	createdAt: 0,
	updatedAt: 0,
})

const repository = Schema.decodeSync(VcsRepo)({
	id: "7f0c1a52-4d8e-4b6a-9b1e-2a3c4d5e6f70",
	orgId: "org_scan",
	provider: "github",
	installationId: installation.id,
	externalRepoId: "7",
	owner: "octo",
	name: "shop",
	fullName: "octo/shop",
	defaultBranch: "main",
	trackedBranch: null,
	htmlUrl: "https://github.com/octo/shop",
	isPrivate: true,
	isArchived: false,
	status: "active",
	syncStatus: "ready",
	lastSyncedAt: null,
	lastSyncError: null,
	prReviewEnabled: false,
	createdAt: 0,
	updatedAt: 0,
})

const packageLock = (lodash: string) =>
	JSON.stringify({
		name: "shop",
		lockfileVersion: 3,
		requires: true,
		packages: {
			"": { name: "shop", dependencies: { lodash }, devDependencies: { minimist: "1.2.5" } },
			"node_modules/lodash": { version: lodash },
			"node_modules/minimist": { version: "1.2.5", dev: true },
		},
	})

interface World {
	/** Null once the branch is deleted. */
	head: GitCommitSha | null
	files: Map<string, { readonly sha: string; readonly content: string; readonly size?: number }>
	truncated: boolean
	/** What the provider answers a ref lookup with instead of the head. */
	refusal: VcsRepositoryBlockedError | VcsRepoUnavailableError | VcsInstallationGoneError | undefined
	osvDown: boolean
	/** Where the branch head moves while the tree is read, as a concurrent push would. */
	headAfterTree: GitCommitSha | null | undefined
	/** When set, blob reads never finish; completed once one starts. */
	stallBlobs: Deferred.Deferred<void> | undefined
	/** Blob shas read from the provider, in order. */
	readonly blobReads: Array<string>
	/** Provider and OSV calls, counted per kind. */
	readonly calls: { resolveRef: number; fetchTreeFiles: number; querybatch: number }
	/** Vulnerability ids OSV leaves out of its answer, as before an advisory is published. */
	readonly hidden: Set<string>
	/** Per vulnerability id: a newer `modified`, and what the record OSV then serves changed. */
	readonly revisions: Map<string, Revision>
	/** When set, the next tree listing waits for `release` once it has listed the files. */
	treeGate: Gate | undefined
	/** When set, the next OSV batch answer waits for `release` once it is computed. */
	osvGate: Gate | undefined
}

interface Gate {
	readonly reached: Deferred.Deferred<void>
	readonly release: Deferred.Deferred<void>
}

interface Revision {
	readonly modified?: string
	readonly withdrawn?: string
	/** The database's own rating. */
	readonly severity?: string
	/** Replaces every `fixed` event of the record's ranges. */
	readonly fixed?: string
}

const world = (files: Record<string, string>): World => ({
	head: sha("a"),
	files: new Map(
		Arr.map(Rec.toEntries(files), ([path, content]) => [
			path,
			{ sha: `blob:${path}:${content.length}`, content },
		]),
	),
	truncated: false,
	refusal: undefined,
	osvDown: false,
	headAfterTree: undefined,
	stallBlobs: undefined,
	blobReads: [],
	calls: { resolveRef: 0, fetchTreeFiles: 0, querybatch: 0 },
	hidden: new Set(),
	revisions: new Map(),
	treeGate: undefined,
	osvGate: undefined,
})

const source = (state: World) => ({
	resolveRef: () =>
		Effect.suspend(() => {
			state.calls.resolveRef += 1
			return state.refusal === undefined
				? Effect.succeed(Option.fromNullOr(state.head))
				: Effect.fail(state.refusal)
		}),
	fetchTreeFiles: () =>
		Effect.suspend(() => {
			state.calls.fetchTreeFiles += 1
			const listing = {
				truncated: state.truncated,
				files: Arr.map([...state.files], ([path, blob]): VcsTreeFile => ({
					path,
					sha: blob.sha,
					size: blob.size ?? blob.content.length,
				})),
			}
			if (state.headAfterTree !== undefined) state.head = state.headAfterTree
			const gate = state.treeGate
			state.treeGate = undefined
			return gate === undefined
				? Effect.succeed(listing)
				: Deferred.succeed(gate.reached, undefined).pipe(
						Effect.andThen(Deferred.await(gate.release)),
						Effect.as(listing),
					)
		}),
	fetchBlobText: (_installation: unknown, _repo: unknown, blobSha: string) =>
		state.stallBlobs === undefined
			? Effect.sync(() => {
					state.blobReads.push(blobSha)
					return (
						Option.getOrUndefined(
							Arr.findFirst([...state.files.values()], (blob) => blob.sha === blobSha),
						)?.content ?? ""
					)
				})
			: Deferred.succeed(state.stallBlobs, undefined).pipe(Effect.andThen(Effect.never)),
})

const json = (request: HttpClientRequest.HttpClientRequest, body: unknown, status = 200) =>
	HttpClientResponse.fromWeb(request, new Response(JSON.stringify(body), { status }))

interface Query {
	readonly package: { readonly ecosystem: string; readonly name: string }
	readonly version: string
}

/** OSV as captured in the fixture: packages it does not list have no advisories. */
const osv = (state: World) =>
	HttpClient.make((request: HttpClientRequest.HttpClientRequest) =>
		Effect.sync(() => answer(state, request)).pipe(
			Effect.flatMap((response) => {
				const gate = new URL(request.url).pathname === "/v1/querybatch" ? state.osvGate : undefined
				if (gate === undefined) return Effect.succeed(response)
				state.osvGate = undefined
				return Deferred.succeed(gate.reached, undefined).pipe(
					Effect.andThen(Deferred.await(gate.release)),
					Effect.as(response),
				)
			}),
		),
	)

const answer = (state: World, request: HttpClientRequest.HttpClientRequest) => {
	if (state.osvDown) return json(request, { message: "unavailable" }, 503)
	const url = new URL(request.url)
	if (url.pathname === "/v1/querybatch") {
		state.calls.querybatch += 1
		const body: { queries: ReadonlyArray<Query> } =
			request.body._tag === "Uint8Array"
				? JSON.parse(new TextDecoder().decode(request.body.body))
				: { queries: [] }
		return json(request, {
			results: Arr.map(body.queries, (query) => {
				const index = Arr.findFirstIndex(
					osvFixture.queries,
					(known) =>
						known.package.ecosystem === query.package.ecosystem &&
						known.package.name === query.package.name &&
						known.version === query.version,
				)
				const result: { readonly vulns?: ReadonlyArray<{ id: string; modified: string }> } =
					Option.match(index, {
						onNone: () => ({}),
						onSome: (i) => osvFixture.batch.results[i] ?? {},
					})
				return {
					vulns: Arr.flatMap(result.vulns ?? [], (vuln) =>
						state.hidden.has(vuln.id)
							? []
							: [
									{
										...vuln,
										modified: state.revisions.get(vuln.id)?.modified ?? vuln.modified,
									},
								],
					),
				}
			}),
		})
	}
	const id = decodeURIComponent(Str.replace("/v1/vulns/", "")(url.pathname))
	const vuln = Option.getOrUndefined(Arr.findFirst(osvFixture.vulns, (candidate) => candidate.id === id))
	const revision = state.revisions.get(id)
	if (vuln === undefined) return json(request, { message: "not found" }, 404)
	const fixed = revision?.fixed
	return json(request, {
		...vuln,
		// JSON leaves out an undefined `withdrawn`.
		withdrawn: revision?.withdrawn,
		database_specific:
			revision?.severity === undefined ? vuln.database_specific : { severity: revision.severity },
		affected:
			fixed === undefined
				? vuln.affected
				: Arr.map(vuln.affected, (affected) => ({
						...affected,
						ranges: Arr.map(affected.ranges, (range) => ({
							...range,
							events: Arr.map(range.events, (event) => ("fixed" in event ? { fixed } : event)),
						})),
					})),
	})
}

const scannerFor = (state: World) => {
	const store = DependencyScanStore.layer.pipe(Layer.provide(freshDb().layer))
	const cache = EdgeCacheService.layer.pipe(Layer.provide(MemoryCacheBackendLive))
	const catalog = Layer.effect(PackageAdvisoryCatalog, PackageAdvisoryCatalog.make).pipe(
		Layer.provide(Layer.mergeAll(Layer.succeed(HttpClient.HttpClient, osv(state)), cache)),
	)
	const sources = Layer.succeed(DependencySources, { resolve: () => Effect.succeed(source(state)) })
	return Layer.effect(DependencyScanner, DependencyScanner.make).pipe(
		Layer.provide(Layer.mergeAll(catalog, sources, cache)),
		Layer.provideMerge(store),
	)
}

const findingsOf = Effect.gen(function* () {
	const store = yield* DependencyScanStore
	return yield* store.listFindings({ orgId: repository.orgId, limit: 500 })
})

const keyOf = (finding: {
	readonly packageName: string
	readonly advisoryId: string
	readonly status: string
}) => `${finding.packageName}:${finding.advisoryId}:${finding.status}`

describe("DependencyScanner", () => {
	it.effect("records a broken lockfile as failed and does not parse the same blob again", () =>
		Effect.gen(function* () {
			{
				const state = world({ "package-lock.json": "{ not json" })
				yield* Effect.gen(function* () {
					const scanner = yield* DependencyScanner
					const first = yield* scanner.scan(installation, repository, { trigger: "schedule" })
					state.head = sha("b")
					const second = yield* scanner.scan(installation, repository, { trigger: "schedule" })
					assert.deepStrictEqual(
						Arr.map([first, second], (outcome) =>
							outcome._tag === "Scanned"
								? Arr.map(outcome.scan.lockfiles, (lockfile) => [
										lockfile.path,
										lockfile.status,
									])
								: outcome._tag,
						),
						[[["package-lock.json", "failed"]], [["package-lock.json", "failed"]]],
					)
					assert.strictEqual(state.blobReads.length, 1)
				}).pipe(Effect.provide(scannerFor(state)))
			}
			{
				// records skipped lockfiles only up to a cap, and leaves a scan past it unreconciled
				const total = MAX_LOCKFILES + MAX_SKIPPED_LOCKFILES + 5
				const many = Rec.fromEntries(
					Array.from({ length: total }, (_, i): [string, string] => [
						`pkg${i}/package-lock.json`,
						packageLock("4.17.15"),
					]),
				)
				const state = world(many)
				yield* Effect.gen(function* () {
					const scanner = yield* DependencyScanner
					const outcome = yield* scanner.scan(installation, repository, { trigger: "schedule" })
					assert.strictEqual(outcome._tag, "Scanned")
					if (outcome._tag !== "Scanned") return
					assert.strictEqual(outcome.scan.lockfiles.length, MAX_LOCKFILES + MAX_SKIPPED_LOCKFILES)
					assert.strictEqual(
						outcome.scan.error,
						`5 lockfiles past the ${MAX_LOCKFILES + MAX_SKIPPED_LOCKFILES} a scan records were left out`,
					)
				}).pipe(Effect.provide(scannerFor(state)))
			}
		}),
	)

	it.live("records a failed scan and keeps the findings when OSV cannot be read", () => {
		const state = world({ "package-lock.json": packageLock("4.17.15") })
		return Effect.gen(function* () {
			const scanner = yield* DependencyScanner
			const store = yield* DependencyScanStore
			yield* scanner.scan(installation, repository, { trigger: "schedule" })
			const before = Arr.map(yield* findingsOf, keyOf).sort()

			state.osvDown = true
			state.head = sha("d")
			state.files.set("package-lock.json", { sha: "lock-3", content: packageLock("4.18.0") })
			const error = yield* Effect.flip(scanner.scan(installation, repository, { trigger: "push" }))
			assert.strictEqual(error._tag, "@maple/dependency-scan/DependencyScanError")
			// The typed failure's message, followed by what caused it: the span and error group
			// show only this message.
			assert.match(error.message, /^Could not read advisories: .+/)

			const [latest] = yield* store.listScans({ orgId: repository.orgId, limit: 1 })
			assert.strictEqual(latest?.status, "failed")
			assert.strictEqual(latest?.error, error.message)
			assert.deepStrictEqual(Arr.map(yield* findingsOf, keyOf).sort(), before)
		}).pipe(Effect.provide(scannerFor(state)))
	})

	it.effect("settles a scan interrupted mid-read as failed instead of leaving it running", () => {
		const state = world({ "package-lock.json": packageLock("4.17.15") })
		return Effect.gen(function* () {
			const scanner = yield* DependencyScanner
			const store = yield* DependencyScanStore
			const reading = yield* Deferred.make<void>()
			state.stallBlobs = reading
			const fiber = yield* scanner
				.scan(installation, repository, { trigger: "schedule" })
				.pipe(Effect.forkChild)
			yield* Deferred.await(reading)
			yield* Fiber.interrupt(fiber)

			const [latest] = yield* store.listScans({ orgId: repository.orgId, limit: 1 })
			assert.strictEqual(latest?.status, "failed")
			assert.strictEqual(latest?.error, "The scan was interrupted before it finished")
		}).pipe(Effect.provide(scannerFor(state)))
	})

	it.effect("records a tree too large to list once, not on every push", () =>
		Effect.gen(function* () {
			{
				const state = world({ "package-lock.json": packageLock("4.17.15") })
				yield* Effect.gen(function* () {
					const scanner = yield* DependencyScanner
					const store = yield* DependencyScanStore
					state.truncated = true
					const first = yield* scanner.scan(installation, repository, { trigger: "push" })
					assert.strictEqual(first._tag, "TreeTooLarge")
					state.head = sha("b")
					const again = yield* scanner.scan(installation, repository, { trigger: "push" })
					assert.strictEqual(again._tag, "Unchanged")
					assert.strictEqual(
						(yield* store.listScans({ orgId: repository.orgId, limit: 10 })).length,
						1,
					)
					// Scan now records its own result, so the page sees the scan it asked for.
					yield* scanner.scan(installation, repository, { trigger: "manual" })
					assert.strictEqual(
						(yield* store.listScans({ orgId: repository.orgId, limit: 10 })).length,
						2,
					)
				}).pipe(Effect.provide(scannerFor(state)))
			}
			{
				// answers a repository the provider blocks or lost as unreachable, recording no scan
				const state = world({ "package-lock.json": packageLock("4.17.15") })
				const refusals = [
					new VcsRepositoryBlockedError({ message: "Repository access blocked", status: 451 }),
					new VcsRepoUnavailableError({ message: "Not Found" }),
					new VcsInstallationGoneError({ message: "Not Found" }),
				]
				yield* Effect.gen(function* () {
					const scanner = yield* DependencyScanner
					const store = yield* DependencyScanStore
					const reasons = yield* Effect.forEach(refusals, (refusal) => {
						state.refusal = refusal
						return scanner
							.scan(installation, repository, { trigger: "schedule" })
							.pipe(
								Effect.map((outcome) =>
									outcome._tag === "RepositoryUnreachable" ? outcome.reason : outcome._tag,
								),
							)
					})
					assert.deepStrictEqual(reasons, ["blocked", "unavailable", "installation_gone"])
					assert.strictEqual(
						(yield* store.listScans({ orgId: repository.orgId, limit: 10 })).length,
						0,
					)
					assert.strictEqual(state.calls.fetchTreeFiles, 0)
				}).pipe(Effect.provide(scannerFor(state)))
			}
			{
				// reads a yarn lockfile's manifests but never one too large to be a package.json
				const state = world({
					"yarn.lock": '"lodash@4.17.15":\n  version "4.17.15"\n',
					"package.json": '{"dependencies":{"lodash":"4.17.15"}}',
				})
				state.files.set("packages/huge/package.json", {
					sha: "huge-manifest",
					content: "{}",
					size: MAX_MANIFEST_BYTES + 1,
				})
				yield* Effect.gen(function* () {
					const scanner = yield* DependencyScanner
					const outcome = yield* scanner.scan(installation, repository, { trigger: "schedule" })
					assert.strictEqual(outcome._tag, "Scanned")
					assert.isTrue(state.blobReads.includes(state.files.get("package.json")!.sha))
					assert.isFalse(state.blobReads.includes("huge-manifest"))
				}).pipe(Effect.provide(scannerFor(state)))
			}
			{
				// stores an older commit's matches without touching the findings
				const state = world({ "package-lock.json": packageLock("4.17.15") })
				yield* Effect.gen(function* () {
					const scanner = yield* DependencyScanner
					const store = yield* DependencyScanStore
					const outcome = yield* scanner.scan(installation, repository, {
						trigger: "production",
						commitSha: sha("e"),
					})
					assert.strictEqual(outcome._tag, "Scanned")
					if (outcome._tag !== "Scanned") return
					assert.isFalse(outcome.scan.defaultBranchHead)
					assert.isNull(outcome.scan.ref)
					assert.strictEqual(
						(yield* store.scanMatches({ orgId: repository.orgId, scanId: outcome.scan.id }))
							.length,
						7,
					)
					assert.deepStrictEqual(yield* findingsOf, [])
					// A commit's content never changes, so asking again reads nothing.
					const reads = state.blobReads.length
					const again = yield* scanner.scan(installation, repository, {
						trigger: "production",
						commitSha: sha("e"),
					})
					assert.strictEqual(again._tag, "Unchanged")
					assert.strictEqual(state.blobReads.length, reads)
				}).pipe(Effect.provide(scannerFor(state)))
			}
		}),
	)
})

describe("DependencyScanner scheduled rescans", () => {
	const LOCKFILE = { "package-lock.json": packageLock("4.17.15") }
	const MINIMIST_ADVISORY = "GHSA-xvch-5gv4-984h"

	const resetCalls = (state: World) => {
		state.calls.resolveRef = 0
		state.calls.fetchTreeFiles = 0
		state.calls.querybatch = 0
	}

	const scansOf = Effect.gen(function* () {
		const store = yield* DependencyScanStore
		return yield* store.listScans({ orgId: repository.orgId, limit: 50 })
	})

	const minimistOpen = Effect.map(findingsOf, (findings) =>
		Arr.some(
			findings,
			(finding) => finding.advisoryId === MINIMIST_ADVISORY && finding.status === "open",
		),
	)

	it.effect("uses the head a branch sync listed, so an unchanged rescan asks the provider nothing", () => {
		const state = world(LOCKFILE)
		return Effect.gen(function* () {
			const scanner = yield* DependencyScanner
			const sink = yield* DependencyScanSink
			yield* scanner.scan(installation, repository, { trigger: "schedule" })
			resetCalls(state)
			yield* TestClock.adjust("12 hours")

			// The queued job as the branch sync sends it, through the sink the queue consumer uses.
			const job = Schema.decodeSync(DependencyScanJob)({
				kind: "dependency-scan",
				provider: "github",
				externalInstallationId: "42",
				externalRepoId: "7",
				trigger: "schedule",
				knownHead: { ref: "main", sha: Str.repeat(40)("a") },
			})
			yield* sink.onScanRequested(installation, repository, job)
			assert.deepStrictEqual(state.calls, { resolveRef: 0, fetchTreeFiles: 0, querybatch: 1 })
			assert.strictEqual((yield* scansOf).length, 1)
		}).pipe(Effect.provide(DependencyScanSinkFromScanner.pipe(Layer.provideMerge(scannerFor(state)))))
	})

	it.effect("scans the live head when the listed one went stale and OSV publishes an advisory", () => {
		const state = world(LOCKFILE)
		state.hidden.add(MINIMIST_ADVISORY)
		return Effect.gen(function* () {
			const scanner = yield* DependencyScanner
			yield* scanner.scan(installation, repository, { trigger: "schedule" })
			// The branch sync listed a; a push then moved main to b without touching a lockfile.
			state.head = sha("b")
			resetCalls(state)
			const push = yield* scanner.scan(installation, repository, { trigger: "push" })
			assert.strictEqual(push._tag, "Unchanged")
			assert.strictEqual(state.calls.querybatch, 0)
			state.hidden.delete(MINIMIST_ADVISORY)
			resetCalls(state)
			yield* TestClock.adjust("12 hours")

			const outcome = yield* scanner.scan(installation, repository, {
				trigger: "schedule",
				knownHead: { ref: "main", sha: sha("a") },
			})
			assert.strictEqual(outcome._tag, "Scanned")
			if (outcome._tag !== "Scanned") return
			assert.strictEqual(outcome.scan.commitSha, sha("b"))
			assert.isNull(outcome.scan.error)
			assert.isTrue(yield* minimistOpen)
		}).pipe(Effect.provide(scannerFor(state)))
	})

	it.effect("does not reconcile over a newer head scanned while it waited to start", () => {
		const state = world(LOCKFILE)
		return Effect.gen(function* () {
			const scanner = yield* DependencyScanner
			yield* scanner.scan(installation, repository, { trigger: "schedule" })
			yield* TestClock.adjust("12 hours")
			// b fixes lodash; the scan of b lists its tree, then waits there.
			state.head = sha("b")
			state.files.set("package-lock.json", { sha: "lock-up", content: packageLock("4.18.0") })
			const gate = { reached: yield* Deferred.make<void>(), release: yield* Deferred.make<void>() }
			state.treeGate = gate
			const older = yield* scanner
				.scan(installation, repository, {
					trigger: "schedule",
					knownHead: { ref: "main", sha: sha("b") },
				})
				.pipe(Effect.forkChild)
			yield* Deferred.await(gate.reached)

			// c adds a vulnerable lockfile and is scanned to the end first.
			state.head = sha("c")
			state.files.set("web/package-lock.json", { sha: "lock-web", content: packageLock("4.17.15") })
			const newer = yield* scanner.scan(installation, repository, { trigger: "push" })
			assert.strictEqual(newer._tag === "Scanned" ? newer.scan.error : "missing", null)

			yield* Deferred.succeed(gate.release, undefined)
			const outcome = yield* Fiber.join(older)
			assert.strictEqual(
				outcome._tag === "Scanned" ? outcome.scan.error : null,
				"main moved on to ccccccc during the scan",
			)
			const web = Arr.filter(
				yield* findingsOf,
				(finding) => finding.lockfilePath === "web/package-lock.json",
			)
			assert.isTrue(web.length > 0 && Arr.every(web, (finding) => finding.status === "open"))
		}).pipe(Effect.provide(scannerFor(state)))
	})

	it.effect("does not reconcile over a scan of the same commit that read OSV after it", () => {
		const state = world(LOCKFILE)
		const LODASH_ADVISORY = "GHSA-29mw-wpgm-hmr9"
		state.hidden.add(LODASH_ADVISORY)
		state.hidden.add(MINIMIST_ADVISORY)
		return Effect.gen(function* () {
			const scanner = yield* DependencyScanner
			yield* scanner.scan(installation, repository, { trigger: "schedule" })
			yield* TestClock.adjust("12 hours")
			// The scheduled precheck sees the lodash advisory, not yet minimist's, then waits.
			state.hidden.delete(LODASH_ADVISORY)
			const gate = { reached: yield* Deferred.make<void>(), release: yield* Deferred.make<void>() }
			state.osvGate = gate
			const older = yield* scanner
				.scan(installation, repository, { trigger: "schedule" })
				.pipe(Effect.forkChild)
			yield* Deferred.await(gate.reached)

			// Minimist's advisory is published and a manual scan of the same commit sees both.
			state.hidden.delete(MINIMIST_ADVISORY)
			// Less than OSV's request timeout, so the held answer is not asked for again.
			yield* TestClock.adjust("1 second")
			const manual = yield* scanner.scan(installation, repository, { trigger: "manual" })
			assert.strictEqual(manual._tag === "Scanned" ? manual.scan.error : "missing", null)
			assert.isTrue(yield* minimistOpen)

			yield* TestClock.adjust("1 second")
			yield* Deferred.succeed(gate.release, undefined)
			yield* Fiber.join(older)
			assert.isTrue(yield* minimistOpen)
			const store = yield* DependencyScanStore
			const latest = yield* store.latestScan({
				orgId: repository.orgId,
				repositoryId: repository.id,
				defaultBranchHead: true,
			})
			assert.strictEqual(
				Option.match(latest, { onNone: () => "none", onSome: (scan) => scan.trigger }),
				"manual",
			)
		}).pipe(Effect.provide(scannerFor(state)))
	})
})
