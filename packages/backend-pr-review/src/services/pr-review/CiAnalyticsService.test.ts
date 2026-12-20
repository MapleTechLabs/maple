import * as Policy from "@maple/domain/policy"
import { at } from "@maple/backend-testing/indexed"
import { assert, describe, it } from "@effect/vitest"
import { DateTime, Effect, Layer, Option, Schema, Array as Arr, String as Str } from "effect"
import { TestClock } from "effect/testing"
import {
	OrgId,
	RoleName,
	UserId,
	VcsInstallationId,
	VcsRepositoryId,
	type TenantContext,
} from "@maple/domain/http"
import * as PG from "@maple-dev/effect-orm/postgres"
import { VcsRepositories } from "@maple/db/tables"
import { Database } from "@maple/backend-platform/DatabaseLive"
import { useFreshTestDb } from "@maple/backend-testing/test-pglite"
import { WarehouseQueryService } from "@maple/backend-core/warehouse/WarehouseQueryService"
import {
	compiledQueryAnswering,
	makeWarehouseServiceStub,
} from "@maple/backend-core/warehouse/warehouse-test-support"
import { CiAnalyticsService } from "./CiAnalyticsService"

const freshDb = useFreshTestDb()

const ORG = Schema.decodeSync(OrgId)("org_ci_analytics")
const OTHER_ORG = Schema.decodeSync(OrgId)("org_other")
const REPO = Schema.decodeSync(VcsRepositoryId)("00000000-0000-4000-8000-000000000001")
const OTHER_REPO = Schema.decodeSync(VcsRepositoryId)("00000000-0000-4000-8000-000000000002")
const INSTALLATION = Schema.decodeSync(VcsInstallationId)("00000000-0000-4000-8000-0000000000aa")
const tenant: TenantContext = {
	orgId: ORG,
	userId: Schema.decodeSync(UserId)("user_ci"),
	roles: [Schema.decodeSync(RoleName)("org:admin")],
	permissions: Policy.grantsOf([Schema.decodeSync(RoleName)("org:admin")]),
	authMode: "self_hosted",
}

const HOUR = 3_600_000
const END = Date.UTC(2026, 9, 8)
const wire = (ms: number) =>
	Str.replace("T", " ")(Str.slice(0, 19)(DateTime.formatIso(DateTime.makeUnsafe(ms))))
const traceId = (n: number) => Str.padStart(32, "0")(n.toString(16))

const run = (n: number, result: string, startedAt: number, extra: Record<string, unknown> = {}) => ({
	traceId: traceId(n),
	pipeline: "CI",
	runId: String(1000 + n),
	result,
	url: `https://github.com/acme/web/actions/runs/${1000 + n}`,
	repository: "web",
	branch: "main",
	revision: `sha${n}`,
	attempt: 1,
	trigger: "push",
	actor: "ada",
	pullRequest: 0,
	durationMs: 60_000,
	startedAt: wire(startedAt),
	...extra,
})

/** Rows each query context answers with, and the SQL of every query read. */
const harness = (rows: Record<string, ReadonlyArray<Record<string, unknown>>>) => {
	const reads: Array<{ context: string; sql: string }> = []
	const warehouse = makeWarehouseServiceStub({
		compiledQuery: compiledQueryAnswering((query, options) => {
			const context = options?.context ?? ""
			reads.push({ context, sql: query.sql })
			return rows[context] ?? []
		}),
	})
	return { reads, warehouse }
}

