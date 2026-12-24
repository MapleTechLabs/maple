import { assert, describe, it } from "@effect/vitest"
import type {
	DependencyScanId,
	DependencyScanLockfile,
	DependencyScanTrigger,
} from "@maple/domain/dependency-scan"
import { GitCommitSha, VcsRepositoryId } from "@maple/domain/http/vcs"
import { OrgId, UserId } from "@maple/primitives"
import { Effect, Layer, Option, Schema, Array as Arr, String as Str } from "effect"
import { TestClock } from "effect/testing"
import { useFreshTestDb } from "@maple/backend-testing/test-pglite"
import {
	DependencyScanStore,
	type DependencyScanMatchInput,
	type DependencyScanStoreApi,
} from "./DependencyScanStore"

const freshDb = useFreshTestDb()

const orgA = Schema.decodeSync(OrgId)("org_a")
const orgB = Schema.decodeSync(OrgId)("org_b")
const user = Schema.decodeSync(UserId)("user_a")
const repo = Schema.decodeSync(VcsRepositoryId)("7f0c1a52-4d8e-4b6a-9b1e-2a3c4d5e6f70")
const sha = (digit: string) => Schema.decodeSync(GitCommitSha)(Str.repeat(40)(digit))

const withStore = <A, E>(body: (store: DependencyScanStoreApi) => Effect.Effect<A, E>) =>
	Effect.gen(function* () {
		const store = yield* DependencyScanStore
		return yield* body(store)
	}).pipe(Effect.provide(DependencyScanStore.layer.pipe(Layer.provide(freshDb().layer))))

const lockfile = (
	path: string,
	status: DependencyScanLockfile["status"] = "parsed",
): DependencyScanLockfile => ({
	path,
	kind: "bun-lock",
	blobSha: `blob-${path}`,
	packageCount: 10,
	status,
	message: status === "parsed" ? null : "could not read it",
})

const match = (
	packageName: string,
	overrides: Partial<DependencyScanMatchInput> = {},
): DependencyScanMatchInput => ({
	lockfilePath: "bun.lock",
	ecosystem: "npm",
	packageName,
	version: "1.0.0",
	relation: "transitive",
	advisoryId: `GHSA-${packageName}`,
	aliases: [`CVE-${packageName}`],
	severity: "high",
	summary: `${packageName} is vulnerable`,
	fixedIn: "1.0.1",
	...overrides,
})

/** Starts and completes one scan at `commit`; returns the settled scan row. */
const scan = (
	store: DependencyScanStoreApi,
	commit: string,
	matches: ReadonlyArray<DependencyScanMatchInput>,
	options: {
		readonly orgId?: OrgId
		readonly lockfiles?: ReadonlyArray<DependencyScanLockfile>
		readonly trigger?: DependencyScanTrigger
	} = {},
) =>
	Effect.gen(function* () {
		const orgId = options.orgId ?? orgA
		const trigger = options.trigger ?? "push"
		const started = yield* store.startScan({
			orgId,
			repositoryId: repo,
			commitSha: sha(commit),
			ref: trigger === "production" ? null : "main",
			trigger,
			defaultBranchHead: trigger !== "production",
		})
		return yield* store.completeScan({
			orgId,
			scanId: started.id,
			lockfiles: options.lockfiles ?? [lockfile("bun.lock")],
			packageCount: 10,
			matches,
		})
	})

const findings = (store: DependencyScanStoreApi, orgId: OrgId = orgA) =>
	store.listFindings({ orgId, repositoryId: repo, limit: 100 })

