// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The CI tab's runs list (Effect UI): its pages, each run's meta and failed jobs, and its footer. */
import type { CodeReviewCiRun } from "@maple/domain/http"
import { formatDuration } from "@maple/ui/lib/format"
import { TONE_TEXT } from "@maple/ui/lib/tone"
import { cn } from "@maple/ui/lib/utils"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { LinkButton } from "@maple/views/kit/Button"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { Icon } from "@maple/views/kit/Icon"
import { ListFooter, LoadingMoreRow } from "@maple/views/kit/ListFooter"
import { Panel } from "@maple/views/kit/Panel"
import { FilteredEmpty } from "@maple/views/kit/SignalEmptyState"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@maple/views/kit/Table"
import { TextLink, TextLinkButton } from "@maple/views/kit/TextLink"
import { TruncatedId } from "@maple/views/kit/TruncatedId"
import { Typography } from "@maple/views/kit/Typography"
import { emptyFrameClass } from "@maple/views/kit/empty.helpers"
import { Number as Num, Array as Arr } from "effect"
import { AsyncResult } from "effect/reactivity"
import { externalUrl, pullRequestUrl } from "../model/kit/ci-format"
import { ListRelativeTime } from "../../../kit/RelativeTime"
import { RunsTableSkeleton } from "../kit/CiSkeletons"
import { CiResultBadge, TraceLink } from "../kit/Parts"
import { CiMessage as Msg, type H, type Queries } from "./def"
import type { TimeContext } from "./view-tables"

/** Failed jobs listed under a run before the rest fold into "+N more". */
const FAILED_JOBS_SHOWN = 3

const Dot = (h: H) => h.span.attr("aria-hidden", "true").children("·")

const RunMeta = (h: H, run: CodeReviewCiRun, prUrl: string | null) =>
	HStack(h, {
		align: "center",
		wrap: true,
		shrink: true,
		className: "mt-0.5 gap-x-1.5 text-xs text-muted-foreground",
	}).children(
		h.span.class("max-w-full truncate").attr("title", run.repository).children(run.repository),
		run.branch === ""
			? null
			: [
					Dot(h),
					TextLinkButton(h, { tone: "muted", isMono: true, className: "block max-w-48 truncate" })
						.attr("title", `Show runs on ${run.branch}`)
						.on("click", Msg.ClickedBranch({ branch: run.branch }))
						.children(run.branch),
				],
		run.revision === "" ? null : [Dot(h), TruncatedId(h, { value: run.revision, kind: "sha" })],
		run.pullRequest === null
			? null
			: [
					Dot(h),
					prUrl === null
						? h.span.children("#", String(run.pullRequest))
						: TextLink(h, { tone: "muted", href: prUrl })
								.attrs({ target: "_blank", rel: "noreferrer" })
								.children("#", String(run.pullRequest)),
				],
		run.actor === "" ? null : [Dot(h), Typography(h, { truncate: true }).children(run.actor)],
		h.span.class("sm:hidden").children("· ", formatDuration(run.durationMs)),
	)

const FailedJobs = (h: H, run: CodeReviewCiRun) => {
	const failed = run.failedJobs.slice(0, FAILED_JOBS_SHOWN)
	const hidden = Num.subtract(run.failedJobs.length, failed.length)
	if (failed.length === 0) return null
	return VStack(h, { gap: "0.5", as: "ul", className: "mt-1 text-xs" }).children(
		Arr.map(failed, (job) => {
			const jobUrl = externalUrl(job.url)
			return HStack(h, { gap: "1.5", align: "stretch", shrink: true, as: "li" })
				.key(job.job)
				.children(
					jobUrl === null
						? h.span.class(cn("shrink-0 font-medium", TONE_TEXT.crit)).children(job.job)
						: h.a
								.class(
									cn(
										"shrink-0 font-medium hover:underline active:underline",
										TONE_TEXT.crit,
									),
								)
								.attrs({ href: jobUrl, target: "_blank", rel: "noreferrer" })
								.children(job.job),
					job.reason === ""
						? null
						: Typography(h, { tone: "muted", truncate: true })
								.attr("title", job.reason)
								.children(job.reason),
				)
		}),
		hidden > 0 ? h.li.class("text-muted-foreground").children("+", String(hidden), " more failed") : null,
	)
}

