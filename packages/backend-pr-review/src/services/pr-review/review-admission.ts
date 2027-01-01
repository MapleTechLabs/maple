import { randomUUID } from "node:crypto"
import {
	type GitCommitSha,
	type PrReviewRepositoryConfig,
	type OrgId,
	PrReviewId,
	type PrReviewSkipReason,
	PullRequestEventJob,
	type VcsRepo,
	type VcsRepositoryId,
} from "@maple/domain/http"
import { encodeChatTurnTenant, prReviewSessionId, pullRequestTurnOrigin } from "@maple/domain/chat-session"
import { UserId } from "@maple/primitives"
import * as Orm from "@maple-dev/effect-orm/database"
import * as PG from "@maple-dev/effect-orm/postgres"
import type { MapleDb } from "@maple/db/client"
import { type PrReviewRow, PrReviews, VcsRepositories } from "@maple/db/tables"
import {
	Array as Arr,
	Clock,
	Effect,
	Exit,
	Option,
	Schedule,
	Schema,
	String as Str,
	Number as Num,
} from "effect"
import { ChatSessions } from "@maple/backend-platform/bindings"
import { ApiClusterWake } from "@maple/backend-platform/cluster-wake"
import { nonInterruptCause, summarizeCause } from "@maple/backend-platform/describe-cause"
import type { VcsRepository } from "@maple/backend-vcs/VcsRepository"
import {
	countReviewStarted,
	reviewsStartedOn,
	uncountReviewStarted,
} from "@maple/backend-vcs/pr-review-activity"
import type { makeRepoUpstream } from "./repo-upstream"
import { VcsSyncQueue } from "@maple/backend-vcs/VcsSyncQueue"
import type { PrReviewServiceApi, PrReviewTriggerOutcome } from "./PrReviewService"
import {
	ACTIVE_STATUSES,
	toPersistence,
	type ReviewDbExecute,
	type makeReviewUpdates,
} from "./review-persistence"
import type { makeReviewProvider } from "./review-provider"
import type { makeFindingHistory } from "./finding-history"
import { buildReviewKickoff, withGeneratedPaths, type makeReviewKickoff } from "./review-kickoff"

/** The identity the review's turn runs as; the same actor the investigation pass uses. */
const internalServiceUserId = Schema.decodeSync(UserId)("internal-service")

/**
 * How long a push waits before its review starts. A burst of pushes then costs one review of the
 * last head instead of a started and aborted turn per push.
 */
export const PR_REVIEW_PUSH_DEBOUNCE_SECONDS = 90

const AGENT_UNAVAILABLE_ERROR = "agent_unavailable: the review agent is not configured; retry"
const START_FAILED_ERROR = "start_failed: the review agent could not start a turn; retry"

/** Actions that mean "the head commit is new or newly reviewable". */
const REVIEWABLE_ACTIONS: ReadonlySet<PullRequestEventJob["action"]> = new Set([
	"opened",
	"reopened",
	"synchronize",
	"ready_for_review",
])

/** Automation authors whose pull requests are dependency bumps, not features. */
const BOT_AUTHOR = /\[bot\]$|^(dependabot|renovate|github-actions)/i

/** Who started a review: the webhook, the webhook vouched for by a CI approval, or someone by name. */
type TriggerMode = "automatic" | "approved" | "requested"

/** GitHub associations trusted with what the reviewer reads and posts; on a public repository anyone else is not. */
const TRUSTED_ASSOCIATIONS: ReadonlySet<string> = new Set(["OWNER", "MEMBER", "COLLABORATOR"])

export const isTrustedAuthorAssociation = (association: string | undefined): boolean =>
	association !== undefined && TRUSTED_ASSOCIATIONS.has(Str.toUpperCase(association))

/** Automatic reviews one outside author may get per UTC day across the organization. */
const OUTSIDE_AUTHOR_DAILY_REVIEWS = 3

const DAY_MS = 86_400_000

/** Start of the current UTC day, for the quota window. */
export const utcDayStart = (nowMs: number): number => Num.subtract(nowMs, Num.remainder(nowMs, DAY_MS))

/** A review superseded before its turn began: it read nothing, spent nothing and may still get its first run. */
const neverStarted = (row: Pick<PrReviewRow, "status" | "startedAt">): boolean =>
	row.status === "skipped" && row.startedAt === null

/** One admission or start per repository at a time, so the day's last slot is given once. */
const lockAdmissions = (db: MapleDb, orgId: OrgId, repositoryId: VcsRepositoryId) =>
	db.execute(
		Orm.sql`select pg_advisory_xact_lock(hashtext(${`${orgId}:${repositoryId}`}), hashtext('pr_review_admission'))`,
	)

/** The day's reviews started, and those other pull requests have waiting: each of them holds a slot. */
const spentToday = Effect.fnUntraced(function* (
	db: MapleDb,
	orgId: OrgId,
	repositoryId: VcsRepositoryId,
	number: number,
	nowMs: number,
) {
	const dayStart = utcDayStart(nowMs)
	const started = yield* reviewsStartedOn(db, repositoryId, dayStart)
	const [waiting] = yield* db.run(
		PG.from(PrReviews)
			.select(() => ({ total: PG.count() }))
			.where(($) => [
				$.orgId.eq(orgId),
				$.repositoryId.eq(repositoryId),
				$.number.neq(number),
				$.status.eq("queued"),
				$.updatedAt.gte(dayStart),
			]),
	)
	return Num.sum(started, waiting?.total ?? 0)
})

/** What a reclaimed row starts over with: nothing of its earlier attempt's outcome. */
const freshAttempt = (baseSha: GitCommitSha | null, nowMs: number) =>
	({
		status: "queued",
		// An approval is asked for the base a review read, so the row follows this attempt's.
		baseSha,
		error: null,
		skipReason: null,
		publishError: null,
		reportJson: null,
		score: null,
		// The new review reads production again and earns its own post-merge look.
		telemetryJson: null,
		postMergeStatus: null,
		postMergeAfter: null,
		postMergeJson: null,
		startedAt: null,
		finishedAt: null,
		updatedAt: nowMs,
	}) as const

/**
 * Queues again a head whose review an older push, delivered late, ended before it ran. Its own delayed
 * copy may have come and gone, so the caller starts it.
 */
