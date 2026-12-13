/**
 * After a reviewed pull request merges, look at production once it ships and say how it went on
 * the pull request: the deploy that carried it, the operations its files touch, new errors, and
 * whether the errors the review linked to its files stopped.
 *
 * The merge stamps a due time on the review. The pollers cron handles due rows and starts
 * durable timers for upcoming reviews. An active timer and cron share the same Postgres claim.
 * Shadow timers only read deployment facts.
 */
import {
	openContractBreaks,
	type OrgId,
	PrReviewPostMerge,
	PrReviewPostMergeIssue,
	type PrReviewPostMergeStatus,
	PrReviewTelemetry,
} from "@maple/domain/http"
import * as PG from "@maple-dev/effect-orm/postgres"
import { PrReviews, type PrReviewRow } from "@maple/db/tables"
import {
	Number as Num,
	Context,
	DateTime,
	Duration,
	Effect,
	Layer,
	Option,
	Schema,
	Array as Arr,
} from "effect"
import { Database, type DatabaseError } from "@maple/backend/platform/DatabaseLive"
import { summarizeCause } from "@maple/backend/platform/describe-cause"
import { transitionRow } from "@maple/backend/platform/transition-row"
import { VcsProviderRegistry } from "@maple/backend/services/integrations/vcs/VcsProviderRegistry"
import { VcsRepository } from "@maple/backend/services/integrations/vcs/VcsRepository"
import type { PostMergeWake, WakeResult } from "./post-merge-workflow"
import { PrReviewTelemetryService } from "./telemetry/PrReviewTelemetryService"
import {
	compareOperations,
	comparedOperations,
	missingAfterDeploy,
	pickDeploy,
	elapsed,
	POST_MERGE_GIVE_UP,
	POST_MERGE_RETRY,
	POST_MERGE_WINDOW,
	postMergeServices,
	renderPostMergeComment,
} from "./telemetry/post-merge"

/** Rows one tick looks at; each costs a handful of warehouse reads. */
const TICK_LIMIT = 10
/** How long a tick holds a row it is examining; longer than one examination takes. */
const CLAIM = Duration.minutes(10)
/** After the window closes, time for the minutely rollups to land before it is read. */
const ROLLUP_LAG = Duration.minutes(5)

export interface PostMergeTickResult {
	readonly examined: number
	readonly reported: number
	readonly waiting: number
	readonly gaveUp: number
	readonly failedRows: number
}

export interface PrReviewPostMergeServiceApi {
	/** Never fails: a row that cannot be looked at now is looked at again later. */
	readonly runTick: Effect.Effect<PostMergeTickResult>
	/** Only small scheduling keys cross the Durable Object boundary. */
	readonly upcoming: (
		orgId?: OrgId,
	) => Effect.Effect<ReadonlyArray<Omit<PostMergeWake, "mode">>, DatabaseError>
	readonly wake: (input: PostMergeWake) => Effect.Effect<WakeResult, DatabaseError>
}

type Outcome = "reported" | "waiting" | "gave_up" | "skipped"

const encodePostMerge = Schema.encodeEffect(PrReviewPostMerge)
// Lenient: a document stored in an older shape reads as no facts, so its row gives up rather than
// failing the whole tick's read.
const decodeTelemetry = Schema.decodeUnknownOption(PrReviewTelemetry)

/** A due review, its telemetry as stored. */
type DueRow = Omit<PrReviewRow, "telemetryJson"> & { readonly telemetryJson: unknown }
const toMs = DateTime.toEpochMillis

export class PrReviewPostMergeService extends Context.Service<
	PrReviewPostMergeService,
	PrReviewPostMergeServiceApi
