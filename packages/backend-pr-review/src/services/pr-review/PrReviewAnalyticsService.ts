import {
	CodeReviewAnalytics,
	type CodeReviewAnalyticsQuery,
	CodeReviewAuthorCount,
	CodeReviewBucket,
	CodeReviewCategoryCount,
	CodeReviewDetail,
	CodeReviewFinding,
	type CodeReviewFindingsQuery,
	CodeReviewFindingsResponse,
	CodeReviewListItem,
	type CodeReviewListQuery,
	CodeReviewListResponse,
	type CodeReviewSortKey,
	CodeReviewRepositoryCount,
	CodeReviewSpend,
	CodeReviewTotals,
	CodeReviewVerdicts,
	PrReviewNotFoundError,
	PrReviewPersistenceError,
	PrReviewPostMerge,
	PrReviewReport,
	type PrReviewId,
	type VcsRepositoryId,
} from "@maple/domain/http"
import type { OrgId } from "@maple/primitives"
import { aiCreditsUsd } from "@maple/domain/billing"
import * as PG from "@maple-dev/effect-orm/postgres"
import { PrReviewFindings, PrReviews, VcsRepositories } from "@maple/db/tables"
import {
	Number as Num,
	Context,
	Effect,
	Layer,
	Option,
	Order,
	Schema,
	String as Str,
	Array as Arr,
} from "effect"
import { Database } from "@maple/backend-platform/DatabaseLive"
import { makeDbExecute } from "@maple/backend-platform/db-execute"

export interface PrReviewAnalyticsServiceApi {
	readonly analytics: (
		orgId: OrgId,
		query: CodeReviewAnalyticsQuery,
	) => Effect.Effect<CodeReviewAnalytics, PrReviewPersistenceError>
	readonly listReviews: (
		orgId: OrgId,
		query: CodeReviewListQuery,
	) => Effect.Effect<CodeReviewListResponse, PrReviewPersistenceError>
	readonly getReview: (
		orgId: OrgId,
		reviewId: PrReviewId,
	) => Effect.Effect<CodeReviewDetail, PrReviewPersistenceError | PrReviewNotFoundError>
	readonly listFindings: (
		orgId: OrgId,
		query: CodeReviewFindingsQuery,
	) => Effect.Effect<CodeReviewFindingsResponse, PrReviewPersistenceError>
	/**
	 * Where code review credits went between two epoch-ms bounds (a billing cycle), over every org
	 * the bill covers: a billing org and the orgs it pays for.
	 */
	readonly spend: (
		orgIds: ReadonlyArray<OrgId>,
		window: { readonly start: number; readonly end: number },
	) => Effect.Effect<CodeReviewSpend, PrReviewPersistenceError>
}

const HOUR = 3_600
const DAY = 86_400
const DEFAULT_PAGE = 50
/** The repository list is a leaderboard, not an index. */
const TOP = 8
/** The tabs filter by any author, so their list holds far more than the card shows. */
const MAX_AUTHORS = 500

/** Most pull requests first, then most findings, then author name. */
const authorRank = Order.combineAll<CodeReviewAuthorCount>([
	Order.flip(Order.mapInput(Order.Number, (author: CodeReviewAuthorCount) => author.pullRequests)),
	Order.flip(Order.mapInput(Order.Number, (author: CodeReviewAuthorCount) => author.findings)),
	Order.make((a, b) => Str.localeCompare(b.author)(a.author)),
])
/** The longest window analytics reads; an older start is moved up, which caps the bucket series. */
const MAX_SPAN_MS = Num.multiply(Num.multiply(366, DAY), 1000)

/** Hourly up to two days, daily up to four months, weekly beyond. */
export const codeReviewBucketSeconds = (spanMs: number) =>
	spanMs <= Num.multiply(Num.multiply(2, DAY), 1000)
		? HOUR
		: spanMs <= Num.multiply(Num.multiply(120, DAY), 1000)
			? DAY
			: Num.multiply(7, DAY)

const toPersistence = (error: { readonly message: string }) =>
	new PrReviewPersistenceError({ message: error.message })

const decodeListItem = Schema.decodeUnknownEffect(CodeReviewListItem)
const decodeFinding = Schema.decodeUnknownEffect(CodeReviewFinding)
const decodeReport = Schema.decodeUnknownOption(PrReviewReport)
const decodePostMerge = Schema.decodeUnknownOption(PrReviewPostMerge)
const decodeTotals = Schema.decodeUnknownEffect(CodeReviewTotals)
const decodeSpend = Schema.decodeUnknownEffect(CodeReviewSpend)

/** A provider cost in microdollars as the AI credits the org pays for it. */
const creditsOf = (costMicrousd: number) => aiCreditsUsd(Num.divideUnsafe(costMicrousd, 1_000_000))

const decodeRows = <I, A>(rows: ReadonlyArray<I>, decode: (row: I) => Effect.Effect<A, Schema.SchemaError>) =>
	Effect.forEach(rows, decode).pipe(
		Effect.mapError((error) => new PrReviewPersistenceError({ message: error.message })),
	)

