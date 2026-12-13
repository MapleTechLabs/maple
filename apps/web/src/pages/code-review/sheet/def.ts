// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The review sheet: props, messages, events, reads, and the Commands that answer. */
import { ceil } from "@maple/math"
import { type CodeReviewCiRunsQuery, type CodeReviewDetail, PrReviewId } from "@maple/domain/http"
import { Command, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { Number as Num, Effect, Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import {
	CodeReviewSheetRunsTag,
	CodeReviewSheetTag,
	GetCodeReviewDetail,
	ListCodeReviewCiRuns,
	ReadCodeReviewSheetClock,
} from "../../../queries/code-review"

export const SheetWindow = Schema.Struct({
	startTime: Schema.optional(Schema.String),
	endTime: Schema.optional(Schema.String),
	timePreset: Schema.optional(Schema.String),
})

export const ReviewSheetProps = Schema.Struct({
	/** The Dialog's id, as the host tab names it. */
	id: Schema.String,
	orgId: Schema.String,
	/** The route's `review`; the sheet is open while it is set. */
	reviewId: Schema.NullOr(PrReviewId),
	timeZone: Schema.String,
	/** The host tab's window, which the sheet's person and repository links keep. */
	window: SheetWindow,
})
export type ReviewSheetProps = typeof ReviewSheetProps.Type

export const ReviewSheetModel = Schema.Struct({})
export type ReviewSheetModel = typeof ReviewSheetModel.Type

export const ReviewSheetMessage = UiSchema.TaggedEnum({
	ClosedDialog: {},
	ClickedRetry: {},
	ClickedRetryCiRuns: {},
	ClickedHistoryEntry: { reviewId: PrReviewId },
})
export type ReviewSheetMessage = typeof ReviewSheetMessage.Type

/** What the sheet asks of its tab: the route's `review` changes. */
export const ReviewSheetEvents = UiSchema.TaggedEnum({
	Dismissed: {},
	SelectedReview: { reviewId: PrReviewId },
})
export type ReviewSheetEvents = typeof ReviewSheetEvents.Type

/** Try again on the review: its read refetches. */
export class RefreshReviewDetail extends Command.Service<RefreshReviewDetail>()(
	"codeReview/RefreshReviewDetail",
	{
		invalidates: () => [CodeReviewSheetTag],
	},
) {
	static readonly layer = this.toLayer(() => Effect.void)
}

/** Try again on the CI runs: their read refetches. */
export class RefreshReviewCiRuns extends Command.Service<RefreshReviewCiRuns>()(
	"codeReview/RefreshReviewCiRuns",
	{ invalidates: () => [CodeReviewSheetRunsTag] },
) {
	static readonly layer = this.toLayer(() => Effect.void)
}

/** The stat tiles' labels, in order; the loading skeleton shows them too. */
export const SHEET_STAT_LABELS = {
	outcome: "Outcome",
	confidence: "Confidence",
	quality: "Quality",
	issues: "Issues",
	duration: "Duration",
	model: "Model",
	tokens: "Tokens",
	reviewed: "Reviewed",
} as const

const LOOKBACK_MS = Num.multiply(Num.multiply(Num.multiply(Num.multiply(90, 24), 60), 60), 1000)
const MINUTE_MS = 60_000
/** The latest runs the sheet lists. */
export const CI_RUNS_SHOWN = 20

/** The open review's answer; another review's (still on screen while the next loads) is none. */
export const detailOf = (
	reviewId: PrReviewId | null,
	detail: AsyncResult.AsyncResult<CodeReviewDetail, unknown>,
): CodeReviewDetail | null =>
	AsyncResult.isSuccess(detail) && detail.value.review.id === reviewId ? detail.value : null

/** The pull request's runs over 90 days up to the minute after the clock read when it opened. */
export const ciRunsQuery = (detail: CodeReviewDetail, nowMs: number): CodeReviewCiRunsQuery => {
	const now = Num.multiply(ceil(Num.divideUnsafe(nowMs, MINUTE_MS)), MINUTE_MS)
	return {
		startTime: Num.subtract(now, LOOKBACK_MS),
		endTime: now,
		repositoryId: detail.review.repositoryId,
		pullRequest: detail.review.number,
		limit: CI_RUNS_SHOWN,
	}
}

export const ReviewSheetDef = Html.component({
	name: "CodeReviewSheet",
	props: ReviewSheetProps,
	model: ReviewSheetModel,
	message: ReviewSheetMessage,
	events: ReviewSheetEvents,
	queries: {
		// Another review's answer never shows while the next one loads.
		detail: {
			query: GetCodeReviewDetail,
			dropPrevious: true,
			args: ({ props }) =>
				props.reviewId === null ? undefined : { orgId: props.orgId, reviewId: props.reviewId },
		},
		// Read once the review is in, as the Foldkit sheet read its clock on the answer.
		clock: {
			query: ReadCodeReviewSheetClock,
			dropPrevious: true,
			args: ({ props, queries }) =>
				detailOf(props.reviewId, queries.detail) === null || props.reviewId === null
					? undefined
					: { reviewId: props.reviewId },
		},
		ciRuns: {
			query: ListCodeReviewCiRuns,
			dropPrevious: true,
			args: ({ props, queries }) => {
				const detail = detailOf(props.reviewId, queries.detail)
				return detail === null || !AsyncResult.isSuccess(queries.clock)
					? undefined
					: { orgId: props.orgId, query: ciRunsQuery(detail, queries.clock.value) }
			},
		},
	},
})

export type Queries = Parameters<Parameters<typeof ReviewSheetDef.view>[0]>[0]["queries"]
export type H = Html.H<ReviewSheetMessage>