describe("DependencyScanStore bulk reads", () => {
	it.effect("reads each repository's newest head scan, scans at commits and their matches", () =>
		withStore((store) =>
			Effect.gen(function* () {
				const first = yield* scan(store, "a", [match("lodash")])
				yield* TestClock.adjust("1 second")
				const second = yield* scan(store, "b", [match("minimist")])
				yield* TestClock.adjust("1 second")
				yield* scan(store, "c", [match("axios")], { trigger: "production" })
				assert.deepStrictEqual(
					Arr.map(yield* store.latestBranchScans({ orgId: orgA }), (row) => row.id),
					[second.id],
				)
				assert.deepStrictEqual(
					Arr.map(
						yield* store.scansAtCommits({
							orgId: orgA,
							repositoryIds: [repo],
							commitShas: [sha("a"), sha("c")],
						}),
						(row) => row.commitSha,
					).sort(),
					[sha("a"), sha("c")],
				)
				assert.deepStrictEqual(
					Arr.map(
						yield* store.matchesOfScans({ orgId: orgA, scanIds: [first.id, second.id] }),
						(row) => row.packageName,
					).sort(),
					["lodash", "minimist"],
				)
				assert.deepStrictEqual(yield* store.matchesOfScans({ orgId: orgA, scanIds: [] }), [])
				assert.deepStrictEqual(
					yield* store.scansAtCommits({ orgId: orgA, repositoryIds: [], commitShas: [] }),
					[],
				)
				assert.deepStrictEqual(yield* store.latestBranchScans({ orgId: orgB }), [])
				assert.strictEqual(
					(yield* store.listFindings({ orgId: orgA, repositoryIds: [repo], limit: 10 })).length,
					2,
				)
				assert.deepStrictEqual(
					yield* store.listFindings({ orgId: orgA, repositoryIds: [], limit: 10 }),
					[],
				)
			}),
		),
	)

	it.effect("reads open findings before settled ones of a higher severity", () =>
		withStore((store) =>
			Effect.gen(function* () {
				yield* scan(store, "a", [
					match("fixed-critical", { severity: "critical" }),
					match("open-low", { severity: "low" }),
				])
				yield* TestClock.adjust("1 second")
				yield* scan(store, "b", [match("open-low", { severity: "low" })])
				assert.deepStrictEqual(
					Arr.map(yield* findings(store), (row) => [row.packageName, row.status]),
					[
						["open-low", "open"],
						["fixed-critical", "fixed"],
					],
				)
			}),
		),
	)

	it.effect("finds an advisory by its id or an alias in any case, whatever the limit cuts", () =>
		withStore((store) =>
			Effect.gen(function* () {
				yield* scan(store, "a", [match("lodash", { severity: "low" }), match("axios"), match("next")])
				yield* TestClock.adjust("1 second")
				yield* scan(store, "b", [match("axios"), match("next")])
				const named = (advisoryId: string) =>
					Effect.map(
						store.listFindings({ orgId: orgA, repositoryId: repo, advisoryId, limit: 1 }),
						Arr.map((row) => [row.packageName, row.status]),
					)
				assert.deepStrictEqual(yield* named("ghsa-LODASH"), [["lodash", "fixed"]])
				assert.deepStrictEqual(yield* named("cve-lodash"), [["lodash", "fixed"]])
				assert.deepStrictEqual(yield* named("CVE-lod"), [])
			}),
		),
	)

	it.effect("keeps the matches of a commit's latest scan only, while other commits keep theirs", () =>
		withStore((store) =>
			Effect.gen(function* () {
				const other = yield* scan(store, "a", [match("axios")])
				yield* TestClock.adjust("1 second")
				const first = yield* scan(store, "b", [match("lodash")])
				yield* TestClock.adjust("1 second")
				const rescan = yield* scan(store, "b", [match("lodash"), match("minimist")])
				assert.deepStrictEqual(yield* store.scanMatches({ orgId: orgA, scanId: first.id }), [])
				assert.deepStrictEqual(
					Arr.map(
						yield* store.matchesOfScans({ orgId: orgA, scanIds: [other.id, rescan.id] }),
						(row) => row.packageName,
					).sort(),
					["axios", "lodash", "minimist"],
				)
			}),
		),
	)

	it.effect("drops the matches of a scan that settles after a newer scan of its commit", () =>
		withStore((store) =>
			Effect.gen(function* () {
				const start = () =>
					store.startScan({
						orgId: orgA,
						repositoryId: repo,
						commitSha: sha("a"),
						ref: "main",
						trigger: "schedule",
						defaultBranchHead: true,
					})
				const complete = (scanId: DependencyScanId, name: string) =>
					store.completeScan({
						orgId: orgA,
						scanId,
						lockfiles: [lockfile("bun.lock")],
						packageCount: 10,
						matches: [match(name)],
					})
				const slow = yield* start()
				yield* TestClock.adjust("1 second")
				const fast = yield* start()
				yield* complete(fast.id, "minimist")
				yield* complete(slow.id, "lodash")
				assert.deepStrictEqual(yield* store.scanMatches({ orgId: orgA, scanId: slow.id }), [])
				assert.deepStrictEqual(
					Arr.map(
						yield* store.scanMatches({ orgId: orgA, scanId: fast.id }),
						(row) => row.packageName,
					),
					["minimist"],
				)
			}),
		),
	)
})