const withService = <A, E>(
	rows: Record<string, ReadonlyArray<Record<string, unknown>>>,
	body: (
		service: CiAnalyticsService["Service"],
		reads: Array<{ context: string; sql: string }>,
	) => Effect.Effect<A, E, Database>,
) =>
	Effect.gen(function* () {
		const testDb = freshDb()
		const { reads, warehouse } = harness(rows)
		return yield* Effect.gen(function* () {
			const database = yield* Database
			yield* database.execute((db) =>
				db.run(
					PG.insertInto(VcsRepositories).values(
						Arr.map(
							[
								{ id: REPO, orgId: ORG, fullName: "acme/web" },
								{ id: OTHER_REPO, orgId: OTHER_ORG, fullName: "other/api" },
							],
							(repo) => ({
								...repo,
								provider: "github" as const,
								installationId: INSTALLATION,
								externalRepoId: repo.id,
								owner: Str.split("/")(repo.fullName)[0] ?? "",
								name: Str.split("/")(repo.fullName)[1] ?? "",
								htmlUrl: `https://github.com/${repo.fullName}`,
								createdAt: END,
								updatedAt: END,
							}),
						),
					),
				),
			)
			const service = yield* CiAnalyticsService
			return yield* body(service, reads)
		}).pipe(
			Effect.provide(
				Layer.effect(CiAnalyticsService, CiAnalyticsService.make).pipe(
					Layer.provideMerge(
						Layer.mergeAll(testDb.layer, Layer.succeed(WarehouseQueryService, warehouse)),
					),
				),
			),
		)
	})

describe("CiAnalyticsService.analytics", () => {
	it.effect("compares with the previous period only while the tables still hold it", () =>
		withService({}, (service, reads) =>
			Effect.gen(function* () {
				yield* TestClock.adjust(END)
				const totalsRead = () => Arr.filter(reads, (read) => read.context === "ciRunTotals").length
				yield* service.analytics(tenant, { startTime: END - 90 * 24 * HOUR, endTime: END })
				assert.strictEqual(totalsRead(), 2)
				yield* service.analytics(tenant, { startTime: END - 365 * 24 * HOUR, endTime: END })
				assert.strictEqual(totalsRead(), 3)
			}),
		),
	)

	it.effect("scopes every read to the repository's owner and name", () =>
		Effect.gen(function* () {
			yield* withService({}, (service, reads) =>
				Effect.gen(function* () {
					yield* service.analytics(tenant, {
						startTime: END - 24 * HOUR,
						endTime: END,
						repositoryId: REPO,
					})
					assert.isAbove(reads.length, 0)
					for (const read of reads) {
						assert.include(read.sql, ".Owner = 'acme'")
						assert.include(read.sql, ".Repository = 'web'")
					}
				}),
			)

			// answers another org's repository with nothing, without reading the warehouse
			yield* withService({}, (service, reads) =>
				Effect.gen(function* () {
					const analytics = yield* service.analytics(tenant, {
						startTime: END - 24 * HOUR,
						endTime: END,
						repositoryId: OTHER_REPO,
					})
					assert.strictEqual(reads.length, 0)
					assert.strictEqual(analytics.pipelines.length, 0)
					assert.strictEqual(analytics.series.length, 24)
				}),
			)

			// names a red workflow's first failed run and last green commit
			yield* withService(
				{
					ciPipelineStats: [
						{
							owner: "acme",
							repository: "web",
							pipeline: "CI",
							runs: "4",
							succeeded: "1",
							failed: "2",
							cancelled: "1",
							p50DurationMs: 60_000,
							p95DurationMs: 90_000,
							totalDurationMs: 240_000,
							lastResult: "failure",
							lastStartedAt: wire(END - HOUR),
						},
					],
					// Newest first: a cancelled run inside the streak neither extends nor ends it.
					ciWorkflowRuns: [
						run(4, "failure", END - HOUR),
						run(3, "cancellation", END - 2 * HOUR),
						run(2, "timeout", END - 3 * HOUR),
						run(1, "success", END - 4 * HOUR),
					],
					ciRunSeries: [
						{
							bucket: wire(END - 3 * HOUR),
							runs: "1",
							succeeded: "0",
							failed: "1",
							cancelled: "0",
							p50DurationMs: 60_000,
							p95DurationMs: 60_000,
							totalDurationMs: 60_000,
						},
					],
				},
				(service, reads) =>
					Effect.gen(function* () {
						const analytics = yield* service.analytics(tenant, {
							startTime: END - 24 * HOUR,
							endTime: END,
						})
						// The red workflow's own runs are read, skipped ones left out.
						const runsRead = Option.getOrUndefined(
							Arr.findFirst(reads, (read) => read.context === "ciWorkflowRuns"),
						)
						assert.include(runsRead?.sql ?? "", "ci_runs.Pipeline = 'CI'")
						assert.include(runsRead?.sql ?? "", "ci_runs.Owner = 'acme'")
						assert.include(runsRead?.sql ?? "", "!= 'skip'")
						const red = analytics.pipelines[0]?.red
						assert.strictEqual(red?.failedRuns, 2)
						assert.strictEqual(red?.firstFailedRevision, "sha2")
						assert.strictEqual(red?.firstFailedTraceId, traceId(2))
						assert.strictEqual(red?.lastGreenRevision, "sha1")
						assert.strictEqual(red?.lastGreenAt, END - 4 * HOUR)
						const bucket = Option.getOrUndefined(
							Arr.findFirst(analytics.series, (slot) => slot.bucket === END - 3 * HOUR),
						)
						assert.strictEqual(bucket?.failed, 1)
						assert.strictEqual(bucket?.p50DurationMs, 60_000)
					}),
			)
		}),
	)
})

