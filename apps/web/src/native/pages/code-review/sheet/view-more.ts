// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The review sheet's production, post-merge, CI runs and history sections, as `review-sheet-more`. */
import type {
	CodeReviewCiRunsResponse,
	CodeReviewDetail,
	PrReviewPostMerge,
	PrReviewTelemetry,
} from "@maple/domain/http"
import { countLabel, formatDuration, formatErrorRate, formatNumber } from "@maple/ui/lib/format"
import { TONE_TEXT } from "@maple/ui/lib/tone"
import { cn } from "@maple/ui/lib/utils"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { EmptyMessage } from "@maple/views/kit/Empty"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { Pressable } from "@maple/views/kit/Pressable"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { TruncatedId } from "@maple/views/kit/TruncatedId"
import { Typography } from "@maple/views/kit/Typography"
import { typographyClass } from "@maple/views/ui/typography.helpers"
import { Array as Arr, DateTime } from "effect"
import { outcomeOf } from "../../../../page/code-review/kit/code-review-format"
import { RelativeTime } from "../../../kit/RelativeTime"
import { BulletList, CiResultBadge, Section, TraceLink } from "../kit/Parts"
import { CiRunsSkeleton } from "../kit/SheetSkeletons"
import { CI_RUNS_SHOWN, type H, ReviewSheetMessage as Msg } from "./def"

/** What production said about the change when it was reviewed. */
export const ProductionSection = (h: H, telemetry: PrReviewTelemetry) => {
	const breaks = telemetry.contractBreaks
	if (breaks.length === 0 && telemetry.linkedIssues.length === 0 && telemetry.hotFiles.length === 0)
		return null
	return Section(h, "Production impact", [
		breaks.length === 0
			? null
			: VStack(h, { gap: "1.5", as: "ul", className: typographyClass({ size: "sm" }) }).children(
					Arr.map(breaks, (item) =>
						h.li.class(item.dismissed ? "text-muted-foreground" : undefined).children(
							h.span
								.class(cn("font-medium", item.dismissed ? undefined : TONE_TEXT.crit))
								.children(item.dismissed ? "Still emitted elsewhere" : "Stops arriving"),
							" ",
							h.code.class(typographyClass({ size: "xs", mono: true })).children(item.name),
							" · ",
							Arr.join(
								Arr.map(item.references, (ref) => `${ref.kind} “${ref.name}”`),
								", ",
							),
						),
					),
				),
		telemetry.linkedIssues.length === 0
			? null
			: BulletList(
					h,
					Arr.map(
						telemetry.linkedIssues,
						(issue) =>
							`Open error in ${issue.path}: ${issue.title} (${formatNumber(issue.occurrences)} occurrences)`,
					),
				),
		telemetry.hotFiles.length === 0
			? null
			: BulletList(
					h,
					Arr.map(
						telemetry.hotFiles.slice(0, 5),
						(file) =>
							`${file.path}: ${formatNumber(file.perDay)} calls/day (${file.operations[0]?.spanName ?? ""})`,
					),
				),
	])
}

/** How the operations the change touched behaved the hour before and after it deployed. */
export const PostMergeSection = (h: H, postMerge: PrReviewPostMerge, nowMs: number, timeZone: string) => {
	const regressed = postMerge.verdict === "regressed"
	return Section(h, "After it shipped", [
		h.p.class(cn("text-sm", regressed ? TONE_TEXT.warn : "text-muted-foreground")).children(
			regressed ? "Something changed after this deployed" : "Shipped clean",
			" · ",
			postMerge.deploy.service,
			" ",
			TruncatedId(h, { value: postMerge.deploy.commitSha, kind: "sha", className: "text-xs" }),
			" ",
			RelativeTime(h, {
				value: DateTime.toEpochMillis(postMerge.deploy.firstSeen),
				nowMs,
				timeZone,
			}),
		),
		BulletList(h, [
			...Arr.map(postMerge.missing, (name) => `${name} stopped arriving`),
			...Arr.map(postMerge.newIssues, (issue) => `New error: ${issue.title} (${issue.afterPerHour}/h)`),
			...Arr.map(
				postMerge.linkedIssues,
				(issue) => `${issue.title}: ${issue.beforePerHour}/h → ${issue.afterPerHour}/h`,
			),
			...Arr.map(
				Arr.filter(postMerge.operations, (operation) => operation.regressed),
				(operation) =>
					`${operation.spanName}: errors ${formatErrorRate(operation.before.errorRate)} → ${formatErrorRate(operation.after.errorRate)}, p95 ${operation.before.p95Ms} → ${operation.after.p95Ms} ms`,
			),
		]),
	])
}

