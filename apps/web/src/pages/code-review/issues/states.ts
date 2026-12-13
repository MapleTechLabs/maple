/** The Issues tab's states, as answers both page versions are drawn from. */
import { type CodeReviewFindingsResponse, CodeReviewFindingsResponse as Findings } from "@maple/domain/http"
import { Number as Num, Array as Arr, Schema, String as Str } from "effect"
import type { CodeReviewIssuesSearch } from "../../../route/search"
import { type Answer, failure } from "../analytics/states"
import { CHECKOUT, NOW, PAYMENTS } from "../fixture-data"
import type { SheetAnswers } from "../sheet/states"
import { DETAIL, REVIEW, RUNS } from "../sheet/fixture-data"

const HOUR = 3_600_000
const SEVERITIES = ["critical", "warn", "info"] as const
const CATEGORIES = ["correctness", "security", "performance", "tests"] as const
const STATUSES = ["open", "resolved", "dismissed"] as const

const finding = (index: number) => ({
	id: `finding-${index}`,
	reviewId:
		index === 0 ? REVIEW : `00000c02-0000-4000-8000-0000000001${Str.padStart(2, "0")(String(index))}`,
	repositoryId: Num.remainder(index, 2) === 0 ? PAYMENTS : CHECKOUT,
	repositoryFullName: Num.remainder(index, 2) === 0 ? "acme-shop/payments" : "acme-shop/checkout",
	number: Num.sum(7, index),
	pullRequestTitle: `Change ${index}`,
	pullRequestUrl: `https://github.com/acme-shop/payments/pull/${Num.sum(7, index)}`,
	handle: `F${Num.increment(index)}`,
	path:
		index === 1
			? "packages/backend/src/services/payments/capture/retry/a-very-long-directory-name/handler.ts"
			: `src/file-${index}.ts`,
	line: Num.sum(10, index),
	category: CATEGORIES[Num.remainder(index, CATEGORIES.length)],
	severity: SEVERITIES[Num.remainder(index, SEVERITIES.length)],
	title:
		index === 2
			? "A finding whose title runs long enough to need truncating in the row"
			: `Issue ${index}`,
	status: STATUSES[Num.remainder(index, STATUSES.length)],
	reactionsUp: 0,
	reactionsDown: 0,
	createdAt: Num.subtract(NOW, Num.multiply(Num.increment(index), HOUR)),
})

const decode = Schema.decodeUnknownSync(Findings)

export const FINDINGS = decode({ findings: Arr.map(Arr.range(0, 3), finding), nextCursor: null })
export const MORE_FINDINGS = decode({ findings: Arr.map(Arr.range(0, 3), finding), nextCursor: "next" })
export const NO_FINDINGS = decode({ findings: [], nextCursor: null })

export type IssuesAnswers = Readonly<{
	search?: typeof CodeReviewIssuesSearch.Type | undefined
	/** The list's read; absent keeps it loading. */
	findings?: Answer<CodeReviewFindingsResponse> | undefined
	/** Load more clicked this many times, each answered with `findings`. */
	loadMore?: number | undefined
	/** Load more clicked once more, its read still out. */
	isLoadingMore?: boolean | undefined
	/** The open review's reads, when `search.review` is set. */
	sheet?: SheetAnswers | undefined
	/** What the search box holds, typed but not yet in the URL. */
	draft?: string | undefined
}>

const loaded = { findings: { ok: FINDINGS } } as const

export const ISSUES_STATES: ReadonlyArray<readonly [string, IssuesAnswers]> = [
	["loading", {}],
	["error", { findings: { failed: failure } }],
	["empty", { findings: { ok: NO_FINDINGS } }],
	["empty-filtered", { search: { state: "dismissed" }, findings: { ok: NO_FINDINGS } }],
	["loaded", loaded],
	[
		"filtered",
		{
			...loaded,
			search: {
				repo: PAYMENTS,
				author: "ada-l",
				severity: "critical",
				category: "security",
				state: "open",
				q: "retry",
				timePreset: "7d",
			},
		},
	],
	["more", { findings: { ok: MORE_FINDINGS } }],
	["loading-more", { findings: { ok: MORE_FINDINGS }, isLoadingMore: true }],
	["capped", { findings: { ok: MORE_FINDINGS }, loadMore: 3 }],
	["drafted", { ...loaded, draft: "auth" }],
	[
		"review-open",
		{ ...loaded, search: { review: REVIEW }, sheet: { detail: { ok: DETAIL }, runs: { ok: RUNS } } },
	],
	["review-loading", { ...loaded, search: { review: REVIEW }, sheet: {} }],
]