describe("CiAnalyticsService.listRuns", () => {
	it.effect("pages by cursor and attaches each failed run's failed jobs", () =>
		withService(
			{
				ciRuns: [
					run(3, "failure", END - HOUR, { pullRequest: 42, attempt: 2 }),
					run(2, "success", END - 2 * HOUR),
					run(1, "success", END - 3 * HOUR),
				],
				ciFailedJobs: [
					{
						traceId: traceId(3),
						job: "Tests",
						result: "failure",
						reason: "expected 1 to be 2",
						url: "https://github.com/acme/web/actions/runs/1003/job/1",
						durationMs: 30_000,
					},
				],
			},
			(service, reads) =>
				Effect.gen(function* () {
					const page = yield* service.listRuns(tenant, {
						startTime: END - 24 * HOUR,
						endTime: END,
						limit: 2,
					})
					assert.deepStrictEqual(
						Arr.map(page.runs, (r) => r.traceId),
						[traceId(3), traceId(2)],
					)
					assert.strictEqual(page.nextCursor, `${END - 2 * HOUR}_${traceId(2)}`)
					const failed = at(page.runs, 0)
					assert.strictEqual(failed.pullRequest, 42)
					assert.strictEqual(failed.attempt, 2)
					assert.deepStrictEqual(
						Arr.map(failed.failedJobs ?? [], (job) => job.reason),
						["expected 1 to be 2"],
					)
					assert.strictEqual(page.runs[1]?.pullRequest, null)
					// Only the failed run's jobs are read.
					const jobsRead = Option.getOrUndefined(
						Arr.findFirst(reads, (read) => read.context === "ciFailedJobs"),
					)
					assert.include(jobsRead?.sql ?? "", traceId(3))
					assert.notInclude(jobsRead?.sql ?? "", traceId(2))

					// A failed run's jobs are read up to the end of the run, not the window.
					assert.include(jobsRead?.sql ?? "", `ci_jobs.Timestamp <= '${wire(END - HOUR + 61_000)}'`)

					yield* service.listRuns(tenant, {
						startTime: END - 24 * HOUR,
						endTime: END,
						limit: 2,
						cursor: page.nextCursor ?? undefined,
					})
					const lastRead = Arr.filter(reads, (read) => read.context === "ciRuns").at(-1)
					assert.include(lastRead?.sql ?? "", `ci_runs.TraceId < '${traceId(2)}'`)
				}),
		),
	)
})
