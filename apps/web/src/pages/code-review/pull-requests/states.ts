/** The Pull requests tab's states, as answers both page versions are drawn from. */
import type { AiCardGate } from "@maple/domain/billing"
import { CodeReviewListResponse } from "@maple/domain/http"
import { Number as Num, Array as Arr, Schema, String as Str } from "effect"
import type { CodeReviewPullRequestsSearch } from "../../../route/search"
import { type Answer, failure } from "../analytics/states"
import { CHECKOUT, NOW, PAYMENTS } from "../fixture-data"
import { DETAIL, REVIEW, reviewItem, RUNS } from "../sheet/fixture-data"
import type { SheetAnswers } from "../sheet/states"

const HOUR = 3_600_000

/** One row per outcome the table draws: queued, running, failed, skipped, issues, clean. */
const ROWS = [
	{ status: "completed", verdict: "issues", findings: 3, criticalFindings: 1, score: 74, confidence: 6 },
	{ status: "queued", verdict: null, findings: 0, criticalFindings: 0, score: null, confidence: null },
	{ status: "running", verdict: null, findings: 0, criticalFindings: 0, score: null, confidence: null },
	{ status: "failed", verdict: null, findings: 0, criticalFindings: 0, score: null, confidence: null },
	{ status: "skipped", verdict: null, findings: 0, criticalFindings: 0, score: null, confidence: null },
	{ status: "completed", verdict: "clean", findings: 0, criticalFindings: 0, score: 96, confidence: 9 },
] as const

const row = (index: number) => {
	const outcome = ROWS[Num.remainder(index, ROWS.length)] ?? ROWS[0]
	return {
		...reviewItem,
		...outcome,
		id: index === 0 ? REVIEW : `00000c02-0000-4000-8000-0000000002${Str.padStart(2, "0")(String(index))}`,
		repositoryId: Num.remainder(index, 2) === 0 ? PAYMENTS : CHECKOUT,
		repositoryFullName: Num.remainder(index, 2) === 0 ? "acme-shop/payments" : "acme-shop/checkout",
		number: Num.sum(7, index),
		title: index === 3 ? null : index === 0 ? reviewItem.title : `Pull request ${index}`,
		authorLogin: index === 4 ? null : Num.remainder(index, 2) === 0 ? "octocat" : "ada-l",
		skipReason: outcome.status === "skipped" ? "draft" : null,
		createdAt: Num.subtract(NOW, Num.multiply(Num.increment(index), HOUR)),
		finishedAt:
			outcome.status === "completed"
				? Num.sum(Num.subtract(NOW, Num.multiply(Num.increment(index), HOUR)), 90_000)
				: null,
	}
}

const decode = Schema.decodeUnknownSync(CodeReviewListResponse)

export const REVIEWS = decode({ reviews: Arr.map(Arr.range(0, 5), row), nextCursor: null })
/** Settled rows only: nothing queued or running, so the list does not poll. */
export const SETTLED = decode({
	reviews: Arr.filter(
		Arr.map(Arr.range(0, 5), row),
		(item) => item.status !== "queued" && item.status !== "running",
	),
	nextCursor: null,
})
export const MORE_REVIEWS = decode({ reviews: Arr.map(Arr.range(0, 5), row), nextCursor: "next" })
export const NO_REVIEWS = decode({ reviews: [], nextCursor: null })

export type PullRequestsAnswers = Readonly<{
	search?: typeof CodeReviewPullRequestsSearch.Type | undefined
	/** The list's read; absent keeps it loading. */
	reviews?: Answer<CodeReviewListResponse> | undefined
	/** Load more clicked this many times, each answered with `reviews`. */
	loadMore?: number | undefined
	/** Load more clicked once more, its read still out. */
	isLoadingMore?: boolean | undefined
	/** The open review's reads, when `search.review` is set. */
	sheet?: SheetAnswers | undefined
	/** What the search box holds, typed but not yet in the URL. */
	draft?: string | undefined
	/** Maple AI waits on a card. */
	aiCardGate?: AiCardGate | undefined
}>

const loaded = { reviews: { ok: REVIEWS } } as const

export const PULL_REQUESTS_STATES: ReadonlyArray<readonly [string, PullRequestsAnswers]> = [
	["loading", {}],
	["error", { reviews: { failed: failure } }],
	["empty", { reviews: { ok: NO_REVIEWS } }],
	["empty-filtered", { search: { status: "failed" }, reviews: { ok: NO_REVIEWS } }],
	["loaded", loaded],
	["settled", { reviews: { ok: SETTLED } }],
	["sorted", { ...loaded, search: { sortBy: "issues", sortDir: "asc" } }],
	[
		"filtered",
		{
			...loaded,
			search: { repo: PAYMENTS, author: "octocat", status: "completed", q: "retry", timePreset: "7d" },
		},
	],
	["more", { reviews: { ok: MORE_REVIEWS } }],
	["loading-more", { reviews: { ok: MORE_REVIEWS }, isLoadingMore: true }],
	["capped", { reviews: { ok: MORE_REVIEWS }, loadMore: 3 }],
	["drafted", { ...loaded, draft: "auth" }],
	["ai-card", { ...loaded, aiCardGate: "trial" }],
	[
		"review-open",
		{ ...loaded, search: { review: REVIEW }, sheet: { detail: { ok: DETAIL }, runs: { ok: RUNS } } },
	],
]
