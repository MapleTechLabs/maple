// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The Pull requests table, as `page/code-review/pull-requests/view-table`. */
import type { CodeReviewListItem, CodeReviewSortDir, CodeReviewSortKey } from "@maple/domain/http"
import type { View } from "@effect/ui"
import { EMPTY_VALUE, formatNumber } from "@maple/ui/lib/format"
import { TONE_SOFT } from "@maple/ui/lib/tone"
import { cn } from "@maple/ui/lib/utils"
import { Badge } from "@maple/views/kit/Display"
import { Icon } from "@maple/views/kit/Icon"
import { Panel } from "@maple/views/kit/Panel"
import { Pressable } from "@maple/views/kit/Pressable"
import { Spinner } from "@maple/views/kit/Spinner"
import { HStack } from "@maple/views/kit/Stack"
import {
	ariaSort,
	LaneTableCell,
	SortButton,
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
} from "@maple/views/kit/Table"
import { TextLinkButton } from "@maple/views/kit/TextLink"
import { Typography } from "@maple/views/kit/Typography"
import { EmptyValue } from "@maple/views/kit/Values"
import type { IconName } from "@maple/views/ui/icon.helpers"
import { hstackClass } from "@maple/views/ui/stack.helpers"
import { clickableRowClass } from "@maple/views/ui/table.helpers"
import { typographyClass } from "@maple/views/ui/typography.helpers"
import { Array as Arr } from "effect"
import { outcomeOf, SKIP_LABELS } from "../../../../page/code-review/kit/code-review-format"
import { ListRelativeTime } from "../../../kit/RelativeTime"
import { AuthorLabel } from "../kit/links"
import { type H, PullRequestsMessage as Msg } from "./def"

const OUTCOME_ICONS = {
	queued: "ClockIcon",
	running: "LoaderIcon",
	failed: "CircleWarningIcon",
	skipped: "ClockIcon",
	issues: "CircleWarningIcon",
	clean: "CircleCheckIcon",
	neutral: "CircleCheckIcon",
} as const satisfies Record<string, IconName>

const ScoreCell = (h: H, value: number | null, out: string) =>
	value === null ? [EmptyValue(h)] : [String(value), Typography(h, { tone: "muted" }).children(out)]

/** A row's author or repository: narrows the list, the row's own click never sees it. */
const InRowFilterLink = (
	h: H,
	onClick: Msg,
	children: ReadonlyArray<View.Content<Msg>>,
	className?: string,
) =>
	TextLinkButton(h, { tone: "inherit", className: cn("min-w-0 text-left", className) })
		.on("click", onClick)
		.children(children)

export type RowContext = Readonly<{ selected: string | undefined; nowMs: number; timeZone: string }>