const encodeCursor = (createdAtMs: number, id: string) => `${createdAtMs}_${id}`
const decodeCursor = (cursor: string) => {
	const at = Option.getOrElse(Str.indexOf("_")(cursor), () => -1)
	return { createdAt: Number(Str.slice(0, at)(cursor)), id: Str.slice(Num.increment(at))(cursor) }
}
/** A sorted list's cursor: `<value>:` (`n` for none) ahead of the row's `encodeCursor`. */
const encodeSortedCursor = (value: number | null, createdAtMs: number, id: string) =>
	`${value === null ? "n" : String(value)}:${encodeCursor(createdAtMs, id)}`
const decodeSortedCursor = (cursor: string) => {
	const colon = Option.getOrElse(Str.indexOf(":")(cursor), () => -1)
	const head = colon === -1 ? undefined : Str.slice(0, colon)(cursor)
	return {
		value: head === undefined || head === "n" ? null : Number(head),
		...decodeCursor(Str.slice(Num.increment(colon))(cursor)),
	}
}

/** A list's `q`: a substring pattern (LIKE wildcards escaped), and the number when it reads as one. */
const searchOf = (q: string | undefined) => {
	const term = q === undefined ? "" : Str.trim(q)
	if (term === "") return undefined
	const number = /^#?(\d{1,9})$/u.exec(term)?.[1]
	return {
		pattern: `%${Str.replace(/[\\%_]/g, "\\$&")(term)}%`,
		number: Option.getOrUndefined(Option.map(Option.fromUndefinedOr(number), Number)),
	}
}

type Reviews = PG.ColumnAccessor<typeof PrReviews.columns>
type Findings = PG.ColumnAccessor<typeof PrReviewFindings.columns>

// Read from the stored report in SQL so a list never loads the reports themselves.
const verdictOf = ($: Reviews) => PG.jsonText($.reportJson, "verdict")
const confidenceOf = ($: Reviews) => PG.sql(PG.nullable(PG.float8))`(${$.reportJson}->>'confidence')::float8`
const findingsCountOf = ($: Reviews) =>
	PG.sql(PG.int4)`coalesce(jsonb_array_length(${$.reportJson}->'findings'), 0)::int`
/** Pull requests with a review that ran. */
const ranPullRequestCountOf = ($: Reviews) =>
	PG.sql(
		PG.int4,
	)`(count(distinct ${$.repositoryId} || ':' || ${$.number}) filter (where ${ranCondition($)}))::int`
/**
 * Reviews that ran a model: a superseded one started and was billed; a queued one, or one skipped
 * or failed before it began, did not.
 */
const ranCondition = ($: Reviews) =>
	PG.or($.costMicrousd.isNotNull(), $.startedAt.isNotNull(), $.status.in_("running", "completed"))
/** How far back a pull request's first review is looked for, as the team page does. */
const FIRST_REVIEW_LOOKBACK_MS = Num.multiply(180, 86_400_000)
const criticalCountOf = ($: Reviews) =>
	PG.sql(
		PG.int4,
	)`coalesce((select count(*) from jsonb_array_elements(${$.reportJson}->'findings') as f where f->>'severity' = 'critical'), 0)::int`

/** The value a non-default sort orders by, null for a review that has none (sorted last). */
const sortValueOf = ($: Reviews, sortBy: Exclude<CodeReviewSortKey, "reviewed">) => {
	switch (sortBy) {
		case "issues":
			return PG.sql(
				PG.nullable(PG.int4),
			)`(case when ${$.status} = 'completed' then ${findingsCountOf($)} end)`
		case "quality":
			return $.score
		case "confidence":
			return confidenceOf($)
	}
}
/** `sortValueOf` for a row already read. */
const rowSortValue = (row: CodeReviewListItem, sortBy: Exclude<CodeReviewSortKey, "reviewed">) => {
	switch (sortBy) {
		case "issues":
			return row.status === "completed" ? row.findings : null
		case "quality":
			return row.score
		case "confidence":
			return row.confidence
	}
}

const listColumns = ($: Reviews, repositoryFullName: PG.Expr<string>) => ({
	id: $.id,
	repositoryId: $.repositoryId,
	repositoryFullName,
	number: $.number,
	title: $.title,
	url: $.url,
	authorLogin: $.authorLogin,
	headSha: $.headSha,
	status: $.status,
	skipReason: $.skipReason,
	verdict: verdictOf($),
	score: $.score,
	confidence: confidenceOf($),
	findings: findingsCountOf($),
	criticalFindings: criticalCountOf($),
	commentUrl: $.commentUrl,
	publishError: $.publishError,
	error: $.error,
	model: $.model,
	createdAt: $.createdAt,
	finishedAt: $.finishedAt,
	mergedAt: $.mergedAt,
})