const requeueUnstarted = Effect.fnUntraced(function* (
	db: MapleDb,
	head: {
		readonly orgId: OrgId
		readonly repositoryId: VcsRepositoryId
		readonly number: number
		readonly headSha: GitCommitSha
		readonly baseSha: GitCommitSha
	},
	nowMs: number,
) {
	const [row] = yield* db.run(
		PG.update(PrReviews)
			.set(freshAttempt(head.baseSha, nowMs))
			.where(($) => [
				$.orgId.eq(head.orgId),
				$.repositoryId.eq(head.repositoryId),
				$.number.eq(head.number),
				$.headSha.eq(head.headSha),
				$.status.eq("skipped"),
				$.skipReason.eq("superseded"),
				$.startedAt.isNull(),
			])
			.returning("id"),
	)
	return row?.id
})

const newReviewId = (): PrReviewId => Schema.decodeSync(PrReviewId)(randomUUID())

interface Admission {
	readonly orgId: OrgId
	readonly repo: VcsRepo
	readonly job: PullRequestEventJob
	readonly headSha: GitCommitSha
	readonly requested: boolean
	readonly dailyLimit: number | undefined
	readonly nowMs: number
}

const admitHead = Effect.fnUntraced(function* (db: MapleDb, input: Admission) {
	const { orgId, repo, job, headSha, requested, dailyLimit, nowMs } = input
	const baseSha = job.baseSha ?? null
	yield* lockAdmissions(db, orgId, repo.id)
	const [existing] = yield* db.run(
		PG.from(PrReviews)
			.select("id", "status", "startedAt")
			.where(($) => [
				$.orgId.eq(orgId),
				$.repositoryId.eq(repo.id),
				$.number.eq(job.number),
				$.headSha.eq(headSha),
			])
			.limit(1)
			.forUpdate(),
	)
	if (existing?.status === "queued" || existing?.status === "running")
		return { _tag: "Active", reviewId: existing.id } as const
	// A failed review is retried in place, which its own error message promises. One that ran
	// is never refused, though it counts again; one that never ran gave its slot back.
	const retry = existing?.status === "failed"
	// Asked for by name, a head already reviewed is reviewed again. Reopening gives a head
	// whose review the close cancelled its first one.
	const restart =
		existing !== undefined && (requested || (job.action === "reopened" && neverStarted(existing)))
	if (existing !== undefined && !retry && !restart) return { _tag: "Duplicate" } as const

	// This head replaces the pull request's other reviews, and takes the slot of one still
	// waiting. Decided here: a later look could end the review of a head newer than this one.
	const replaced = yield* db.run(
		PG.from(PrReviews)
			.select("id", "sessionId", "headSha")
			.where(($) => [
				$.orgId.eq(orgId),
				$.repositoryId.eq(repo.id),
				$.number.eq(job.number),
				$.headSha.neq(headSha),
				$.status.in_(...ACTIVE_STATUSES),
			])
			.forUpdate(),
	)
	const replacedIds = Arr.map(replaced, (row) => row.id)
	const ranBefore = retry && existing.startedAt !== null
	if (
		dailyLimit !== undefined &&
		!ranBefore &&
		(yield* spentToday(db, orgId, repo.id, job.number, nowMs)) >= dailyLimit
	)
		return { _tag: "Quota" } as const
	if (Arr.isReadonlyArrayNonEmpty(replacedIds))
		yield* db.run(
			PG.update(PrReviews)
				.set({
					status: "skipped",
					skipReason: "superseded",
					finishedAt: nowMs,
					updatedAt: nowMs,
				})
				.where(($) => [$.orgId.eq(orgId), $.id.in_(...replacedIds)]),
		)

	if (existing !== undefined) {
		yield* db.run(
			PG.update(PrReviews)
				.set(($) => ({
					...freshAttempt(baseSha, nowMs),
					// A review that ran and is asked for again is a new one, with its own comment.
					...(retry || neverStarted(existing)
						? undefined
						: { commentAttempt: $.commentAttempt.add(1) }),
				}))
				.where(($) => [$.orgId.eq(orgId), $.id.eq(existing.id)]),
		)
		return { _tag: "Reclaimed", reviewId: existing.id, replaced, ranBefore } as const
	}
	const reviewId = newReviewId()
	const inserted = yield* db.run(
		PG.insertInto(PrReviews)
			.values({
				id: reviewId,
				orgId,
				repositoryId: repo.id,
				number: job.number,
				headSha,
				baseSha,
				url: job.url,
				title: job.title,
				authorLogin: job.authorLogin,
				status: "queued",
				sessionId: prReviewSessionId(orgId, reviewId),
				createdAt: nowMs,
				updatedAt: nowMs,
			})
			.onConflictDoNothing({ target: ["repositoryId", "number", "headSha"] })
			.returning("id"),
	)
	return inserted.length === 0
		? ({ _tag: "Duplicate" } as const)
		: ({ _tag: "Inserted", reviewId, replaced } as const)
})

/** Moves an admitted review to `running` and counts it, or says why it may not start. */
const claimKickoff = Effect.fnUntraced(function* (
	db: MapleDb,
	input: {
		readonly orgId: OrgId
		readonly reviewId: PrReviewId
		readonly repositoryId: VcsRepositoryId
		readonly number: number
		readonly dailyLimit: number | undefined
		/** Whether its admission holds a slot of the day `admittedAt` is on. */
		readonly hasSlot: boolean
		/** The retry of a review that ran: never refused, whatever day it starts on. */
		readonly ranBefore: boolean
		readonly admittedAt: number
	},
) {
	const { orgId, reviewId, repositoryId, number, dailyLimit, hasSlot, ranBefore, admittedAt } = input
	yield* lockAdmissions(db, orgId, repositoryId)
	// Before the review, in the order a purge takes them; a purged repository counts nothing.
	const parent = yield* db.run(
		PG.from(VcsRepositories)
			.select("id")
			.where(($) => [$.orgId.eq(orgId), $.id.eq(repositoryId)])
			.forShare(),
	)
	// The kickoff's reads can cross midnight, and a slot is only good for its own day.
	const claimedAt = yield* Clock.currentTimeMillis
	if (
		dailyLimit !== undefined &&
		!ranBefore &&
		!(hasSlot && utcDayStart(claimedAt) === utcDayStart(admittedAt)) &&
		(yield* spentToday(db, orgId, repositoryId, number, claimedAt)) >= dailyLimit
	) {
		const refused = yield* db.run(
			PG.update(PrReviews)
				.set({
					status: "skipped",
					skipReason: "quota",
					finishedAt: admittedAt,
					updatedAt: admittedAt,
				})
				.where(($) => [$.orgId.eq(orgId), $.id.eq(reviewId), $.status.eq("queued")])
				.returning("id"),
		)
		return refused.length === 0 ? undefined : ("quota" as const)
	}
	const [claimed] = yield* db.run(
		PG.update(PrReviews)
			.set({ status: "running", startedAt: claimedAt, updatedAt: claimedAt })
			.where(($) => [$.orgId.eq(orgId), $.id.eq(reviewId), $.status.eq("queued")])
			.returning("commentAttempt"),
	)
	if (claimed !== undefined && parent.length > 0)
		yield* countReviewStarted(db, orgId, repositoryId, utcDayStart(claimedAt))
	return Option.getOrUndefined(
		Option.map(Option.fromUndefinedOr(claimed), (claimed) => ({ ...claimed, claimedAt })),
	)
})