const ReviewRow = (h: H, review: CodeReviewListItem, context: RowContext) => {
	const outcome = outcomeOf(review)
	const isSelected = context.selected === review.id
	const open = Msg.ClickedReview({ reviewId: review.id })
	const title = review.title ?? "Untitled pull request"
	return TableRow(h, clickableRowClass(isSelected))
		.key(review.id)
		.on("click", open)
		.children(
			LaneTableCell(h, isSelected, "px-4 py-2.5 leading-normal").children(
				Pressable(h, {
					className:
						"flex w-full min-w-0 items-center gap-1.5 text-left focus-visible:ring-0 focus-visible:underline",
				})
					.on("click", open)
					.children(
						Typography(h, { tone: "muted", className: "shrink-0" }).children(
							"#",
							String(review.number),
						),
						Typography(h, { weight: "medium", truncate: true })
							.attr("title", title)
							.children(title),
					),
				HStack(h, {
					gap: "1.5",
					align: "center",
					shrink: true,
					className: "mt-0.5 text-xs text-muted-foreground",
				}).children(
					InRowFilterLink(h, Msg.ClickedRepository({ repo: review.repositoryId }), [
						Typography(h, { truncate: true })
							.attr("title", `Show only ${review.repositoryFullName}`)
							.children(review.repositoryFullName),
					]),
					review.authorLogin ? h.span.class("shrink-0").children("·") : null,
					review.authorLogin
						? InRowFilterLink(
								h,
								Msg.ClickedAuthor({ author: review.authorLogin }),
								[AuthorLabel(h, review.authorLogin, "max-w-full")],
								"max-w-[40%]",
							)
						: null,
					h.span.class(cn("shrink-0 md:hidden", outcome.tone)).children("· ", outcome.label),
				),
			),
			TableCell(h, "hidden px-3 py-2.5 leading-normal md:table-cell").children(
				// A block row, not inline: inline it rides the line box's baseline, above the numbers' middle.
				h.span
					.class(cn(hstackClass({ gap: "1.5" }), outcome.tone))
					.children(
						outcome.kind === "running"
							? Spinner(h, undefined, 14)
							: Icon(h, OUTCOME_ICONS[outcome.kind], { size: 14 }),
						outcome.label,
					),
				review.status === "skipped" && review.skipReason !== null
					? Typography(h, { size: "xs", tone: "muted", as: "div" }).children(
							SKIP_LABELS[review.skipReason],
						)
					: null,
			),
			TableCell(h, "hidden px-3 text-right tabular-nums lg:table-cell").children(
				ScoreCell(h, review.confidence, "/10"),
			),
			TableCell(h, "hidden px-3 text-right tabular-nums lg:table-cell").children(
				ScoreCell(h, review.score, "/100"),
			),
			TableCell(h, typographyClass({ numeric: true, className: "px-3 text-right" })).children(
				review.status !== "completed"
					? Typography(h, { tone: "muted" }).children(EMPTY_VALUE)
					: HStack(h, { gap: "1.5", inline: true, as: "span" }).children(
							review.criticalFindings > 0
								? Badge(h, { size: "xs", mono: true, className: TONE_SOFT.crit })
										.attr("title", "Critical")
										.children(String(review.criticalFindings))
								: null,
							formatNumber(review.findings),
						),
			),
			TableCell(h, "hidden px-4 text-right text-muted-foreground tabular-nums sm:table-cell").children(
				ListRelativeTime(h, {
					value: review.createdAt,
					nowMs: context.nowMs,
					timeZone: context.timeZone,
				}),
			),
		)
}

export type Sort = Readonly<{ sortBy: CodeReviewSortKey; sortDir: CodeReviewSortDir }>

/** A header that sorts the list. */
const SortableHead = (h: H, label: string, key: CodeReviewSortKey, sort: Sort, className: string) => {
	const isActive = sort.sortBy === key
	return TableHead(
		h,
		[
			SortButton(h, { isActive, direction: sort.sortDir, align: "right" }, [label]).on(
				"click",
				Msg.ClickedSort({ key }),
			),
		],
		className,
	).attrs(ariaSort(isActive, sort.sortDir))
}

export const ReviewTable = (
	h: H,
	reviews: ReadonlyArray<CodeReviewListItem>,
	sort: Sort,
	context: RowContext,
) =>
	Panel(h).children(
		Table(h, { size: "sm", className: "table-fixed" }).children(
			TableHeader(h, { className: "bg-surface-sunken" }).children(
				TableRow(h).children(
					TableHead(h, ["Pull request"], "px-4"),
					TableHead(h, ["Outcome"], "hidden w-40 px-3 md:table-cell"),
					SortableHead(
						h,
						"Confidence",
						"confidence",
						sort,
						"hidden w-28 px-3 text-right lg:table-cell",
					),
					SortableHead(h, "Quality", "quality", sort, "hidden w-24 px-3 text-right lg:table-cell"),
					SortableHead(h, "Issues", "issues", sort, "w-24 px-3 text-right"),
					SortableHead(
						h,
						"Reviewed",
						"reviewed",
						sort,
						"hidden w-28 px-4 text-right sm:table-cell",
					),
				),
			),
			TableBody(h).children(Arr.map(reviews, (review) => ReviewRow(h, review, context))),
		),
	)