const findingColumns = (
	$: Findings,
	review: { readonly title: PG.Expr<string | null>; readonly url: PG.Expr<string | null> },
	repositoryFullName: PG.Expr<string>,
) => ({
	id: $.id,
	reviewId: $.reviewId,
	repositoryId: $.repositoryId,
	repositoryFullName,
	number: $.number,
	pullRequestTitle: review.title,
	pullRequestUrl: review.url,
	handle: $.handle,
	path: $.path,
	line: $.line,
	category: $.category,
	severity: $.severity,
	title: $.title,
	status: $.status,
	reactionsUp: $.reactionsUp,
	reactionsDown: $.reactionsDown,
	createdAt: $.createdAt,
})

/** Epoch milliseconds. */
interface Window {
	readonly start: number
	readonly end: number
}

export class PrReviewAnalyticsService extends Context.Service<
	PrReviewAnalyticsService,
	PrReviewAnalyticsServiceApi
>()("@maple/backend/services/pr-review/PrReviewAnalyticsService", {
	make: Effect.gen(function* () {
		const database = yield* Database
		const dbExecute = makeDbExecute(database, "PrReviewAnalyticsService", toPersistence)

		// The filters shared by every read; the author lives on the review, so findings join it.
		const reviewFilter =
			(
				orgId: OrgId,
				window: Window,
				query: {
					readonly repositoryId?: VcsRepositoryId | undefined
					readonly author?: string | undefined
				},
			) =>
			($: Reviews) => [
				$.orgId.eq(orgId),
				$.createdAt.gte(window.start),
				$.createdAt.lt(window.end),
				Option.getOrUndefined(
					Option.map(Option.fromUndefinedOr(query.repositoryId), (repositoryId) =>
						$.repositoryId.eq(repositoryId),
					),
				),
				Option.getOrUndefined(
					Option.map(Option.fromUndefinedOr(query.author), (author) => $.authorLogin.eq(author)),
				),
			]
		const findingFilter =
			(
				orgId: OrgId,
				window: Window,
				query: {
					readonly repositoryId?: VcsRepositoryId | undefined
					readonly author?: string | undefined
				},
			) =>
			($: Findings, reviewAuthor: PG.Expr<string | null>) => [
				$.orgId.eq(orgId),
				$.createdAt.gte(window.start),
				$.createdAt.lt(window.end),
				Option.getOrUndefined(
					Option.map(Option.fromUndefinedOr(query.repositoryId), (repositoryId) =>
						$.repositoryId.eq(repositoryId),
					),
				),
				Option.getOrUndefined(
					Option.map(Option.fromUndefinedOr(query.author), (author) => reviewAuthor.eq(author)),
				),
			]

		const reviewsWithRepositories = () =>
			PG.from(PrReviews).innerJoin(VcsRepositories, "repo", (review, repo) =>
				repo.id.eq(review.repositoryId),
			)
		const findingsWithRepositories = () =>
			PG.from(PrReviewFindings)
				.leftJoin(PrReviews, "r", (finding, review) => review.id.eq(finding.reviewId))
				.innerJoin(VcsRepositories, "repo", (finding, repo) => repo.id.eq(finding.repositoryId))

		const totals = Effect.fn("PrReviewAnalyticsService.totals")(function* (
			orgId: OrgId,
			window: Window,
			query: CodeReviewAnalyticsQuery,
		) {
			const where = reviewFilter(orgId, window, query)
			const [reviewRows, findingRows, mergeRows] = yield* Effect.all(
				[
					dbExecute((db) =>
						db.run(
							PG.from(PrReviews)
								.select(($) => {
									const completed = $.status.eq("completed")
									return {
										reviews: PG.countIf(ranCondition($)),
										pullRequests: ranPullRequestCountOf($),
										completedReviews: PG.countIf(completed),
										failedReviews: PG.countIf($.status.eq("failed")),
										skippedReviews: PG.countIf($.status.eq("skipped")),
										avgReviewSeconds: PG.sql(
											PG.nullable(PG.float8),
										)`(avg(extract(epoch from (${$.finishedAt} - ${$.createdAt}))) filter (where ${completed} and ${$.finishedAt} is not null))::float8`,
										avgConfidence: PG.sql(
											PG.nullable(PG.float8),
										)`(avg(${confidenceOf($)}) filter (where ${completed}))::float8`,
										avgScore: PG.sql(
											PG.nullable(PG.float8),
										)`(avg(${$.score}) filter (where ${completed}))::float8`,
										inputTokens: PG.sql(
											PG.float8,
										)`coalesce(sum(${$.inputTokens}), 0)::float8`,
										outputTokens: PG.sql(
											PG.float8,
										)`coalesce(sum(${$.outputTokens}), 0)::float8`,
									}
								})
								.where(where),
						),
					),
					dbExecute((db) =>
						db.run(
							PG.from(PrReviewFindings)
								.leftJoin(PrReviews, "r", (finding, review) => review.id.eq(finding.reviewId))
								.select(($) => ({
									findings: PG.count(),
									criticalFindings: PG.countIf($.severity.eq("critical")),
									resolvedFindings: PG.countIf($.status.eq("resolved")),
									dismissedFindings: PG.countIf($.status.eq("dismissed")),
									repositoriesWithFindings: PG.countDistinct($.repositoryId),
								}))
								.where(($) => findingFilter(orgId, window, query)($, $.r.authorLogin)),
						),
					),
					// Per pull request reviewed in the window: its first review to its merge. One open longer
					// than the lookback counts from its first review inside it.
					dbExecute((db) =>
						db.run(
							PG.fromQuery(
								PG.from(PrReviews)
									.select(($) => ({
										repositoryId: $.repositoryId,
										number: $.number,
										firstAt: PG.min($.createdAt),
										mergedAt: PG.max($.mergedAt),
									}))
									.where(
										reviewFilter(
											orgId,
											{
												start: Num.subtract(window.start, FIRST_REVIEW_LOOKBACK_MS),
												end: window.end,
											},
											query,
										),
									)
									.groupBy("repositoryId", "number")
									// In epoch ms: an aggregate loses the column's timestamp codec.
									.having(($) => [
										PG.sql(PG.float8)`extract(epoch from max(${$.createdAt})) * 1000`.gte(
											window.start,
										),
									]),
								"pr",
							)
								.select(($) => ({
									merged: PG.count(),
									avgSeconds: PG.sql(
										PG.nullable(PG.float8),
									)`avg(extract(epoch from (${$.mergedAt} - ${$.firstAt})))::float8`,
								}))
								.where(($) => [$.mergedAt.isNotNull()]),
						),
					),
				],
				{ concurrency: 3 },
			)
			const reviews = reviewRows[0]
			const findings = findingRows[0]
			const merge = mergeRows[0]
			return yield* decodeTotals({
				pullRequests: reviews?.pullRequests ?? 0,
				reviews: reviews?.reviews ?? 0,
				completedReviews: reviews?.completedReviews ?? 0,
				failedReviews: reviews?.failedReviews ?? 0,
				skippedReviews: reviews?.skippedReviews ?? 0,
				findings: findings?.findings ?? 0,
				criticalFindings: findings?.criticalFindings ?? 0,
				resolvedFindings: findings?.resolvedFindings ?? 0,
				dismissedFindings: findings?.dismissedFindings ?? 0,
				repositoriesWithFindings: findings?.repositoriesWithFindings ?? 0,
				mergedPullRequests: merge?.merged ?? 0,
				avgReviewSeconds: reviews?.avgReviewSeconds ?? null,
				avgMergeSeconds: merge?.avgSeconds ?? null,
				avgConfidence: reviews?.avgConfidence ?? null,
				avgScore: reviews?.avgScore ?? null,
				inputTokens: reviews?.inputTokens ?? 0,
				outputTokens: reviews?.outputTokens ?? 0,
			}).pipe(Effect.mapError(toPersistence))
		})

		const analytics = Effect.fn("PrReviewAnalyticsService.analytics")(function* (
			orgId: OrgId,
			query: CodeReviewAnalyticsQuery,
		) {
			const startTime = Num.ReducerMax.combine(
				query.startTime,
				Num.subtract(query.endTime, MAX_SPAN_MS),
			)
			const spanMs = Num.ReducerMax.combine(Num.subtract(query.endTime, startTime), 60_000)
			const bucketSeconds = codeReviewBucketSeconds(spanMs)
			const window: Window = { start: startTime, end: query.endTime }
			const previous: Window = { start: Num.subtract(startTime, spanMs), end: window.start }
			yield* Effect.annotateCurrentSpan({
				orgId,
				"maple.code_review.span_ms": spanMs,
				"maple.code_review.bucket_seconds": bucketSeconds,
				"maple.code_review.filtered": query.repositoryId !== undefined || query.author !== undefined,
			})

			// Inlined, not bound: a number in the template is written as a literal. The value is
			// computed here, never taken from the request.
			const bucketOf = (column: PG.Expr<number>) =>
				PG.sql(
					PG.float8,
				)`(floor(extract(epoch from ${column}) / ${bucketSeconds}) * ${bucketSeconds} * 1000)::float8`
			const reviewWhere = reviewFilter(orgId, window, query)
			const findingWhere = findingFilter(orgId, window, query)
			const findingsWithReviews = () =>
				PG.from(PrReviewFindings).leftJoin(PrReviews, "r", (finding, review) =>
					review.id.eq(finding.reviewId),
				)

			const [
				current,
				before,
				reviewSeries,
				findingSeries,
				categories,
				verdicts,
				repoReviews,
				repoFindings,
				authorReviews,
				authorFindings,
			] = yield* Effect.all(
				[
					totals(orgId, window, query),
					totals(orgId, previous, query),
					dbExecute((db) =>
						db.run(
							PG.from(PrReviews)
								.select(($) => ({
									bucket: bucketOf($.createdAt),
									reviews: PG.count(),
									pullRequests: ranPullRequestCountOf($),
								}))
								.where(($) => [...reviewWhere($), ranCondition($)])
								.groupBy("bucket"),
						),
					),
					dbExecute((db) =>
						db.run(
							findingsWithReviews()
								.select(($) => ({
									bucket: bucketOf($.createdAt),
									severity: $.severity,
									findings: PG.count(),
								}))
								.where(($) => findingWhere($, $.r.authorLogin))
								.groupBy("bucket", "severity"),
						),
					),
					dbExecute((db) =>
						db.run(
							findingsWithReviews()
								.select(($) => ({ category: $.category, findings: PG.count() }))
								.where(($) => findingWhere($, $.r.authorLogin))
								.groupBy("category")
								.orderBy(["findings", "desc"]),
						),
					),
					dbExecute((db) =>
						db.run(
							PG.from(PrReviews)
								.select(($) => ({ verdict: verdictOf($), reviews: PG.count() }))
								.where(($) => [...reviewWhere($), $.status.eq("completed")])
								.groupBy("verdict"),
						),
					),
					dbExecute((db) =>
						db.run(
							PG.from(PrReviews)
								.innerJoin(VcsRepositories, "repo", (review, repo) =>
									repo.id.eq(review.repositoryId),
								)
								.select(($) => ({
									repositoryId: $.repositoryId,
									fullName: $.repo.fullName,
									reviews: PG.count(),
								}))
								.where(($) => [...reviewWhere($), ranCondition($)])
								.groupBy("repositoryId", "fullName")
								.orderBy(["reviews", "desc"])
								.limit(TOP),
						),
					),
					dbExecute((db) =>
						db.run(
							findingsWithReviews()
								.innerJoin(VcsRepositories, "repo", (finding, repo) =>
									repo.id.eq(finding.repositoryId),
								)
								.select(($) => ({
									repositoryId: $.repositoryId,
									fullName: $.repo.fullName,
									findings: PG.count(),
								}))
								.where(($) => findingWhere($, $.r.authorLogin))
								.groupBy("repositoryId", "fullName")
								.orderBy(["findings", "desc"])
								.limit(TOP),
						),
					),
					dbExecute((db) =>
						db.run(
							PG.from(PrReviews)
								.select(($) => ({
									author: $.authorLogin,
									pullRequests: ranPullRequestCountOf($),
								}))
								.where(($) => [...reviewWhere($), ranCondition($), $.authorLogin.isNotNull()])
								.groupBy("author"),
						),
					),
					dbExecute((db) =>
						db.run(
							PG.from(PrReviewFindings)
								.innerJoin(PrReviews, "r", (finding, review) =>
									review.id.eq(finding.reviewId),
								)
								.select(($) => ({ author: $.r.authorLogin, findings: PG.count() }))
								.where(($) => [
									...findingWhere($, $.r.authorLogin),
									$.r.authorLogin.isNotNull(),
								])
								.groupBy("author"),
						),
					),
				],
				{ concurrency: 4 },
			)

			// Every bucket of the window, so the chart's x axis is the window and not the data.
			const bucketMs = Num.multiply(bucketSeconds, 1000)
			const first = Num.multiply(Math.floor(Num.divideUnsafe(startTime, bucketMs)), bucketMs)
			const series = new Map<
				number,
				{ reviews: number; pullRequests: number; critical: number; warn: number; info: number }
			>()
			for (let at = first; at < query.endTime; at = Num.sum(at, bucketMs))
				series.set(at, { reviews: 0, pullRequests: 0, critical: 0, warn: 0, info: 0 })
			for (const row of reviewSeries) {
				const slot = series.get(row.bucket)
				if (slot === undefined) continue
				slot.reviews = row.reviews
				slot.pullRequests = row.pullRequests
			}
			for (const row of findingSeries) {
				const slot = series.get(row.bucket)
				if (slot === undefined) continue
				slot[row.severity] = Num.sum(slot[row.severity], row.findings)
			}

			const verdictCount = (verdict: string) =>
				Option.getOrUndefined(Arr.findFirst(verdicts, (row) => row.verdict === verdict))?.reviews ?? 0
			const findingsByRepo = new Map(Arr.map(repoFindings, (row) => [row.repositoryId, row]))
			const reviewsByRepo = new Map(Arr.map(repoReviews, (row) => [row.repositoryId, row]))
			const repositoryIds = [...new Set([...reviewsByRepo.keys(), ...findingsByRepo.keys()])]
			const findingsByAuthor = new Map(Arr.map(authorFindings, (row) => [row.author, row.findings]))

			return new CodeReviewAnalytics({
				bucketSeconds,
				current,
				previous: before,
				series: Arr.map([...series], ([bucket, slot]) => new CodeReviewBucket({ bucket, ...slot })),
				categories: Arr.map(
					categories,
					(row) => new CodeReviewCategoryCount({ category: row.category, findings: row.findings }),
				),
				verdicts: new CodeReviewVerdicts({
					clean: verdictCount("clean"),
					issues: verdictCount("issues"),
					notApplicable: verdictCount("not_applicable"),
				}),
				repositories: Arr.map(repositoryIds, (repositoryId) => {
					const reviewed = reviewsByRepo.get(repositoryId)
					const found = findingsByRepo.get(repositoryId)
					return new CodeReviewRepositoryCount({
						repositoryId,
						fullName: reviewed?.fullName ?? found?.fullName ?? "",
						reviews: reviewed?.reviews ?? 0,
						findings: found?.findings ?? 0,
					})
				}),
				// Ranked here, not in SQL: a tie on pull requests (most authors have one or two) goes
				// to the author with more issues, which lives in the other query.
				authors: Arr.sort(
					Arr.flatMap(authorReviews, (row) =>
						row.author === null
							? []
							: [
									new CodeReviewAuthorCount({
										author: row.author,
										pullRequests: row.pullRequests,
										findings: findingsByAuthor.get(row.author) ?? 0,
									}),
								],
					),
					authorRank,
				).slice(0, MAX_AUTHORS),
			})
		})

		const listReviews = Effect.fn("PrReviewAnalyticsService.listReviews")(function* (
			orgId: OrgId,
			query: CodeReviewListQuery,
		) {
			const limit = query.limit ?? DEFAULT_PAGE
			const sortBy = query.sortBy ?? "reviewed"
			const sortDir = query.sortDir ?? "desc"
			const cursor = Option.getOrUndefined(
				Option.map(Option.fromUndefinedOr(query.cursor), decodeSortedCursor),
			)
			const window: Window = { start: query.startTime, end: query.endTime }
			const search = searchOf(query.q)
			yield* Effect.annotateCurrentSpan({
				orgId,
				"maple.code_review.limit": limit,
				"maple.code_review.searched": search !== undefined,
				"maple.code_review.sort": `${sortBy}:${sortDir}`,
			})
			// Newest first breaks every tie, so paging is stable whatever the sort.
			const after = ($: Reviews) => {
				if (cursor === undefined) return undefined
				const recency = (dir: "asc" | "desc") =>
					PG.or(
						dir === "desc" ? $.createdAt.lt(cursor.createdAt) : $.createdAt.gt(cursor.createdAt),
						PG.and(
							$.createdAt.eq(cursor.createdAt),
							dir === "desc"
								? PG.undecoded($.id).lt(cursor.id)
								: PG.undecoded($.id).gt(cursor.id),
						),
					)
				if (sortBy === "reviewed") return recency(sortDir)
				const value = sortValueOf($, sortBy)
				if (cursor.value === null) return PG.and(value.isNull(), recency("desc"))
				return PG.or(
					sortDir === "desc" ? value.lt(cursor.value) : value.gt(cursor.value),
					value.isNull(),
					PG.and(value.eq(cursor.value), recency("desc")),
				)
			}
			const rows = yield* dbExecute((db) =>
				db.run(
					reviewsWithRepositories()
						.select(($) => listColumns($, $.repo.fullName))
						.where(($) => [
							...reviewFilter(orgId, window, query)($),
							Option.getOrUndefined(
								Option.map(Option.fromUndefinedOr(query.status), (status) =>
									$.status.eq(status),
								),
							),
							Option.getOrUndefined(
								Option.map(Option.fromUndefinedOr(query.verdict), (verdict) =>
									verdictOf($).eq(verdict),
								),
							),
							Option.getOrUndefined(
								Option.map(Option.fromUndefinedOr(search), (search) =>
									PG.or(
										$.title.ilike(search.pattern),
										$.repo.fullName.ilike(search.pattern),
										$.authorLogin.ilike(search.pattern),
										Option.getOrUndefined(
											Option.map(Option.fromUndefinedOr(search.number), (number) =>
												$.number.eq(number),
											),
										),
									),
								),
							),
							after($),
						])
						.orderBy(($) => {
							if (sortBy === "reviewed")
								return [
									[$.createdAt, sortDir],
									[$.id, sortDir],
								]
							const value = sortValueOf($, sortBy)
							return [
								[PG.sql(PG.int4)`(${value} is null)::int`, "asc"],
								[value, sortDir],
								[$.createdAt, "desc"],
								[$.id, "desc"],
							]
						})
						.limit(Num.increment(limit)),
				),
			)
			const page = rows.slice(0, limit)
			const reviews = yield* decodeRows(page, decodeListItem)
			const last = reviews.at(-1)
			return new CodeReviewListResponse({
				reviews,
				nextCursor:
					rows.length > limit && last !== undefined
						? sortBy === "reviewed"
							? encodeCursor(last.createdAt, last.id)
							: encodeSortedCursor(rowSortValue(last, sortBy), last.createdAt, last.id)
						: null,
			})
		})

		const getReview = Effect.fn("PrReviewAnalyticsService.getReview")(function* (
			orgId: OrgId,
			reviewId: PrReviewId,
		) {
			yield* Effect.annotateCurrentSpan({ orgId, "maple.pr_review.id": reviewId })
			const rows = yield* dbExecute((db) =>
				db.run(
					reviewsWithRepositories()
						.select(($) => ({
							...listColumns($, $.repo.fullName),
							// As stored, so a document from an older shape is decoded leniently below.
							report: PG.undecoded($.reportJson),
							checkRunUrl: $.checkRunUrl,
							reviewUrl: $.reviewUrl,
							inputTokens: $.inputTokens,
							outputTokens: $.outputTokens,
							startedAt: $.startedAt,
							postMerge: PG.undecoded($.postMergeJson),
						}))
						.where(($) => [$.orgId.eq(orgId), $.id.eq(reviewId)])
						.limit(1),
				),
			)
			const row = rows[0]
			if (row === undefined)
				return yield* new PrReviewNotFoundError({
					message: "Pull request review not found",
					reviewId,
				})
			const {
				report,
				checkRunUrl,
				reviewUrl,
				inputTokens,
				outputTokens,
				startedAt,
				postMerge,
				...listRow
			} = row

			const [historyRows, findingRows] = yield* Effect.all(
				[
					dbExecute((db) =>
						db.run(
							reviewsWithRepositories()
								.select(($) => listColumns($, $.repo.fullName))
								.where(($) => [
									$.orgId.eq(orgId),
									$.repositoryId.eq(row.repositoryId),
									$.number.eq(row.number),
								])
								.orderBy(["createdAt", "desc"])
								.limit(50),
						),
					),
					dbExecute((db) =>
						db.run(
							findingsWithRepositories()
								.select(($) => findingColumns($, $.r, $.repo.fullName))
								.where(($) => [
									$.orgId.eq(orgId),
									$.repositoryId.eq(row.repositoryId),
									$.number.eq(row.number),
								])
								.orderBy(["createdAt", "asc"]),
						),
					),
				],
				{ concurrency: 2 },
			)
			const [review] = yield* decodeRows([listRow], decodeListItem)
			const history = yield* decodeRows(historyRows, decodeListItem)
			const findings = yield* decodeRows(findingRows, decodeFinding)
			if (review === undefined)
				return yield* new PrReviewNotFoundError({
					message: "Pull request review not found",
					reviewId,
				})
			return new CodeReviewDetail({
				review,
				// A report from an older shape reads as none rather than failing the page.
				report: Option.getOrNull(decodeReport(report)),
				checkRunUrl,
				reviewUrl,
				inputTokens,
				outputTokens,
				startedAt,
				history,
				findings,
				postMerge: Option.getOrNull(decodePostMerge(postMerge)),
			})
		})

		const listFindings = Effect.fn("PrReviewAnalyticsService.listFindings")(function* (
			orgId: OrgId,
			query: CodeReviewFindingsQuery,
		) {
			const limit = query.limit ?? DEFAULT_PAGE
			const cursor = Option.getOrUndefined(
				Option.map(Option.fromUndefinedOr(query.cursor), decodeCursor),
			)
			const window: Window = { start: query.startTime, end: query.endTime }
			const search = searchOf(query.q)
			yield* Effect.annotateCurrentSpan({
				orgId,
				"maple.code_review.limit": limit,
				"maple.code_review.searched": search !== undefined,
			})
			const rows = yield* dbExecute((db) =>
				db.run(
					findingsWithRepositories()
						.select(($) => findingColumns($, $.r, $.repo.fullName))
						.where(($) => [
							...findingFilter(orgId, window, query)($, $.r.authorLogin),
							Option.getOrUndefined(
								Option.map(Option.fromUndefinedOr(query.severity), (severity) =>
									$.severity.eq(severity),
								),
							),
							Option.getOrUndefined(
								Option.map(Option.fromUndefinedOr(query.category), (category) =>
									$.category.eq(category),
								),
							),
							Option.getOrUndefined(
								Option.map(Option.fromUndefinedOr(query.status), (status) =>
									$.status.eq(status),
								),
							),
							Option.getOrUndefined(
								Option.map(Option.fromUndefinedOr(search), (search) =>
									PG.or(
										$.title.ilike(search.pattern),
										$.path.ilike(search.pattern),
										$.r.title.ilike(search.pattern),
										$.repo.fullName.ilike(search.pattern),
										Option.getOrUndefined(
											Option.map(Option.fromUndefinedOr(search.number), (number) =>
												$.number.eq(number),
											),
										),
									),
								),
							),
							Option.getOrUndefined(
								Option.map(Option.fromUndefinedOr(cursor), (cursor) =>
									PG.or(
										$.createdAt.lt(cursor.createdAt),
										PG.and($.createdAt.eq(cursor.createdAt), $.id.lt(cursor.id)),
									),
								),
							),
						])
						.orderBy(["createdAt", "desc"], ["id", "desc"])
						.limit(Num.increment(limit)),
				),
			)
			const page = rows.slice(0, limit)
			const findings = yield* decodeRows(page, decodeFinding)
			const last = page.at(-1)
			return new CodeReviewFindingsResponse({
				findings,
				nextCursor:
					rows.length > limit && last !== undefined ? encodeCursor(last.createdAt, last.id) : null,
			})
		})

		const spend = Effect.fn("PrReviewAnalyticsService.spend")(function* (
			orgIds: ReadonlyArray<OrgId>,
			window: Window,
		) {
			yield* Effect.annotateCurrentSpan({
				"maple.code_review.orgs": orgIds.length,
				"maple.code_review.span_ms": Num.subtract(window.end, window.start),
			})
			const ran = ($: Reviews) => [
				$.orgId.in_(...orgIds),
				$.createdAt.gte(window.start),
				$.createdAt.lt(window.end),
				ranCondition($),
			]
			const costSum = ($: Reviews) => PG.sql(PG.float8)`coalesce(sum(${$.costMicrousd}), 0)::float8`
			// One row per pull request: its reviews, their cost, and the first one's cost.
			const perPullRequest = () =>
				PG.from(PrReviews)
					.innerJoin(VcsRepositories, "repo", (review, repo) => repo.id.eq(review.repositoryId))
					.select(($) => ({
						repositoryId: $.repositoryId,
						fullName: $.repo.fullName,
						number: $.number,
						reviews: PG.count(),
						cost: costSum($),
						firstCost: PG.sql(
							PG.float8,
						)`coalesce((array_agg(${$.costMicrousd} order by ${$.createdAt}))[1], 0)::float8`,
						title: PG.sql(
							PG.nullable(PG.text),
						)`(array_agg(${$.title} order by ${$.createdAt} desc))[1]`,
						url: PG.sql(PG.text)`(array_agg(${$.url} order by ${$.createdAt} desc))[1]`,
					}))
					.where(ran)
					.groupBy("repositoryId", "fullName", "number")

			const [totalRows, repeatRows, repositoryRows, pullRequestRows] = yield* Effect.all(
				[
					dbExecute((db) =>
						db.run(
							PG.from(PrReviews)
								.select(($) => ({
									reviews: PG.count(),
									pullRequests: ranPullRequestCountOf($),
									cost: costSum($),
									// Every turn records its cost, so one that ran without it ran before costs were
									// kept (a running review just has not ended its turn yet).
									unpriced: PG.countIf(
										PG.and($.costMicrousd.isNull(), $.status.neq("running")),
									),
								}))
								.where(ran),
						),
					),
					dbExecute((db) =>
						db.run(
							PG.fromQuery(perPullRequest(), "pr").select(($) => ({
								reReviews: PG.sql(PG.float8)`coalesce(sum(${$.reviews} - 1), 0)::float8`,
								reReviewCost: PG.sql(
									PG.float8,
								)`coalesce(sum(${$.cost} - ${$.firstCost}), 0)::float8`,
							})),
						),
					),
					dbExecute((db) =>
						db.run(
							PG.from(PrReviews)
								.innerJoin(VcsRepositories, "repo", (review, repo) =>
									repo.id.eq(review.repositoryId),
								)
								.select(($) => ({
									repositoryId: $.repositoryId,
									fullName: $.repo.fullName,
									pullRequests: ranPullRequestCountOf($),
									reviews: PG.count(),
									cost: costSum($),
								}))
								.where(ran)
								.groupBy("repositoryId", "fullName")
								.orderBy(["cost", "desc"], ["reviews", "desc"])
								.limit(TOP),
						),
					),
					dbExecute((db) =>
						db.run(
							PG.fromQuery(perPullRequest(), "pr")
								.select(($) => ({
									repositoryId: $.repositoryId,
									fullName: $.fullName,
									number: $.number,
									title: $.title,
									url: $.url,
									reviews: $.reviews,
									cost: $.cost,
								}))
								.orderBy(["cost", "desc"], ["reviews", "desc"])
								.limit(TOP),
						),
					),
				],
				{ concurrency: 4 },
			)
			const total = totalRows[0]
			const repeat = repeatRows[0]
			return yield* decodeSpend({
				reviews: total?.reviews ?? 0,
				pullRequests: total?.pullRequests ?? 0,
				credits: creditsOf(total?.cost ?? 0),
				unpricedReviews: total?.unpriced ?? 0,
				reReviews: repeat?.reReviews ?? 0,
				reReviewCredits: creditsOf(repeat?.reReviewCost ?? 0),
				repositories: Arr.map(repositoryRows, ({ cost, ...row }) => ({
					...row,
					credits: creditsOf(cost),
				})),
				topPullRequests: Arr.map(pullRequestRows, ({ cost, ...row }) => ({
					...row,
					credits: creditsOf(cost),
				})),
			}).pipe(Effect.mapError(toPersistence))
		})

		return {
			analytics,
			listReviews,
			getReview,
			listFindings,
			spend,
		} satisfies PrReviewAnalyticsServiceApi
	}),
}) {
	static readonly layer = Layer.effect(this, this.make)
}
