import { assert, describe, it } from "@effect/vitest"
import type { DependencyScanTrigger } from "@maple/domain/dependency-scan"
import { GitCommitSha, VcsRepositoryId } from "@maple/domain/http/vcs"
import { OrgId } from "@maple/primitives"
import { Array as Arr, Effect, Layer, Schema, String as Str } from "effect"
import { TestClock } from "effect/testing"
import { useFreshTestDb } from "@maple/backend-testing/test-pglite"
import { DependencyScanStore } from "./DependencyScanStore"
import { runDependencyScanRetention } from "./dependency-scan-retention"

const freshDb = useFreshTestDb()
const orgId = Schema.decodeSync(OrgId)("org_a")
const repoA = Schema.decodeSync(VcsRepositoryId)("7f0c1a52-4d8e-4b6a-9b1e-2a3c4d5e6f70")
const repoB = Schema.decodeSync(VcsRepositoryId)("7f0c1a52-4d8e-4b6a-9b1e-2a3c4d5e6f71")
const sha = (digit: string) => Schema.decodeSync(GitCommitSha)(Str.repeat(40)(digit))

const start = (repositoryId: VcsRepositoryId, commit: string, trigger: DependencyScanTrigger = "push") =>
	DependencyScanStore.use((store) =>
		store.startScan({
			orgId,
			repositoryId,
			commitSha: sha(commit),
			ref: trigger === "production" ? null : "main",
			trigger,
			defaultBranchHead: trigger !== "production",
		}),
	)

const scan = (repositoryId: VcsRepositoryId, commit: string, trigger?: DependencyScanTrigger) =>
	Effect.gen(function* () {
		const store = yield* DependencyScanStore
		const started = yield* start(repositoryId, commit, trigger)
		return yield* store.completeScan({
			orgId,
			scanId: started.id,
			lockfiles: [],
			packageCount: 1,
			matches: [
				{
					lockfilePath: "bun.lock",
					ecosystem: "npm",
					packageName: "lodash",
					version: "1.0.0",
					relation: "direct",
					advisoryId: "GHSA-lodash",
					aliases: [],
					severity: "high",
					summary: null,
					fixedIn: null,
				},
			],
		})
	})

const scanIds = DependencyScanStore.use((store) => store.listScans({ orgId, limit: 100 })).pipe(
	Effect.map((rows) => Arr.map(rows, (row) => row.id).sort()),
)

describe("dependency scan retention", () => {
	it.effect("deletes replaced scans past the retention with their matches, and keeps the rest", () => {
		const db = freshDb().layer
		return Effect.gen(function* () {
			const store = yield* DependencyScanStore
			const oldHead = yield* scan(repoA, "a")
			const oldProduction = yield* scan(repoA, "b", "production")
			// A quiet repository: its only branch scan is what the Security page shows.
			const quiet = yield* scan(repoB, "c")
			yield* TestClock.adjust("5 days")
			const recent = yield* scan(repoA, "d")
			yield* TestClock.adjust("3 days")
			const head = yield* scan(repoA, "e")

			yield* runDependencyScanRetention

			assert.deepStrictEqual(yield* scanIds, [quiet.id, recent.id, head.id].sort())
			assert.deepStrictEqual(
				yield* store.matchesOfScans({ orgId, scanIds: [oldHead.id, oldProduction.id] }),
				[],
			)
			assert.strictEqual(
				(yield* store.matchesOfScans({ orgId, scanIds: [quiet.id, recent.id, head.id] })).length,
				3,
			)
			// Findings outlive the scans that found them.
			assert.strictEqual((yield* store.listFindings({ orgId, limit: 10 })).length, 2)
		}).pipe(Effect.provide(DependencyScanStore.layer.pipe(Layer.provideMerge(db))))
	})

	it.effect("keeps the last completed scan when only failed scans follow it", () => {
		const db = freshDb().layer
		return Effect.gen(function* () {
			const store = yield* DependencyScanStore
			const completed = yield* scan(repoA, "a")
			yield* TestClock.adjust("8 days")
			const failed = yield* start(repoA, "b")
			yield* store.failScan({ orgId, scanId: failed.id, error: "x" })

			yield* runDependencyScanRetention

			assert.deepStrictEqual(yield* scanIds, [completed.id, failed.id].sort())
		}).pipe(Effect.provide(DependencyScanStore.layer.pipe(Layer.provideMerge(db))))
	})
})