describe("DependencyScanStore findings lifecycle", () => {
	it.effect("stores an incomplete scan's matches but reconciles nothing from it", () =>
		withStore((store) =>
			Effect.gen(function* () {
				yield* scan(store, "a", [match("lodash")])
				const started = yield* store.startScan({
					orgId: orgA,
					repositoryId: repo,
					commitSha: sha("b"),
					ref: "main",
					trigger: "schedule",
					defaultBranchHead: true,
				})
				const settled = yield* store.completeScan({
					orgId: orgA,
					scanId: started.id,
					lockfiles: [lockfile("bun.lock")],
					packageCount: 10,
					matches: [match("minimist")],
					incomplete: "12 known vulnerabilities were left out",
				})
				assert.strictEqual(settled.error, "12 known vulnerabilities were left out")
				assert.strictEqual((yield* store.scanMatches({ orgId: orgA, scanId: started.id })).length, 1)
				assert.deepStrictEqual(
					Arr.map(yield* findings(store), (row) => [row.packageName, row.status]),
					[["lodash", "open"]],
				)
			}),
		),
	)
})

describe("DependencyScanStore scans", () => {
	it.effect("keeps one org's scans and findings out of another's reach", () =>
		withStore((store) =>
			Effect.gen(function* () {
				const settled = yield* scan(store, "a", [match("lodash")])
				const [finding] = yield* findings(store)
				assert.isDefined(finding)
				if (finding === undefined) return

				assert.deepStrictEqual(yield* findings(store, orgB), [])
				assert.isTrue(Option.isNone(yield* store.getFinding({ orgId: orgB, id: finding.id })))
				assert.deepStrictEqual(yield* store.listScans({ orgId: orgB, limit: 10 }), [])
				assert.deepStrictEqual(yield* store.scanMatches({ orgId: orgB, scanId: settled.id }), [])
				assert.isTrue(Option.isNone(yield* store.latestScan({ orgId: orgB, repositoryId: repo })))

				const update = yield* store
					.setFindingStatus({
						orgId: orgB,
						id: finding.id,
						status: "dismissed",
						reason: null,
						actor: user,
					})
					.pipe(Effect.flip)
				assert.strictEqual(update._tag, "@maple/dependency-scan/DependencyFindingNotFoundError")
				const fail = yield* store
					.failScan({ orgId: orgB, scanId: settled.id, error: "x" })
					.pipe(Effect.flip)
				assert.strictEqual(fail._tag, "@maple/dependency-scan/DependencyScanNotFoundError")

				const stored = yield* store.getFinding({ orgId: orgA, id: finding.id })
				assert.strictEqual(Option.getOrUndefined(stored)?.status, "open")
			}),
		),
	)
})
