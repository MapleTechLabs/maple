/**
 * One review opened from a Code Review list, driven by the route's `review` (Effect UI), as
 * `page/code-review/kit/review-sheet*`. The tab places it after its content and maps its events to
 * URL changes.
 */
import type { CodeReviewDetail } from "@maple/domain/http"
import { type LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { LinkButton } from "@maple/views/kit/Button"
import { Dialog } from "@maple/views/kit/Dialog"
import { DialogPanel, DialogPortal } from "@maple/views/kit/DialogView"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { Icon } from "@maple/views/kit/Icon"
import { HStack } from "@maple/views/kit/Stack"
import { TruncatedId } from "@maple/views/kit/TruncatedId"
import { vstackClass } from "@maple/views/kit/stack.helpers"
import { Duration, Stream } from "effect"
import { AsyncResult } from "effect/reactivity"
import { Subscription } from "effect/ui"
import { pollTicks } from "../../../data/poll"
import { SheetDetailHeader } from "../../../kit/SheetDetailHeader"
import { AuthorLink, RepositoryLink, type WindowSearch } from "../kit/links"
import { ReviewSheetSkeleton } from "../kit/SheetSkeletons"
import {
	detailOf,
	type H,
	type Queries,
	RefreshReviewCiRuns,
	RefreshReviewDetail,
	ReviewSheetDef,
	ReviewSheetEvents,
	ReviewSheetMessage as Msg,
	type ReviewSheetModel,
} from "./def"
import { CiRunsSection, HistorySection, type RunsState } from "./view-more"
import { ReviewReport } from "./view-report"

const LinkOut = (h: H, href: string, label: string) =>
	LinkButton(h, { variant: "outline", size: "xs", href }, [label, Icon(h, "ExternalLinkIcon")]).attrs({
		target: "_blank",
		rel: "noreferrer",
	})

/** The sheet header with the review's kind, title, repository line and links out. */
const Header = (h: H, id: string, detail: CodeReviewDetail, window: WindowSearch) => {
	const { review } = detail
	return SheetDetailHeader(h, {
		dialogId: id,
		kind: ["Review", `#${review.number}`],
		mono: false,
		title: [review.title ?? "Untitled pull request"],
		description: `Review of ${review.repositoryFullName} #${review.number}`,
		meta: [
			h.p.class("w-full text-sm text-muted-foreground").children(
				RepositoryLink(h, review.repositoryId, h.span.children(review.repositoryFullName), {
					scope: window,
				}),
				...(review.authorLogin === null
					? []
					: [
							" · opened by ",
							AuthorLink(h, review.authorLogin, { scope: window, className: "align-middle" }),
						]),
				" ",
				"· head ",
				TruncatedId(h, { value: review.headSha, kind: "sha" }),
			),
			HStack(h, { gap: "2", align: "stretch", wrap: true, className: "pt-1" }).children(
				LinkOut(h, review.url, "Pull request"),
				review.commentUrl === null ? null : LinkOut(h, review.commentUrl, "Summary comment"),
				detail.reviewUrl === null ? null : LinkOut(h, detail.reviewUrl, "Inline review"),
				detail.checkRunUrl === null ? null : LinkOut(h, detail.checkRunUrl, "Check run"),
			),
		],
	})
}

/** The read's failure, kept up while Try again reads it again. */
const failureOf = (result: AsyncResult.AsyncResult<unknown, LoadFailure>): LoadFailure | null =>
	AsyncResult.matchWithError(result, {
		onInitial: () => null,
		onError: (failure): LoadFailure | null => failure,
		onDefect: (defect): LoadFailure | null => toLoadFailure(defect),
		onSuccess: () => null,
	})

const runsOf = (queries: Queries): RunsState => {
	const failure = failureOf(queries.ciRuns)
	if (failure !== null) return { _tag: "Failed", failure }
	return AsyncResult.isSuccess(queries.ciRuns)
		? { _tag: "Loaded", response: queries.ciRuns.value }
		: { _tag: "Loading" }
}

/** Skeleton until the first answer, the error with a retry, or the review (under the error of a failed refresh). */
const Body = (
	h: H,
	id: string,
	queries: Queries,
	timeZone: string,
	window: WindowSearch,
	detail: CodeReviewDetail | null,
) => {
	const failure = failureOf(queries.detail)
	if (failure !== null && detail === null)
		return [
			DialogPanel(h, "sheet", id).children(
				ErrorState(h, { failure, title: "Couldn't load the review", onRetry: Msg.ClickedRetry() }),
			),
		]
	if (detail === null) return ReviewSheetSkeleton(h, id)
	const nowMs = AsyncResult.isSuccess(queries.clock) ? queries.clock.value : 0
	return [
		Header(h, id, detail, window),
		DialogPanel(h, "sheet", id, { className: vstackClass({ gap: "6" }) }).children(
			failure === null
				? null
				: ErrorState(h, {
						variant: "row",
						failure,
						title: "Couldn't refresh the review",
						onRetry: Msg.ClickedRetry(),
					}),
			...ReviewReport(h, detail, nowMs, timeZone),
			CiRunsSection(h, runsOf(queries), nowMs),
			detail.history.length > 1 ? HistorySection(h, detail, nowMs, timeZone) : null,
		),
	]
}

/** As the pull requests list polls the same review. */
const POLL = Duration.seconds(5)

type Impl = Parameters<typeof ReviewSheetDef.make>[0]

export const reviewSheetImpl: Impl = {
	init: ($) => $.set({}),
	update: {
		ClosedDialog: ($) => $.emit(ReviewSheetEvents.Dismissed()),
		ClickedRetry: ($) => $.run(RefreshReviewDetail.make({})),
		TickedPoll: ($) => $.run(RefreshReviewDetail.make({})),
		ClickedRetryCiRuns: ($) => $.run(RefreshReviewCiRuns.make({})),
		ClickedHistoryEntry: ($, { reviewId }) => $.emit(ReviewSheetEvents.SelectedReview({ reviewId })),
	},
	subscriptions: ($) => {
		const status = detailOf($.props.reviewId, $.queries.detail)?.review.status
		return [
			Subscription.make("review-sheet-poll", status === "queued" || status === "running", (isActive) =>
				isActive ? pollTicks(POLL).pipe(Stream.map(() => Msg.TickedPoll())) : Stream.empty,
			),
		]
	},
	view: (h, _model: ReviewSheetModel) => {
		const { id, reviewId, timeZone, window } = h.props
		const detail = detailOf(reviewId, h.queries.detail)
		return Dialog(h, {
			key: id,
			props: { id, kind: "sheet", open: reviewId !== null, hasTrigger: false },
			onEmit: (event) => (event._tag === "RequestedClose" ? Msg.ClosedDialog() : undefined),
			view: (dialog) =>
				DialogPortal(h, dialog, {
					side: "right",
					size: "wide",
					hasDescription: detail !== null,
				})?.children(reviewId === null ? [] : Body(h, id, h.queries, timeZone, window, detail)) ??
				h.text(""),
		})
	},
}

export const ReviewSheet = ReviewSheetDef.make(reviewSheetImpl)

/** The Commands the sheet runs; its reads are provided with the tab's. */
export const reviewSheetLayers = [RefreshReviewDetail.layer, RefreshReviewCiRuns.layer] as const
