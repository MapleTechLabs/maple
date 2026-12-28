import { assert, describe, it } from "@effect/vitest"
import { Array as Arr, Effect, Layer, Schema, String as Str } from "effect"
import { OrgId, PrReviewId, VcsInstallationId, VcsRepositoryId } from "@maple/domain/http"
import { GitCommitSha } from "@maple/domain/vcs"
import * as PG from "@maple-dev/effect-orm/postgres"
import { PrReviews, VcsRepositories } from "@maple/db/tables"
import { Database } from "@maple/backend-platform/DatabaseLive"
import { useFreshTestDb } from "@maple/backend-testing/test-pglite"
import { PrReviewAnalyticsService } from "./PrReviewAnalyticsService"

const freshDb = useFreshTestDb()

const ORG = Schema.decodeSync(OrgId)("org_review_analytics")
const REPO = Schema.decodeSync(VcsRepositoryId)("00000000-0000-4000-8000-000000000001")
const INSTALLATION = Schema.decodeSync(VcsInstallationId)("00000000-0000-4000-8000-0000000000aa")
const HOUR = 3_600_000
const DAY = 24 * HOUR
const END = Date.UTC(2026, 9, 8)
const START = END - 30 * DAY

const review = (
	n: number,
	number: number,
	status: "queued" | "completed" | "failed" | "skipped",
	createdAt: number,
	extra: { readonly startedAt?: number; readonly mergedAt?: number; readonly authorLogin?: string } = {},
) => ({
	id: Schema.decodeSync(PrReviewId)(`00000000-0000-4000-8000-${Str.padStart(12, "0")(String(n))}`),
	orgId: ORG,
	repositoryId: REPO,
	number,
	headSha: Schema.decodeSync(GitCommitSha)(Str.padStart(40, "0")(String(n))),
	url: `https://github.com/acme/web/pull/${number}`,
	authorLogin: "ada",
	status,
	createdAt,
	updatedAt: createdAt,
	...extra,
})

const analyticsOf = (reviews: ReadonlyArray<ReturnType<typeof review>>) =>
	Effect.gen(function* () {
		const database = yield* Database
		yield* database.execute((db) =>
			db.run(
				PG.insertInto(VcsRepositories).values({
					id: REPO,
					orgId: ORG,
					provider: "github",
					installationId: INSTALLATION,
					externalRepoId: "1",
					owner: "acme",
					name: "web",
					fullName: "acme/web",
					htmlUrl: "https://github.com/acme/web",
					createdAt: START,
					updatedAt: START,
				}),
			),
		)
		yield* Effect.forEach(reviews, (row) =>
			database.execute((db) => db.run(PG.insertInto(PrReviews).values(row))),
		)
		const service = yield* PrReviewAnalyticsService
		return yield* service.analytics(ORG, { startTime: START, endTime: END })
	}).pipe(Effect.provide(PrReviewAnalyticsService.layer.pipe(Layer.provideMerge(freshDb().layer))))

describe("PrReviewAnalyticsService.analytics", () => {
	it.effect("counts only the reviews that ran as reviews", () =>
		Effect.gen(function* () {
			const at = END - DAY
			const analytics = yield* analyticsOf([
				review(1, 1, "completed", at, { startedAt: at }),
				review(2, 1, "failed", at, { startedAt: at }),
				review(3, 2, "skipped", at),
				review(4, 3, "queued", at),
				// An author whose only review was skipped has no row.
				review(5, 4, "skipped", at, { authorLogin: "bob" }),
			])
			assert.strictEqual(analytics.current.reviews, 2)
			assert.strictEqual(analytics.current.pullRequests, 1)
			assert.strictEqual(analytics.current.skippedReviews, 2)
			assert.deepStrictEqual(
				Arr.map(analytics.repositories, (row) => row.reviews),
				[2],
			)
			assert.deepStrictEqual(
				Arr.map(analytics.authors, (row) => row.author),
				["ada"],
			)
		}),
	)

	it.effect("measures the time to merge from a first review before the window", () =>
		Effect.gen(function* () {
			const mergedAt = START + 2 * DAY
			const analytics = yield* analyticsOf([
				review(1, 1, "completed", START - 3 * DAY, { mergedAt }),
				review(2, 1, "completed", START + DAY, { mergedAt }),
				// Merged, but not reviewed in the window.
				review(3, 2, "completed", START - 3 * DAY, { mergedAt }),
			])
			assert.strictEqual(analytics.current.mergedPullRequests, 1)
			assert.strictEqual(analytics.current.avgMergeSeconds, (5 * DAY) / 1000)
		}),
	)
})