/**
 * Gives back the slot of a claim whose turn never ran, and leaves the review as never started. One
 * asked for again meanwhile keeps its own start; one already given back stays as it is.
 */
const returnClaimedSlot = Effect.fnUntraced(function* (
	db: MapleDb,
	orgId: OrgId,
	reviewId: PrReviewId,
	repositoryId: VcsRepositoryId,
	claim: { readonly commentAttempt: number; readonly claimedAt: number },
) {
	const [row] = yield* db.run(
		PG.from(PrReviews)
			.select("status", "startedAt", "commentAttempt")
			.where(($) => [$.orgId.eq(orgId), $.id.eq(reviewId)])
			.forUpdate(),
	)
	if (row === undefined) return
	if (row.commentAttempt === claim.commentAttempt) {
		const unused = row.status === "running" || row.status === "skipped"
		if (!unused || row.startedAt !== claim.claimedAt) return
		yield* db.run(
			PG.update(PrReviews)
				.set({ startedAt: null })
				.where(($) => [$.orgId.eq(orgId), $.id.eq(reviewId)]),
		)
	}
	yield* uncountReviewStarted(db, repositoryId, utcDayStart(claim.claimedAt))
})

const encodePullRequestEventJobJson = Schema.encodeSync(Schema.fromJsonString(PullRequestEventJob))