/** The runs' state: loading, failed, or the answer. */
export type RunsState =
	| Readonly<{ _tag: "Loading" }>
	| Readonly<{ _tag: "Failed"; failure: LoadFailure }>
	| Readonly<{ _tag: "Loaded"; response: CodeReviewCiRunsResponse }>

const RunRows = (h: H, response: CodeReviewCiRunsResponse, nowMs: number) => [
	VStack(h, { as: "ul", className: "-mx-2" }).children(
		Arr.map(response.runs, (run) =>
			HStack(h, {
				gap: "3",
				align: "center",
				as: "li",
				className: "rounded-md px-2 py-1 text-sm hover:bg-surface-sunken active:bg-surface-sunken",
			})
				.key(run.traceId)
				.children(
					CiResultBadge(h, run.result, run.attempt, "w-32 shrink-0"),
					Typography(h, { truncate: true, className: "min-w-0 flex-1" })
						.attr("title", run.pipeline)
						.children(run.pipeline),
					TruncatedId(h, {
						value: run.revision,
						kind: "sha",
						className: typographyClass({ size: "xs", tone: "muted" }),
					}),
					h.span
						.class("w-16 text-right text-xs tabular-nums text-muted-foreground")
						.children(formatDuration(run.durationMs)),
					TraceLink(h, run, nowMs, "shrink-0"),
				),
		),
	),
	response.nextCursor === null
		? null
		: Typography(h, { size: "xs", tone: "muted", as: "p" }).children(`Latest ${CI_RUNS_SHOWN} runs`),
]

/** The pull request's runs over the last 90 days. */
export const CiRunsSection = (h: H, runs: RunsState, nowMs: number) =>
	Section(
		h,
		"CI runs",
		runs._tag === "Loading"
			? [CiRunsSkeleton(h)]
			: runs._tag === "Failed"
				? [
						ErrorState(h, {
							failure: runs.failure,
							title: "Couldn't load CI runs",
							variant: "quiet",
							onRetry: Msg.ClickedRetryCiRuns(),
						}),
					]
				: runs.response.runs.length === 0
					? [EmptyMessage(h).children("No CI runs in the last 90 days")]
					: RunRows(h, runs.response, nowMs),
	)

export const HistorySection = (h: H, detail: CodeReviewDetail, nowMs: number, timeZone: string) =>
	Section(h, "Reviews of this pull request", [
		VStack(h, { as: "ul", className: "-mx-2" }).children(
			Arr.map(detail.history, (entry) => {
				const outcome = outcomeOf(entry)
				const isCurrent = entry.id === detail.review.id
				return h.li.key(entry.id).children(
					Pressable(h, {
						// The current review is marked by its tint, not dimmed like a disabled control.
						isDisabled: isCurrent,
						className: cn(
							"flex w-full items-center gap-3 rounded-md px-2 py-1.5 text-left text-sm disabled:cursor-default disabled:opacity-100",
							isCurrent ? "bg-muted" : "hover:bg-surface-sunken active:bg-surface-sunken",
						),
					})
						.on("click", Msg.ClickedHistoryEntry({ reviewId: entry.id }))
						.children(
							TruncatedId(h, {
								value: entry.headSha,
								kind: "sha",
								className: typographyClass({ size: "xs", tone: "muted" }),
							}),
							h.span.class(cn("flex-1", outcome.tone)).children(outcome.label),
							Typography(h, { tone: "muted", numeric: true }).children(
								countLabel(entry.findings, "issue"),
							),
							RelativeTime(h, {
								value: entry.createdAt,
								nowMs,
								timeZone,
								className: "w-20 text-right text-xs text-muted-foreground",
							}),
						),
				)
			}),
		),
	])