>()("@maple/backend/services/pr-review/PrReviewPostMergeService", {
	make: Effect.gen(function* () {
		const database = yield* Database
		const telemetry = yield* PrReviewTelemetryService
		const repositories = yield* VcsRepository
		const providers = yield* VcsProviderRegistry

		/**
		 * Applies only while the row is still `waiting` under the lease this examination took: a
		 * look that outlived it lost the row to a later tick, which may already have reported.
		 */
		const settle = (
			row: DueRow,
			leaseUntil: DateTime.Utc,
			status: PrReviewPostMergeStatus,
			postMergeAfter: number | null,
			now: DateTime.Utc,
		) =>
			transitionRow({ table: "pr_reviews", id: row.id, from: ["waiting"], to: status }, (from) =>
				database.execute((db) =>
					db.run(
						PG.update(PrReviews)
							.set({ postMergeStatus: status, updatedAt: toMs(now), postMergeAfter })
							.where(($) => [
								$.orgId.eq(row.orgId),
								$.id.eq(row.id),
								$.commentAttempt.eq(row.commentAttempt),
								$.postMergeStatus.in_(...from),
								$.postMergeAfter.eq(toMs(leaseUntil)),
							])
							.returning("id"),
					),
				),
			)

		const later = (row: DueRow, leaseUntil: DateTime.Utc, at: DateTime.Utc, now: DateTime.Utc) =>
			settle(row, leaseUntil, "waiting", toMs(at), now)

		// Shadow executions stop at the same scheduling decision as the writer.
		const decide = Effect.fn("PrReviewPostMergeService.decide")(function* (
			row: DueRow,
			now: DateTime.Utc,
		) {
			const orgId = row.orgId
			const mergedAt = row.mergedAt === null ? now : DateTime.makeUnsafe(row.mergedAt)
			yield* Effect.annotateCurrentSpan({ orgId, "maple.pr_review.id": row.id })
			const facts = Option.getOrUndefined(decodeTelemetry(row.telemetryJson))
			const services = facts === undefined ? [] : postMergeServices(facts)
			// A review that only found a removed name has no service to narrow by: it reads every
			// service's versions and waits for the merge commit itself.
			const breaksOnly =
				facts !== undefined && services.length === 0 && openContractBreaks(facts).length > 0
			if (facts === undefined || (services.length === 0 && !breaksOnly)) {
				return { kind: "no_traffic" } as const
			}
			const versions = yield* telemetry.deploymentsSince(orgId, services, mergedAt, now)
			const commitTimes = yield* telemetry.commitTimes(
				orgId,
				row.repositoryId,
				Arr.map(versions, (version) => version.commitSha),
			)
			const picked = pickDeploy({
				versions,
				mergeCommitSha: row.mergeCommitSha,
				mergedAt,
				now,
				commitTimes,
				exactOnly: breaksOnly,
			})
			if (picked === undefined) {
				if (elapsed(mergedAt, now, POST_MERGE_GIVE_UP)) {
					return { kind: "no_deploy" } as const
				}
				return { kind: "waiting", at: DateTime.addDuration(now, POST_MERGE_RETRY) } as const
			}
			const deployAt = picked.deploy.firstSeen
			const windowStart = DateTime.subtractDuration(deployAt, POST_MERGE_WINDOW)
			const windowEnd = DateTime.addDuration(deployAt, POST_MERGE_WINDOW)
			// A full window of traffic after the deploy, and its rollups landed.
			const readable = DateTime.addDuration(windowEnd, ROLLUP_LAG)
			if (DateTime.isLessThan(now, readable)) {
				return { kind: "waiting", at: readable } as const
			}

			return { kind: "ready", facts, services, picked, deployAt, windowStart, windowEnd } as const
		})

		const observe = (row: DueRow, now: DateTime.Utc, driver: "cron" | PostMergeWake["mode"]) =>
			decide(row, now).pipe(
				Effect.tap((decision) =>
					Effect.logInfo("[PrReviewPostMerge] scheduling decision").pipe(
						Effect.annotateLogs({
							orgId: row.orgId,
							reviewId: row.id,
							attempt: row.commentAttempt,
							driver,
							dueAt: row.postMergeAfter,
							observedAt: toMs(now),
							decision: decision.kind,
							nextAt: decision.kind === "waiting" ? toMs(decision.at) : null,
						}),
					),
				),
			)

		const examine = Effect.fn("PrReviewPostMergeService.examine")(function* (
			row: DueRow,
			now: DateTime.Utc,
			leaseUntil: DateTime.Utc,
			driver: "cron" | "active",
		) {
			const decision = yield* observe(row, now, driver)
			if (decision.kind === "waiting") {
				yield* later(row, leaseUntil, decision.at, now)
				return "waiting" satisfies Outcome
			}
			if (decision.kind !== "ready") {
				yield* settle(row, leaseUntil, decision.kind, null, now)
				return "gave_up" satisfies Outcome
			}
			const { facts, services, picked, deployAt, windowStart, windowEnd } = decision
			const orgId = row.orgId
			const operations = comparedOperations(facts)
			const spanNames = Arr.map(operations, (operation) => operation.spanName)
			const linked = Arr.map(facts.linkedIssues, (issue) => issue.fingerprintHash)
			const [before, after, linkedBefore, linkedAfter, fresh, arriving] = yield* Effect.all(
				[
					spanNames.length === 0
						? Effect.succeed([])
						: telemetry.operationsIn(orgId, services, spanNames, windowStart, deployAt),
					spanNames.length === 0
						? Effect.succeed([])
						: telemetry.operationsIn(orgId, services, spanNames, deployAt, windowEnd),
					telemetry.issueCountsIn(orgId, linked, windowStart, deployAt),
					telemetry.issueCountsIn(orgId, linked, deployAt, windowEnd),
					telemetry.issuesFirstSeenSince(orgId, services, deployAt),
					telemetry.attributeKeysIn(orgId, deployAt, windowEnd),
				],
				{ concurrency: 3 },
			)
			const freshCounts = yield* telemetry.issueCountsIn(
				orgId,
				Arr.map(fresh, (issue) => issue.fingerprintHash),
				deployAt,
				windowEnd,
			)
			const hours = Duration.toHours(POST_MERGE_WINDOW)
			const compared = compareOperations(facts, before, after)
			const newIssues = Arr.map(
				Arr.filter(fresh, (issue) => (freshCounts.get(issue.fingerprintHash) ?? 0) > 0).slice(0, 10),
				(issue) =>
					new PrReviewPostMergeIssue({
						issueId: issue.id,
						title: issue.title,
						service: issue.service,
						beforePerHour: 0,
						afterPerHour: Num.round(
							Num.divideUnsafe(freshCounts.get(issue.fingerprintHash) ?? 0, hours),
							0,
						),
					}),
			)
			const linkedIssues = Arr.map(
				facts.linkedIssues,
				(issue) =>
					new PrReviewPostMergeIssue({
						issueId: issue.issueId,
						title: issue.title,
						service: issue.service,
						beforePerHour: Num.round(
							Num.divideUnsafe(linkedBefore.get(issue.fingerprintHash) ?? 0, hours),
							0,
						),
						afterPerHour: Num.round(
							Num.divideUnsafe(linkedAfter.get(issue.fingerprintHash) ?? 0, hours),
							0,
						),
					}),
			)
			// An empty key set means the read failed, not that every name stopped.
			const missing = arriving.size === 0 ? [] : missingAfterDeploy(facts, arriving)
			const regressed =
				Arr.some(compared, (operation) => operation.regressed) ||
				newIssues.length > 0 ||
				missing.length > 0
			const report = new PrReviewPostMerge({
				deploy: {
					service: picked.deploy.service,
					environment: picked.deploy.environment,
					commitSha: picked.deploy.commitSha,
					firstSeen: deployAt,
					exact: picked.exact,
				},
				windowMinutes: Duration.toMinutes(POST_MERGE_WINDOW),
				operations: compared,
				newIssues,
				linkedIssues,
				missing,
				verdict: regressed ? "regressed" : "clean",
			})

			// Stored before the post, and only while this examination still holds its lease: one that
			// outlived it lost the row to a later tick, which reports instead. A refused post still
			// leaves the look on the review.
			const stored = yield* encodePostMerge(report)
			const won = yield* database.execute((db) =>
				db.run(
					PG.update(PrReviews)
						.set({
							postMergeStatus: "reported",
							postMergeAfter: null,
							postMergeJson: stored,
							updatedAt: toMs(now),
						})
						.where(($) => [
							$.orgId.eq(orgId),
							$.id.eq(row.id),
							$.commentAttempt.eq(row.commentAttempt),
							$.postMergeStatus.eq("waiting"),
							$.postMergeAfter.eq(toMs(leaseUntil)),
						])
						.returning("id"),
				),
			)
			if (won.length === 0) return "skipped" satisfies Outcome
			yield* Effect.annotateCurrentSpan({
				"maple.pr_review.post_merge.verdict": report.verdict,
				"maple.pr_review.post_merge.exact_deploy": picked.exact,
				"maple.pr_review.post_merge.operations": compared.length,
				"maple.pr_review.post_merge.new_issues": newIssues.length,
				"maple.pr_review.post_merge.missing": missing.length,
			})
			yield* postComment(orgId, row, (repository) => renderPostMergeComment(row.id, report, repository))
			return "reported" satisfies Outcome
		})

		const postComment = (
			orgId: OrgId,
			row: DueRow,
			body: (repository: { readonly isPrivate: boolean; readonly htmlUrl: string }) => string,
		) =>
			Effect.gen(function* () {
				const repository = yield* repositories.getRepositoryById(orgId, row.repositoryId)
				if (Option.isNone(repository)) return
				const installation = yield* repositories.getInstallationById(
					orgId,
					repository.value.installationId,
				)
				if (Option.isNone(installation)) return
				const provider = yield* providers.resolve(repository.value.provider)
				const repo = repository.value
				yield* provider.postPullRequestReply(
					installation.value,
					{ externalRepoId: repo.externalRepoId, owner: repo.owner, name: repo.name },
					{ number: row.number, body: body(repo) },
				)
			}).pipe(
				Effect.catchCause((cause) =>
					Effect.logWarning("[PrReviewPostMerge] could not post the follow-up").pipe(
						Effect.annotateLogs({ orgId, reviewId: row.id, cause: summarizeCause(cause) }),
					),
				),
			)

		// The cron repair path and a workflow wake compete for exactly the same claim.
		const advance = (row: DueRow, now: DateTime.Utc, driver: "cron" | "active") =>
			Effect.gen(function* () {
				const leaseUntil = DateTime.addDuration(now, CLAIM)
				const claimed = yield* database.execute((db) =>
					db.run(
						PG.update(PrReviews)
							.set({ postMergeAfter: toMs(leaseUntil) })
							.where(($) => [
								$.orgId.eq(row.orgId),
								$.id.eq(row.id),
								$.commentAttempt.eq(row.commentAttempt),
								$.postMergeStatus.eq("waiting"),
								$.postMergeAfter.lte(toMs(now)),
							])
							.returning("id"),
					),
				)
				if (claimed.length === 0) return "skipped" as const
				return yield* examine(row, now, leaseUntil, driver).pipe(
					Effect.catchTag("@maple/backend/TransitionConflictError", () =>
						Effect.succeed("skipped" as const),
					),
					Effect.catchCause((cause) => {
						const mergedAt = row.mergedAt === null ? now : DateTime.makeUnsafe(row.mergedAt)
						const giveUp = elapsed(mergedAt, now, POST_MERGE_GIVE_UP)
						return Effect.logWarning(
							"[PrReviewPostMerge] could not examine a merged review",
						).pipe(
							Effect.annotateLogs({
								orgId: row.orgId,
								reviewId: row.id,
								cause: summarizeCause(cause),
							}),
							Effect.andThen(
								(giveUp
									? settle(row, leaseUntil, "failed", null, now)
									: later(row, leaseUntil, DateTime.addDuration(now, POST_MERGE_RETRY), now)
								).pipe(Effect.ignore),
							),
							Effect.as("failed" as const),
						)
					}),
				)
			}).pipe(
				Effect.catchTag("@maple/backend/lib/DatabaseError", (error) =>
					Effect.logWarning("[PrReviewPostMerge] claim failed").pipe(
						Effect.annotateLogs({ orgId: row.orgId, reviewId: row.id, cause: error.message }),
						Effect.as("failed" as const),
					),
				),
			)

		// Look one cron interval ahead. The indexed waiting row is also the outbox for
		// late reviews and recovery, so a failed start cannot strand the review.
		const upcoming = Effect.fn("PrReviewPostMergeService.upcoming")(function* (orgId?: OrgId) {
			const now = yield* DateTime.now
			const rows = yield* database.execute((db) =>
				db.run(
					PG.from(PrReviews)
						.select("id", "orgId", "commentAttempt", "postMergeAfter")
						.where(($) => [
							...(orgId === undefined ? [] : [$.orgId.eq(orgId)]),
							$.postMergeStatus.eq("waiting"),
							$.postMergeAfter.gt(toMs(now)),
							$.postMergeAfter.lte(toMs(DateTime.addDuration(now, Duration.minutes(5)))),
						])
						.orderBy(["postMergeAfter", "asc"])
						.limit(TICK_LIMIT),
				),
			)
			return Arr.flatMap(rows, (row) =>
				row.postMergeAfter === null
					? []
					: [
							{
								orgId: row.orgId,
								reviewId: row.id,
								commentAttempt: row.commentAttempt,
								dueAt: row.postMergeAfter,
							},
						],
			)
		})

		const wake = Effect.fn("PrReviewPostMergeService.wake")(function* (input: PostMergeWake) {
			const now = yield* DateTime.now
			const current = database.execute((db) =>
				db.run(
					PG.from(PrReviews)
						.select(($) => ({ ...$, telemetryJson: PG.undecoded($.telemetryJson) }))
						.where(($) => [
							$.orgId.eq(input.orgId),
							$.id.eq(input.reviewId),
							$.commentAttempt.eq(input.commentAttempt),
							$.postMergeStatus.eq("waiting"),
						])
						.limit(1),
				),
			)
			const [row] = yield* current
			if (row === undefined || row.postMergeAfter === null) return null
			if (row.postMergeAfter > toMs(now)) return row.postMergeAfter
			if (input.mode === "shadow") {
				const decision = yield* observe(row, now, "shadow").pipe(
					Effect.catchTag("@maple/backend/services/pr-review/PrReviewTelemetryReadError", () =>
						Effect.logWarning("[PrReviewPostMerge] shadow read failed").pipe(
							Effect.as(undefined),
						),
					),
				)
				if (decision === undefined) return "retry" as const
				return decision.kind === "waiting" ? toMs(decision.at) : null
			}
			const outcome = yield* advance(row, now, "active")
			if (outcome === "reported" || outcome === "gave_up") return null
			// A competing cron may have moved the deadline. Never spin on a failed claim.
			const [next] = yield* current
			if (next?.postMergeAfter == null) return null
			return next.postMergeAfter > toMs(now) ? next.postMergeAfter : ("retry" as const)
		})

		const runTick: PrReviewPostMergeServiceApi["runTick"] = Effect.gen(function* () {
			const now = yield* DateTime.now
			const due = yield* database.execute((db) =>
				db.run(
					PG.from(PrReviews)
						.select(($) => ({ ...$, telemetryJson: PG.undecoded($.telemetryJson) }))
						.where(($) => [$.postMergeStatus.eq("waiting"), $.postMergeAfter.lte(toMs(now))])
						.orderBy(["postMergeAfter", "asc"])
						.limit(TICK_LIMIT),
				),
			)
			const outcomes = yield* Effect.forEach(due, (row) => advance(row, now, "cron"), {
				concurrency: 2,
			})
			const count = (outcome: Outcome | "failed" | "skipped") =>
				Arr.filter(outcomes, (value) => value === outcome).length
			return {
				examined: Num.subtract(due.length, count("skipped")),
				reported: count("reported"),
				waiting: count("waiting"),
				gaveUp: count("gave_up"),
				failedRows: count("failed"),
			}
		}).pipe(
			Effect.withSpan("PrReviewPostMergeService.runTick"),
			Effect.catchCause((cause) =>
				Effect.logWarning("[PrReviewPostMerge] tick failed").pipe(
					Effect.annotateLogs({ cause: summarizeCause(cause) }),
					Effect.as({ examined: 0, reported: 0, waiting: 0, gaveUp: 0, failedRows: 1 }),
				),
			),
		)

		return { runTick, upcoming, wake } satisfies PrReviewPostMergeServiceApi
	}),
}) {
	static readonly layer = Layer.effect(this, this.make).pipe(
		Layer.provide(
			Layer.mergeAll(PrReviewTelemetryService.layer, VcsRepository.layer, VcsProviderRegistry.layer),
		),
	)
}