const RunRow = (h: H, run: CodeReviewCiRun, time: TimeContext) => {
	const runUrl = externalUrl(run.url)
	const prUrl = run.pullRequest === null || runUrl === null ? null : pullRequestUrl(runUrl, run.pullRequest)
	return TableRow(h)
		.key(run.traceId)
		.children(
			TableCell(h, "px-3 py-2.5 align-top leading-normal sm:px-4").children(
				CiResultBadge(h, run.result, run.attempt, "flex-col items-start gap-1"),
			),
			TableCell(h, "px-3 py-2.5 leading-normal").children(
				Typography(h, { weight: "medium", truncate: true, as: "div" })
					.attr("title", run.pipeline)
					.children(run.pipeline),
				RunMeta(h, run, prUrl),
				FailedJobs(h, run),
				TraceLink(h, run, time.nowMs, "mt-1 -ml-2 sm:hidden"),
			),
			TableCell(
				h,
				"hidden px-3 py-2.5 text-right align-top leading-normal tabular-nums sm:table-cell",
			).children(h.span.class("leading-normal").children(formatDuration(run.durationMs))),
			TableCell(
				h,
				"hidden px-3 py-2.5 text-right align-top leading-normal text-muted-foreground tabular-nums md:table-cell",
			).children(ListRelativeTime(h, { value: run.startedAt, variant: "short", ...time })),
			TableCell(h, "hidden px-4 py-2.5 text-right align-top leading-normal sm:table-cell").children(
				HStack(h, {
					gap: "1",
					align: "center",
					justify: "end",
					inline: true,
					as: "span",
					className: "-my-0.5",
				}).children(
					TraceLink(h, run, time.nowMs),
					runUrl === null
						? null
						: LinkButton(h, { variant: "ghost", size: "xs", href: runUrl }, [
								"GitHub",
								Icon(h, "ExternalLinkIcon"),
							]).attrs({
								target: "_blank",
								rel: "noreferrer",
								"aria-label": "Open the run on GitHub",
							}),
				),
			),
		)
}

type Pages = Queries["runs"]

/** The newest page's state: loading, failed with a retry, or a way to the next one. */
const Footer = (h: H, pages: Pages, filter: string) => {
	const last = pages[Num.decrement(pages.length)]
	if (last === undefined) return null
	const result = last.result
	if (AsyncResult.isSuccess(result))
		return result.value.nextCursor === null
			? null
			: ListFooter(h, {
					hasMore: true,
					onLoadMore: Msg.ClickedMoreRuns({ cursor: result.value.nextCursor, filter }),
				})
	if (AsyncResult.isFailure(result))
		return ListFooter(h, { isFailed: true, onLoadMore: Msg.ClickedRetryRuns({ query: last.args.query }) })
	return LoadingMoreRow(h)
}

export const RunsList = (
	h: H,
	pages: Pages,
	options: Readonly<{ time: TimeContext; canClear: boolean; filter: string }>,
) => {
	const { time, canClear, filter } = options
	const first = pages[0]
	if (first === undefined) return RunsTableSkeleton(h)
	return AsyncResult.matchWithError(first.result, {
		onInitial: () => RunsTableSkeleton(h),
		onError: (failure) => RunsError(h, failure, first.args.query),
		onDefect: (defect) => RunsError(h, toLoadFailure(defect), first.args.query),
		onSuccess: ({ value: response }) => {
			if (response.runs.length === 0)
				return FilteredEmpty(h, {
					noun: "runs",
					description: "No run in this window has this result or branch.",
					className: emptyFrameClass("dashed"),
					onClear: canClear ? Msg.ClickedClearRunFilters() : undefined,
				})
			const rows = Arr.flatMap(pages, (page) =>
				AsyncResult.isSuccess(page.result) ? page.result.value.runs : [],
			)
			return Panel(h).children(
				Table(h, { size: "sm", className: "table-fixed" }).children(
					TableHeader(h, { className: "bg-surface-sunken" }).children(
						TableRow(h).children(
							TableHead(h, ["Result"], "w-24 px-3 sm:w-36 sm:px-4"),
							TableHead(h, ["Run"], "px-3"),
							TableHead(h, ["Duration"], "hidden px-3 text-right sm:table-cell sm:w-24"),
							TableHead(h, ["Started"], "hidden px-3 text-right md:table-cell md:w-24"),
							TableHead(
								h,
								[h.span.class("sr-only").children("Links")],
								"hidden px-4 text-right sm:table-cell sm:w-48",
							),
						),
					),
					TableBody(h).children(Arr.map(rows, (run) => RunRow(h, run, time))),
				),
				Footer(h, pages, filter),
			)
		},
	})
}

const RunsError = (
	h: H,
	failure: Parameters<typeof ErrorState>[1]["failure"],
	query: Parameters<typeof Msg.ClickedRetryRuns>[0]["query"],
) => ErrorState(h, { failure, title: "Couldn't load CI runs", onRetry: Msg.ClickedRetryRuns({ query }) })