export const makeReviewAdmission = (options: {
	readonly dbExecute: ReviewDbExecute
	readonly repositories: VcsRepository["Service"]
	readonly upstream: Effect.Success<typeof makeRepoUpstream>
	readonly updates: ReturnType<typeof makeReviewUpdates>
	readonly provider: Pick<
		ReturnType<typeof makeReviewProvider>,
		"postReviewStatus" | "withdrawApprovals" | "postPausedCheck"
	>
	readonly kickoff: Pick<ReturnType<typeof makeReviewKickoff>, "telemetryFor" | "repositoryRules">
	readonly history: Pick<
		ReturnType<typeof makeFindingHistory>,
		"followUpFor" | "loadTracked" | "syncThreads"
	>
	readonly schedulePostMerge: (
		orgId: OrgId,
		repositoryId: VcsRepositoryId,
		merge: {
			readonly number: number
			readonly mergeCommitSha: string | null
			readonly mergedAtMs: number
		},
		nowMs: number,
	) => Effect.Effect<void>
	readonly remindOpenMergeSteps: (
		orgId: OrgId,
		repo: VcsRepo,
		number: number,
		nowMs: number,
	) => Effect.Effect<void>
}) =>
	Effect.gen(function* () {
		const { dbExecute, repositories, schedulePostMerge, remindOpenMergeSteps } = options
		const { canPush, upstreamFor } = options.upstream
		const { followUpFor, loadTracked, syncThreads } = options.history
		const { update, updateWhere } = options.updates
		const { postReviewStatus, withdrawApprovals, postPausedCheck } = options.provider
		const { telemetryFor, repositoryRules } = options.kickoff
		// Present inside a Worker, absent in tests; without it a trigger records `agent_unavailable`.
		const chatSessionsOption = yield* Effect.serviceOption(ChatSessions)
		const chatSessions = Option.getOrUndefined(chatSessionsOption)
		// Present where webhooks are consumed; without it a push's review starts at once.
		const syncQueueOption = yield* Effect.serviceOption(VcsSyncQueue)
		const syncQueue = Option.getOrUndefined(syncQueueOption)

		/** `messageId` aims at that turn alone, so a repeat running in the same session goes on. */
		const abortTurn = (reviewId: PrReviewId, sessionId: string, messageId?: string) =>
			chatSessions === undefined
				? Effect.void
				: chatSessions
						.session(sessionId)
						.abort(
							"superseded",
							Option.getOrUndefined(
								Option.map(Option.fromUndefinedOr(messageId), (messageId) => ({
									messageId,
									mayStopProbe: false,
								})),
							),
						)
						.pipe(
							Effect.catchCauseFilter(nonInterruptCause, (cause) =>
								Effect.logWarning("Could not abort a superseded review turn").pipe(
									Effect.annotateLogs({ reviewId, cause: summarizeCause(cause) }),
								),
							),
						)

		/** What a review marked superseded leaves behind: its turn is stopped and its notice replaced. */
		const settleSuperseded = (
			orgId: OrgId,
			repo: VcsRepo,
			number: number,
			row: Pick<PrReviewRow, "id" | "sessionId" | "headSha">,
		) =>
			Effect.gen(function* () {
				if (row.sessionId !== null) yield* abortTurn(row.id, row.sessionId)
				// Its comment would otherwise say it is reviewing forever: drop it, and skip the check.
				yield* postReviewStatus(orgId, row.id, repo, number, {
					kind: "superseded",
					headSha: row.headSha,
				})
			})

		/** Ends every review of the pull request in flight, whatever head it read. */
		const supersede = Effect.fn("PrReviewService.supersede")(function* (
			orgId: OrgId,
			repo: VcsRepo,
			number: number,
			nowMs: number,
		) {
			// From an active state only, like completion: whichever moves the row first owns its comment,
			// so a summary published meanwhile is never deleted.
			const rows = yield* dbExecute((db) =>
				db.run(
					PG.update(PrReviews)
						.set({
							status: "skipped",
							skipReason: "superseded",
							finishedAt: nowMs,
							updatedAt: nowMs,
						})
						.where(($) => [
							$.orgId.eq(orgId),
							$.repositoryId.eq(repo.id),
							$.number.eq(number),
							$.status.in_(...ACTIVE_STATUSES),
						])
						.returning("id", "sessionId", "headSha"),
				),
			)
			yield* Effect.forEach(rows, (row) => settleSuperseded(orgId, repo, number, row), {
				discard: true,
			})
		})

		const skip = (reason: PrReviewSkipReason): PrReviewTriggerOutcome => ({
			reviewId: null,
			outcome: "skipped",
			skipReason: reason,
		})

		/**
		 * A failed row for this head, reclaimed for another attempt.
		 *
		 * The row's own error message promises a retry. The conditional update is the claim: two
		 * deliveries racing here reclaim it once.
		 */
		const reclaimFailed = Effect.fn("PrReviewService.reclaimFailed")(function* (
			orgId: OrgId,
			repositoryId: VcsRepositoryId,
			number: number,
			headSha: GitCommitSha,

			/** The base this attempt reads against, which may differ from the earlier attempt's. */
			baseSha: GitCommitSha | null,
			nowMs: number,
		) {
			const rows = yield* dbExecute((db) =>
				db.run(
					PG.update(PrReviews)
						// It retries in place, so its comment replaces its own failure notice.
						.set(freshAttempt(baseSha, nowMs))
						.where(($) => [
							$.orgId.eq(orgId),
							$.repositoryId.eq(repositoryId),
							$.number.eq(number),
							$.headSha.eq(headSha),
							$.status.eq("failed"),
						])
						.returning("id"),
				),
			)
			return rows[0]?.id
		})

		/**
		 * Decide whether this head gets a review, and reserve it. One admission per repository at a
		 * time, so two pull requests never both take the day's last slot.
		 */
		const admit = Effect.fn("PrReviewService.admit")(function* (input: Admission) {
			return yield* dbExecute((db) => db.transaction(admitHead(db, input)))
		})

		/**
		 * The rest of a trigger once a row is ours: claim the session's turn and record how it went.
		 * One path for a fresh row and a reclaimed one.
		 */
		const start = Effect.fn("PrReviewService.start")(function* (input: {
			readonly orgId: OrgId
			readonly reviewId: PrReviewId
			readonly repo: VcsRepo
			readonly job: PullRequestEventJob
			readonly headSha: GitCommitSha
			readonly superseded: number
			readonly nowMs: number
			readonly config: PrReviewRepositoryConfig
			/** Whether its admission holds one of today's slots; without one the limit is asked again. */
			readonly hasSlot: boolean
			readonly ranBefore?: boolean
		}) {
			const { orgId, reviewId, repo, job, headSha, superseded, nowMs, config, hasSlot } = input
			const sessionId = prReviewSessionId(orgId, reviewId)
			const annotate = (outcome: string, extra?: Record<string, string | number | boolean>) =>
				Effect.annotateCurrentSpan({
					orgId,
					"maple.pr_review.id": reviewId,
					"maple.pr_review.outcome": outcome,
					...extra,
				})

			const stub = chatSessions?.session(sessionId)
			if (stub === undefined) {
				yield* updateWhere(orgId, reviewId, ACTIVE_STATUSES, {
					status: "failed",
					error: AGENT_UNAVAILABLE_ERROR,
					finishedAt: nowMs,
					updatedAt: nowMs,
				})
				yield* annotate("failed", { "maple.pr_review.skip_reason": "agent_unavailable" })
				return { reviewId, outcome: "failed" as const, skipReason: "agent_unavailable" as const }
			}

			const followUp = yield* followUpFor(
				orgId,
				repo,
				job.number,
				headSha,
				job.baseSha,
				nowMs,
				config,
			).pipe(
				Effect.catchCauseFilter(nonInterruptCause, (cause) =>
					Effect.logWarning(
						"[PrReview] could not read earlier findings; reviewing from scratch",
					).pipe(
						Effect.annotateLogs({ orgId, reviewId, cause: summarizeCause(cause) }),
						Effect.as(undefined),
					),
				),
			)
			const [repositoryFacts, telemetry] = yield* Effect.all(
				[
					repositoryRules(orgId, repo, job.baseSha ?? job.baseRef ?? repo.defaultBranch),
					telemetryFor(orgId, repo, job.number, headSha),
				],
				{ concurrency: "unbounded" },
			)
			if (telemetry !== undefined) {
				// Read back at submit, where the facts become findings and the gate.
				yield* update(orgId, reviewId, { telemetryJson: telemetry }).pipe(
					Effect.catch((error) =>
						Effect.logWarning("[PrReview] could not store the telemetry facts").pipe(
							Effect.annotateLogs({ orgId, reviewId, error: error.message }),
						),
					),
				)
			}
			const text = buildReviewKickoff({
				repository: repo.fullName,
				number: job.number,
				url: job.url,
				title: job.title,
				authorLogin: job.authorLogin,
				headRef: job.headRef,
				baseRef: job.baseRef,
				headSha,
				baseSha: job.baseSha,
				fork:
					job.headRepoFullName !== undefined &&
					job.headRepoFullName !== null &&
					Str.toLowerCase(job.headRepoFullName) !== Str.toLowerCase(repo.fullName),
				body: job.body,
				// Generated files join the ignored paths for this pass only, so the coverage gate
				// never asks for them; the stored settings stay the maintainers' own.
				config: withGeneratedPaths(config, repositoryFacts?.generated ?? []),
				...Option.match(Option.fromUndefinedOr(followUp), {
					onNone: () => undefined,
					onSome: (followUp) => ({ followUp }),
				}),
				...Option.match(Option.fromUndefinedOr(repositoryFacts), {
					onNone: () => undefined,
					onSome: (repositoryFacts) => ({ rules: repositoryFacts.rules }),
				}),
				...Option.match(Option.fromUndefinedOr(telemetry), {
					onNone: () => undefined,
					onSome: (telemetry) => ({ telemetry }),
				}),
				isPrivate: repo.isPrivate,
				// Off, the agent reads what a public repository's would.
				mapleTools: config.mapleToolAccess !== false,
			})
			// Claim the row as `running` before starting the turn so a concurrent PR close
			// (which cancels only `queued` rows) cannot mark an in-flight kickoff `superseded`.
			const started = yield* dbExecute((db) =>
				db.transaction(
					claimKickoff(db, {
						orgId,
						reviewId,
						repositoryId: repo.id,
						number: job.number,
						dailyLimit: config.dailyLimit,
						hasSlot,
						ranBefore: input.ranBefore === true,
						admittedAt: nowMs,
					}),
				),
			)
			if (started === undefined) {
				yield* annotate("skipped", { "maple.pr_review.skip_reason": "superseded" })
				return skip("superseded")
			}
			if (started === "quota") {
				yield* annotate("skipped", {
					"maple.pr_review.skip_reason": "quota",
					"maple.pr_review.repository_limit": config.dailyLimit ?? 0,
				})
				return skip("quota")
			}
			const attempt = started.commentAttempt
			// Whether this start still owns the row. An unreadable row goes on: the turn's own check
			// refuses a review that is no longer active.
			const ownership = dbExecute((db) =>
				db.run(
					PG.from(PrReviews)
						.select("status", "commentAttempt")
						.where(($) => [$.orgId.eq(orgId), $.id.eq(reviewId)])
						.limit(1),
				),
			).pipe(
				Effect.map(([row]) =>
					row?.commentAttempt !== attempt
						? ("restarted" as const)
						: row.status === "skipped"
							? ("superseded" as const)
							: ("ours" as const),
				),
				Effect.orElseSucceed(() => "ours" as const),
			)
			// No turn ran, so the day gets its slot back; failing to say so only costs that slot.
			const returnSlot = dbExecute((db) =>
				db.transaction(returnClaimedSlot(db, orgId, reviewId, repo.id, started)),
			).pipe(
				Effect.catchCauseFilter(nonInterruptCause, (cause) =>
					Effect.logWarning("[PrReview] could not return an unused daily review").pipe(
						Effect.annotateLogs({ orgId, reviewId, cause: summarizeCause(cause) }),
					),
				),
			)
			const giveUp = Effect.fnUntraced(function* (lostTo: "restarted" | "superseded") {
				// The starting notice may have landed after the newer head's: say again that this ended.
				// Asked for again meanwhile, the head's check belongs to that newer attempt.
				if (lostTo === "superseded")
					yield* postReviewStatus(
						orgId,
						reviewId,
						repo,
						job.number,
						{ kind: "superseded", headSha },
						attempt,
					)
				yield* annotate("skipped", { "maple.pr_review.skip_reason": "superseded" })
				return skip("superseded")
			})
			// Before the turn, so a fast turn's finished summary is never overwritten by this notice.
			yield* postReviewStatus(
				orgId,
				reviewId,
				repo,
				job.number,
				{ kind: "reviewing", headSha },
				attempt,
			)
			const beforeTurn = yield* ownership
			if (beforeTurn !== "ours") {
				yield* returnSlot
				return yield* giveUp(beforeTurn)
			}
			const claimed = yield* Effect.exit(
				stub.beginTurn({
					sessionId,
					messageId: randomUUID(),
					text,
					origin: pullRequestTurnOrigin(repo, config),
					tenant: encodeChatTurnTenant({
						orgId,
						userId: internalServiceUserId,
						roles: [],
						authMode: "self_hosted",
					}),
				}),
			)
			if (Exit.isFailure(claimed) || claimed.value === undefined) {
				if (Exit.isFailure(claimed)) {
					yield* Effect.logWarning("Pull request review turn could not be started").pipe(
						Effect.annotateLogs({ orgId, reviewId, error: summarizeCause(claimed.cause) }),
					)
				}
				yield* returnSlot
				const afterFailure = yield* ownership
				if (afterFailure !== "ours") return yield* giveUp(afterFailure)
				const failed = yield* updateWhere(orgId, reviewId, ACTIVE_STATUSES, {
					status: "failed",
					error: START_FAILED_ERROR,
					// No turn ran, so closing and reopening the pull request still earns its first review.
					startedAt: null,
					finishedAt: nowMs,
					updatedAt: nowMs,
				}).pipe(Effect.retry({ schedule: Schedule.exponential("200 millis"), times: 2 }))
				// Not ours to report when the turn already finished or a newer head took over.
				if (failed)
					yield* postReviewStatus(orgId, reviewId, repo, job.number, {
						kind: "failed",
						headSha,
						reason: "start_failed",
					})
				yield* annotate("failed")
				return { reviewId, outcome: "failed" as const }
			}
			// Superseded while the turn was being claimed: the newer head's abort found nothing to stop.
			const afterClaim = yield* ownership
			if (afterClaim !== "ours") {
				yield* abortTurn(reviewId, sessionId, claimed.value.turnMessageId)
				return yield* giveUp(afterClaim)
			}
			yield* annotate("started", { "maple.pr_review.superseded": superseded })
			return { reviewId, outcome: "started" as const }
		})

		const trigger = Effect.fn("PrReviewService.onPullRequestEvent")(function* (
			orgId: OrgId,
			job: PullRequestEventJob,
			mode: TriggerMode = "automatic",
		) {
			const requested = mode === "requested"
			const annotate = (outcome: string, extra?: Record<string, string | number | boolean>) =>
				Effect.annotateCurrentSpan({
					orgId,
					"vcs.repository.full_name": job.repoFullName,
					"vcs.pull_request.number": job.number,
					"vcs.pull_request.action": job.action,
					"maple.pr_review.outcome": outcome,
					...extra,
				})

			if (job.action === "closed") {
				// The last look at the pull request's findings: what the author made of them.
				const closedRepo = yield* repositories
					.resolveRepository(orgId, job.provider, job.externalRepoId)
					.pipe(Effect.mapError(toPersistence))
				if (Option.isSome(closedRepo)) {
					const nowMs = yield* Clock.currentTimeMillis
					// Durably cancel any queued (or retryable start-failed) reviews for this PR so a
					// delayed FlushPush still skips even if the debounce Durable Object moved or evicted.
					yield* dbExecute((db) =>
						db.run(
							PG.update(PrReviews)
								.set({
									status: "skipped",
									skipReason: "superseded",
									finishedAt: nowMs,
									updatedAt: nowMs,
								})
								.where(($) => [
									$.orgId.eq(orgId),
									$.repositoryId.eq(closedRepo.value.id),
									$.number.eq(job.number),
									PG.or(
										$.status.eq("queued"),
										PG.and($.status.eq("failed"), $.error.eq(START_FAILED_ERROR)),
									),
								]),
						),
					)
					if (job.merged) {
						// Stamped on every review of the pull request, for time to merge.
						const repositoryId = closedRepo.value.id
						yield* dbExecute((db) =>
							db.run(
								PG.update(PrReviews)
									.set({
										mergedAt: job.mergedAtMs ?? nowMs,
										// Kept on every row, for a review still running to schedule its own look.
										mergeCommitSha: job.mergeCommitSha,
									})
									.where(($) => [
										$.orgId.eq(orgId),
										$.repositoryId.eq(repositoryId),
										$.number.eq(job.number),
									]),
							),
						)
						yield* schedulePostMerge(
							orgId,
							repositoryId,
							{
								number: job.number,
								mergeCommitSha: job.mergeCommitSha,
								mergedAtMs: job.mergedAtMs ?? nowMs,
							},
							nowMs,
						)
						yield* remindOpenMergeSteps(orgId, closedRepo.value, job.number, nowMs)
					}
					const tracked = yield* loadTracked(orgId, closedRepo.value.id, job.number)
					if (tracked.length > 0) {
						// No delta on close: reactions and dismissal replies only.
						yield* syncThreads(orgId, closedRepo.value, job.number, tracked, nowMs, undefined)
						yield* annotate("synced", { "maple.pr_review.merged": job.merged })
					}
				}
			}
			// Retargeting a pull request at another base changes the merged diff under an approval
			// of the same head, so that edit withdraws. A title or description edit does not.
			if (job.action === "edited" && job.baseChanged === true) {
				const edited = yield* repositories
					.resolveRepository(orgId, job.provider, job.externalRepoId)
					.pipe(Effect.mapError(toPersistence))
				if (Option.isSome(edited) && edited.value.prReviewEnabled) {
					const editedConfig = yield* repositories
						.getEffectivePrReviewConfig(orgId, edited.value.id)
						.pipe(Effect.mapError(toPersistence))
					if (editedConfig.autoApprove === true) {
						// A review still running read the diff against the old base: it ends here, so
						// what it found cannot approve the pull request as it now stands.
						const editedAt = yield* Clock.currentTimeMillis
						yield* supersede(orgId, edited.value, job.number, editedAt)
						yield* withdrawApprovals(
							orgId,
							edited.value,
							job.number,
							"the pull request's base branch changed since it approved",
						)
					}
				}
			}
			if (!REVIEWABLE_ACTIONS.has(job.action)) {
				yield* annotate("skipped", { "maple.pr_review.skip_reason": "action" })
				return skip("action")
			}
			const repository = yield* repositories
				.resolveRepository(orgId, job.provider, job.externalRepoId)
				.pipe(Effect.mapError(toPersistence))
			// Counted with review on or off: Code review shows the reviews a repository could get.
			if (job.action === "opened" && Option.isSome(repository)) {
				const openedAt = yield* Clock.currentTimeMillis
				yield* repositories
					.recordPullRequestOpened(orgId, repository.value.id, openedAt)
					.pipe(
						Effect.catchCauseFilter(nonInterruptCause, (cause) =>
							Effect.logWarning("[PrReview] could not count the opened pull request").pipe(
								Effect.annotateLogs({ orgId, cause: summarizeCause(cause) }),
							),
						),
					)
			}
			if (Option.isNone(repository) || !repository.value.prReviewEnabled) {
				yield* annotate("skipped", { "maple.pr_review.skip_reason": "disabled" })
				return skip("disabled")
			}
			const repo: VcsRepo = repository.value
			const config = yield* repositories
				.getEffectivePrReviewConfig(orgId, repo.id)
				.pipe(Effect.mapError(toPersistence))
			// A new head leaves any approval Maple gave about other code, whatever becomes of this push's
			// review: it may be skipped, end early or never publish. The delayed copy of the push is
			// the same head, so it asks nothing again, and an approval of this very head (a repeated
			// event, after its review approved) stands.
			if (config.autoApprove === true && job.action === "synchronize" && job.deferredReview !== true) {
				yield* withdrawApprovals(
					orgId,
					repo,
					job.number,
					"new commits were pushed since it approved",
					job.headSha,
				)
			}
			if (job.draft === true && config.reviewDrafts !== true && !requested) {
				yield* annotate("skipped", { "maple.pr_review.skip_reason": "draft" })
				return skip("draft")
			}
			const headSha = job.headSha
			if (headSha === undefined) {
				yield* annotate("skipped", { "maple.pr_review.skip_reason": "no_head_sha" })
				return skip("no_head_sha")
			}
			const nowMs = yield* Clock.currentTimeMillis
			// The delayed copy of a push: admission checks already passed when the row was queued.
			// Hydrate private PR fields from Postgres (and body from the provider) so cluster
			// mailboxes never persist private PR content past org erasure.
			if (job.deferredReview === true) {
				const queued = yield* dbExecute((db) =>
					db.run(
						PG.from(PrReviews)
							.select("id", "title", "authorLogin", "updatedAt")
							.where(($) => [
								$.orgId.eq(orgId),
								$.repositoryId.eq(repo.id),
								$.number.eq(job.number),
								$.headSha.eq(headSha),
								$.status.eq("queued"),
							])
							.limit(1),
					),
				)
				let reviewId = queued[0]?.id
				// Queued on an earlier day, or failed before it ran: neither holds one of today's slots.
				const hasSlot = (queued[0]?.updatedAt ?? 0) >= utcDayStart(nowMs)
				let storedTitle = queued[0]?.title ?? null
				let storedAuthor = queued[0]?.authorLogin ?? null
				if (reviewId === undefined) {
					// If an earlier deferred kickoff failed at `beginTurn`, the row sits in `failed`
					// with `START_FAILED_ERROR`. Reclaim it only if no newer review exists for this PR.
					const [failedRow] = yield* dbExecute((db) =>
						db.run(
							PG.from(PrReviews)
								.select("id", "createdAt", "title", "authorLogin")
								.where(($) => [
									$.orgId.eq(orgId),
									$.repositoryId.eq(repo.id),
									$.number.eq(job.number),
									$.headSha.eq(headSha),
									$.status.eq("failed"),
									$.error.eq(START_FAILED_ERROR),
								])
								.limit(1),
						),
					)
					if (failedRow !== undefined) {
						const newer = yield* dbExecute((db) =>
							db.run(
								PG.from(PrReviews)
									.select("id")
									.where(($) => [
										$.orgId.eq(orgId),
										$.repositoryId.eq(repo.id),
										$.number.eq(job.number),
										$.headSha.neq(headSha),
										$.createdAt.gte(failedRow.createdAt),
									])
									.limit(1),
							),
						)
						if (newer.length === 0) {
							reviewId = yield* reclaimFailed(
								orgId,
								repo.id,
								job.number,
								headSha,
								job.baseSha ?? null,
								nowMs,
							)
							storedTitle = failedRow.title
							storedAuthor = failedRow.authorLogin
						}
					}
				}
				if (reviewId === undefined) {
					yield* annotate("skipped", { "maple.pr_review.skip_reason": "superseded" })
					return skip("superseded")
				}
				let hydratedTitle = job.title ?? storedTitle
				let hydratedAuthor = job.authorLogin ?? storedAuthor
				let hydratedBody = job.body
				if (hydratedBody === null) {
					const fetched = yield* upstreamFor(orgId, repo).pipe(
						Effect.flatMap(
							Option.match({
								onNone: () => Effect.succeedNone,
								onSome: ({ provider, installation, ref }) =>
									provider
										.fetchPullRequestHead(installation, ref, job.number)
										.pipe(Effect.asSome),
							}),
						),
						Effect.catchCauseFilter(nonInterruptCause, (cause) =>
							Effect.logWarning(
								"[PrReview] could not hydrate deferred pull request body from provider",
							).pipe(
								Effect.annotateLogs({
									orgId,
									reviewId,
									number: job.number,
									cause: summarizeCause(cause),
								}),
								Effect.as(Option.none()),
							),
						),
					)
					// A newer push already moved the pull request on: its own review reads that head.
					if (Option.isSome(fetched) && fetched.value.headSha !== headSha) {
						const ended = yield* updateWhere(orgId, reviewId, ["queued"], {
							status: "skipped",
							skipReason: "superseded",
							finishedAt: nowMs,
							updatedAt: nowMs,
						})
						if (ended)
							yield* postReviewStatus(orgId, reviewId, repo, job.number, {
								kind: "superseded",
								headSha,
							})
						const live = fetched.value
						const requeued =
							ended && live.state === "open"
								? yield* dbExecute((db) =>
										requeueUnstarted(
											db,
											{ ...live, orgId, repositoryId: repo.id, number: job.number },
											nowMs,
										),
									)
								: undefined
						if (requeued !== undefined)
							return yield* start({
								orgId,
								reviewId: requeued,
								repo,
								job: { ...job, ...live },
								headSha: live.headSha,
								superseded: 1,
								nowMs,
								config,
								hasSlot: false,
							})
						yield* annotate("skipped", { "maple.pr_review.skip_reason": "superseded" })
						return skip("superseded")
					}
					if (Option.isSome(fetched)) {
						hydratedBody = fetched.value.body
						hydratedTitle = hydratedTitle ?? fetched.value.title
						hydratedAuthor = hydratedAuthor ?? fetched.value.authorLogin
					}
				}
				const hydratedJob: PullRequestEventJob = {
					...job,
					title: hydratedTitle,
					body: hydratedBody,
					authorLogin: hydratedAuthor,
				}
				return yield* start({
					orgId,
					reviewId,
					repo,
					job: hydratedJob,
					headSha,
					superseded: 0,
					nowMs,
					config,
					hasSlot,
				})
			}
			if (job.authorLogin !== null && BOT_AUTHOR.test(job.authorLogin) && !requested) {
				yield* annotate("skipped", { "maple.pr_review.skip_reason": "bot_author" })
				return skip("bot_author")
			}
			// The automatic review spends the org's quota, so on a public repository it runs only for a
			// trusted author. Webhooks report org members as CONTRIBUTOR, so their push access is asked;
			// only people with access can open a pull request on a private one.
			const outsideAuthor =
				mode === "automatic" &&
				!repo.isPrivate &&
				!isTrustedAuthorAssociation(job.authorAssociation) &&
				!(yield* canPush(orgId, repo, job.authorLogin))
			if (outsideAuthor) {
				const association = job.authorAssociation ?? "absent"
				if (config.reviewExternalContributors !== true) {
					yield* annotate("skipped", {
						"maple.pr_review.skip_reason": "external_author",
						"vcs.pull_request.author_association": association,
					})
					return skip("external_author")
				}
				yield* Effect.annotateCurrentSpan({
					"maple.pr_review.external_author": true,
					"vcs.pull_request.author_association": association,
				})
			}
			if (outsideAuthor) {
				// Bounds an outsider opening pull request after pull request; this head of this PR is skipped, so a redelivery stays a duplicate.
				const authorToday = yield* dbExecute((db) =>
					db.run(
						PG.from(PrReviews)
							.select(() => ({ total: PG.count() }))
							.where(($) => [
								$.orgId.eq(orgId),
								$.authorLogin.eq(job.authorLogin ?? ""),
								PG.or(
									$.repositoryId.neq(repo.id),
									$.number.neq(job.number),
									$.headSha.neq(headSha),
								),
								$.createdAt.gte(utcDayStart(nowMs)),
							]),
					),
				)
				if ((authorToday[0]?.total ?? 0) >= OUTSIDE_AUTHOR_DAILY_REVIEWS) {
					yield* annotate("skipped", {
						"maple.pr_review.skip_reason": "quota",
						"maple.pr_review.outside_author_limit": OUTSIDE_AUTHOR_DAILY_REVIEWS,
					})
					return skip("quota")
				}
			}
			// An outside author gets one review from pushes, so pushing again cannot spend the org's reviews.
			const automaticLimit = outsideAuthor ? 1 : config.automaticReviewLimit
			if (automaticLimit !== undefined && !requested) {
				const limit = automaticLimit
				// A head that already has a row is a redelivery or a retry, handled below; pausing
				// it would overwrite that review's own check. Reopening one that never ran is a new review.
				const [existingHead] = yield* dbExecute((db) =>
					db.run(
						PG.from(PrReviews)
							.select("status", "startedAt")
							.where(($) => [
								$.orgId.eq(orgId),
								$.repositoryId.eq(repo.id),
								$.number.eq(job.number),
								$.headSha.eq(headSha),
							])
							.limit(1),
					),
				)
				const earlier = yield* dbExecute((db) =>
					db.run(
						PG.from(PrReviews)
							.select(() => ({ total: PG.count() }))
							.where(($) => [
								$.orgId.eq(orgId),
								$.repositoryId.eq(repo.id),
								$.number.eq(job.number),
								$.headSha.neq(headSha),
								// An outsider's superseded or running review counts too, or pushing mid-run resets the cap.
								...(outsideAuthor ? [] : [$.status.in_("completed", "failed")]),
							]),
					),
				)
				const firstReview =
					existingHead === undefined || (job.action === "reopened" && neverStarted(existingHead))
				if (firstReview && (earlier[0]?.total ?? 0) >= limit) {
					yield* postPausedCheck(orgId, repo, headSha, limit, outsideAuthor)
					yield* annotate("skipped", {
						"maple.pr_review.skip_reason": "automatic_limit",
						"maple.pr_review.automatic_limit": limit,
					})
					return skip("automatic_limit")
				}
			}
			const admission = yield* admit({
				orgId,
				repo,
				job,
				headSha,
				requested,
				dailyLimit: config.dailyLimit,
				nowMs,
			})
			// Asked for while this head's review is queued (the push debounce) or running: that
			// review is the one asked for, so it is not a failure.
			if (admission._tag === "Active" && requested) {
				yield* annotate("started", { "maple.pr_review.id": admission.reviewId })
				return { reviewId: admission.reviewId, outcome: "started" as const }
			}
			if (admission._tag === "Active" || admission._tag === "Duplicate") {
				yield* annotate("skipped", { "maple.pr_review.skip_reason": "duplicate" })
				return skip("duplicate")
			}
			if (admission._tag === "Quota") {
				yield* annotate("skipped", {
					"maple.pr_review.skip_reason": "quota",
					"maple.pr_review.repository_limit": config.dailyLimit ?? 0,
				})
				return skip("quota")
			}
			const { reviewId } = admission
			yield* Effect.forEach(
				admission.replaced,
				(row) => settleSuperseded(orgId, repo, job.number, row),
				{ discard: true },
			)
			const superseded = admission.replaced.length
			if (admission._tag === "Reclaimed") {
				yield* annotate("retrying", { "maple.pr_review.id": reviewId })
			} else {
				if (job.action === "synchronize" && !requested) {
					const apiCluster = yield* Effect.serviceOption(ApiClusterWake)
					if (Option.isSome(apiCluster)) {
						const dueAt = Num.sum(nowMs, Num.multiply(PR_REVIEW_PUSH_DEBOUNCE_SECONDS, 1000))
						const deferred = yield* apiCluster.value.trigger({
							_tag: "PrReviewPushDebounce",
							orgId,
							repositoryId: repo.id,
							prNumber: job.number,
							headSha,
							dueAt,
							// Redact private PR content so durable cluster mailboxes never retain it past org erasure.
							jobJson: encodePullRequestEventJobJson({
								...job,
								title: null,
								body: null,
								authorLogin: null,
								deferredReview: true,
							}),
						})
						if (deferred) {
							yield* annotate("deferred", { "maple.pr_review.id": reviewId })
							return { reviewId, outcome: "deferred" as const }
						}
					}
					if (syncQueue !== undefined) {
						const deferred = yield* syncQueue
							.send(
								{ ...job, deferredReview: true },
								{ delaySeconds: PR_REVIEW_PUSH_DEBOUNCE_SECONDS },
							)
							.pipe(
								Effect.as(true),
								Effect.orElseSucceed(() => false),
							)
						if (deferred) {
							yield* annotate("deferred", { "maple.pr_review.id": reviewId })
							return { reviewId, outcome: "deferred" as const }
						}
					}
				}
			}
			return yield* start({
				orgId,
				reviewId,
				repo,
				job,
				headSha,
				superseded,
				nowMs,
				config,
				hasSlot: true,
				ranBefore: admission._tag === "Reclaimed" && admission.ranBefore,
			})
		})

		const onPullRequestEvent: PrReviewServiceApi["onPullRequestEvent"] = (orgId, job) =>
			trigger(orgId, job).pipe(
				Effect.catchCauseFilter(nonInterruptCause, (cause) =>
					Effect.logError("[PrReview] pull request event could not be applied").pipe(
						Effect.annotateLogs({
							orgId,
							repoFullName: job.repoFullName,
							number: job.number,
							cause: summarizeCause(cause),
						}),
						Effect.as<PrReviewTriggerOutcome>({ reviewId: null, outcome: "failed" }),
					),
				),
			)

		const onCiApproved: PrReviewServiceApi["onCiApproved"] = (orgId, job) =>
			trigger(orgId, job, "approved").pipe(
				Effect.catchCauseFilter(nonInterruptCause, (cause) =>
					Effect.logError("[PrReview] approved pull request could not be reviewed").pipe(
						Effect.annotateLogs({
							orgId,
							number: job.number,
							cause: summarizeCause(cause),
						}),
						Effect.as<PrReviewTriggerOutcome>({ reviewId: null, outcome: "failed" }),
					),
				),
			)

		const reviewNow: PrReviewServiceApi["reviewNow"] = (orgId, job) =>
			trigger(orgId, job, "requested").pipe(
				Effect.catchCauseFilter(nonInterruptCause, (cause) =>
					Effect.logError("[PrReview] requested review could not be started").pipe(
						Effect.annotateLogs({
							orgId,
							number: job.number,
							cause: summarizeCause(cause),
						}),
						Effect.as<PrReviewTriggerOutcome>({ reviewId: null, outcome: "failed" }),
					),
				),
			)

		const settleExhaustedDeferredReview: PrReviewServiceApi["settleExhaustedDeferredReview"] = (
			orgId,
			repositoryId,
			prNumber,
			headSha,
		) =>
			Effect.gen(function* () {
				const nowMs = yield* Clock.currentTimeMillis
				yield* dbExecute((db) =>
					db.run(
						PG.update(PrReviews)
							.set({
								status: "failed",
								error: START_FAILED_ERROR,
								finishedAt: nowMs,
								updatedAt: nowMs,
							})
							.where(($) => [
								$.orgId.eq(orgId),
								$.repositoryId.eq(repositoryId),
								$.number.eq(prNumber),
								$.headSha.eq(headSha),
								$.status.eq("queued"),
							]),
					),
				)
			})

		return { onPullRequestEvent, onCiApproved, reviewNow, settleExhaustedDeferredReview }
	})
