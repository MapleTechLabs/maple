/** The review sheet's stats and report sections, as `page/code-review/kit/review-sheet-sections`. */
import {
	type CodeReviewDetail,
	type CodeReviewFinding,
	PR_REVIEW_MODELS,
	type PrReviewFinding,
	type PrReviewMergeStep,
	type PrReviewTraceStep,
} from "@maple/domain/http"
import type { View } from "effect/ui"
import { EMPTY_VALUE, formatNumber } from "@maple/ui/lib/format"
import { TONE_TEXT } from "@maple/ui/lib/tone"
import { cn } from "@maple/ui/lib/utils"
import { Alert, AlertDescription } from "@maple/views/kit/Alert"
import { Badge } from "@maple/views/kit/Display"
import { EmptyMessage } from "@maple/views/kit/Empty"
import { Icon } from "@maple/views/kit/Icon"
import { Panel } from "@maple/views/kit/Panel"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import { typographyClass } from "@maple/views/kit/typography.helpers"
import { Number as Num, Array as Arr, Option } from "effect"
import {
	CATEGORY_LABELS,
	FINDING_STATUS_LABELS,
	formatSpan,
	outcomeOf,
	SEVERITY_LABELS,
	SEVERITY_TONE,
	SKIP_LABELS,
} from "../model/kit/code-review-format"
import { paragraphs, ROOT_CLASS } from "../../../kit/message-response-parts"
import { RelativeTime } from "../../../kit/RelativeTime"
import { StatRail, StatRailItem } from "../../../kit/StatRail"
import { BulletList, Section } from "../kit/Parts"
import { type H, type ReviewSheetMessage, SHEET_STAT_LABELS } from "./def"
import { PostMergeSection, ProductionSection } from "./view-more"

/** A message's paragraphs in the Markdown body's layout (the sheet never parses it). */
export const MessageText = (h: H, text: string, className?: string) =>
	h.div
		.class(cn(ROOT_CLASS, className))
		.children(Arr.map(paragraphs(text), (paragraph) => h.p.children(paragraph)))

const modelLabel = (model: string | null) =>
	model === null
		? EMPTY_VALUE
		: Arr.findFirst(PR_REVIEW_MODELS, (entry) => entry.id === model).pipe(
				Option.flatMapNullishOr((found) => found.label),
				Option.getOrElse(() => model),
			)

/** A dense StatRail tile: sheet-sized value that truncates instead of overflowing. */
const Stat = (h: H, label: string, value: View.Content<ReviewSheetMessage> | string, tone?: string) =>
	StatRailItem(h, {
		compact: true,
		eyebrow: label,
		value,
		className: "min-w-0 px-3 py-2.5",
		valueClassName: cn("min-w-0 shrink truncate text-sm font-medium", tone),
	})

const Stats = (h: H, detail: CodeReviewDetail, nowMs: number, timeZone: string) => {
	const { review } = detail
	const outcome = outcomeOf(review)
	const durationSeconds =
		review.finishedAt === null
			? null
			: Num.divideUnsafe(Num.subtract(review.finishedAt, detail.startedAt ?? review.createdAt), 1000)
	return StatRail(h).children(
		Stat(h, SHEET_STAT_LABELS.outcome, outcome.label, outcome.tone),
		Stat(
			h,
			SHEET_STAT_LABELS.confidence,
			review.confidence === null ? EMPTY_VALUE : `${review.confidence}/10`,
		),
		Stat(h, SHEET_STAT_LABELS.quality, review.score === null ? EMPTY_VALUE : `${review.score}/100`),
		Stat(h, SHEET_STAT_LABELS.issues, formatNumber(review.findings)),
		Stat(h, SHEET_STAT_LABELS.duration, formatSpan(durationSeconds)),
		Stat(h, SHEET_STAT_LABELS.model, modelLabel(review.model)),
		Stat(
			h,
			SHEET_STAT_LABELS.tokens,
			detail.inputTokens === null && detail.outputTokens === null
				? EMPTY_VALUE
				: formatNumber(Num.sum(detail.inputTokens ?? 0, detail.outputTokens ?? 0)),
		),
		Stat(h, SHEET_STAT_LABELS.reviewed, RelativeTime(h, { value: review.createdAt, nowMs, timeZone })),
	)
}

const FindingCard = (h: H, finding: PrReviewFinding, tracked: CodeReviewFinding | undefined) =>
	h.li.children(
		Panel(h, { padded: "sm", className: "gap-2" }).children(
			HStack(h, { align: "center", wrap: true, className: "gap-x-2 gap-y-1 text-xs" }).children(
				h.span
					.class(cn("font-medium", TONE_TEXT[SEVERITY_TONE[finding.severity]]))
					.children(SEVERITY_LABELS[finding.severity]),
				Typography(h, { tone: "muted" }).children(CATEGORY_LABELS[finding.category]),
				finding.handle ? Typography(h, { tone: "muted", mono: true }).children(finding.handle) : null,
				tracked === undefined
					? null
					: Badge(h, { variant: "outline", size: "sm", className: "ml-auto" }).children(
							FINDING_STATUS_LABELS[tracked.status],
						),
			),
			Typography(h, { size: "sm", weight: "medium", as: "p" }).children(finding.title),
			Typography(h, {
				size: "xs",
				tone: "muted",
				mono: true,
				as: "p",
				className: "break-all",
			}).children(
				finding.path,
				":",
				String(finding.line),
				(finding.endLine ?? 0) > 0 && finding.endLine !== finding.line ? `-${finding.endLine}` : null,
			),
			MessageText(h, finding.body, typographyClass({ size: "sm", tone: "muted" })),
			finding.failureTrace === undefined || finding.failureTrace.length === 0
				? null
				: FailureTrace(h, finding, finding.failureTrace),
		),
	)

/** The steps to the failure, in order; the last one, where it goes wrong, in the finding's tone. */
const FailureTrace = (h: H, finding: PrReviewFinding, steps: ReadonlyArray<PrReviewTraceStep>) =>
	h.ol
		.class("flex flex-col gap-1 border-l border-border pl-3")
		.attrs({ "aria-label": "Trace of the failure" })
		.children(
			Arr.map(steps, (step, i) =>
				h.li.children(
					Typography(h, { size: "xs", tone: "muted", mono: true, className: "break-all" }).children(
						`${step.path}:${step.line}`,
					),
					h.p
						.class(
							cn(
								typographyClass({ size: "sm" }),
								i === Num.decrement(steps.length) &&
									TONE_TEXT[SEVERITY_TONE[finding.severity]],
							),
						)
						.children(step.what),
				),
			),
		)

/** The "Before merge" steps, ticked ones struck through with who ticked them. */
const MergeSteps = (h: H, steps: ReadonlyArray<PrReviewMergeStep>) =>
	VStack(h, { gap: "1.5", as: "ul", className: typographyClass({ size: "sm" }) }).children(
		Arr.map(steps, (step) => {
			const isDone = step.done === true
			return HStack(h, { gap: "2", align: "start", as: "li" }).children(
				HStack(h, {
					as: "span",
					justify: "center",
					className: cn(
						"mt-0.5 size-4 shrink-0 rounded-sm",
						isDone ? "bg-primary text-primary-foreground" : "border border-border",
					),
				})
					.attrs({ "aria-label": isDone ? "Done" : "Open" })
					.children(isDone ? Icon(h, "CheckIcon", { size: 12 }) : null),
				h.span
					.class(isDone ? "text-muted-foreground line-through" : "text-foreground")
					.children(
						step.path === undefined || step.subject !== step.path
							? step.title
							: `${step.title} (${step.path})`,
						isDone && step.doneBy !== undefined
							? h.span.class("ml-1.5 text-xs no-underline").children(`@${step.doneBy}`)
							: null,
					),
			)
		}),
	)

const nonEmpty = (items: ReadonlyArray<string> | undefined): items is ReadonlyArray<string> =>
	items !== undefined && items.length > 0

const ReportSections = (h: H, detail: CodeReviewDetail, nowMs: number, timeZone: string) => {
	const report = detail.report
	if (report === null) return []
	const lifecycle = new Map(Arr.map(detail.findings, (finding) => [finding.handle, finding]))
	return [
		Section(h, "Summary", [
			MessageText(h, report.summary, "text-sm"),
			report.confidenceReason
				? Typography(h, { size: "xs", tone: "muted", as: "p" }).children(report.confidenceReason)
				: null,
		]),
		nonEmpty(report.keyChanges) ? Section(h, "Key changes", [BulletList(h, report.keyChanges)]) : null,
		report.beforeMerge !== undefined && report.beforeMerge.length > 0
			? Section(h, "Before merge", [MergeSteps(h, report.beforeMerge)])
			: null,
		Section(h, `Issues (${report.findings.length})`, [
			report.findings.length === 0
				? EmptyMessage(h).children("No issues filed on this head")
				: VStack(h, { gap: "3", as: "ul" }).children(
						Arr.map(report.findings, (finding) =>
							FindingCard(
								h,
								finding,
								finding.handle ? lifecycle.get(finding.handle) : undefined,
							),
						),
					),
		]),
		report.telemetry === undefined ? null : ProductionSection(h, report.telemetry),
		detail.postMerge ? PostMergeSection(h, detail.postMerge, nowMs, timeZone) : null,
		nonEmpty(report.checked)
			? Section(h, "Checked and ruled out", [BulletList(h, report.checked)])
			: null,
		nonEmpty(report.unreviewed)
			? Section(h, "Files not reviewed", [
					VStack(h, {
						gap: "1",
						as: "ul",
						className: "font-mono text-xs break-all text-muted-foreground",
					}).children(Arr.map(report.unreviewed, (path) => h.li.children(path))),
				])
			: null,
	]
}

/** The stats, a skipped or failed review's line, then the report. */
export const ReviewReport = (h: H, detail: CodeReviewDetail, nowMs: number, timeZone: string) => {
	const { review } = detail
	const problem =
		review.error ?? (review.publishError === null ? null : `Not posted to GitHub: ${review.publishError}`)
	return [
		Stats(h, detail, nowMs, timeZone),
		review.status === "skipped" && review.skipReason !== null
			? Typography(h, { size: "sm", tone: "muted", as: "p" }).children(
					"Skipped: ",
					SKIP_LABELS[review.skipReason],
					".",
				)
			: null,
		problem === null
			? null
			: Alert(h, { variant: "crit", size: "sm" }).children(
					AlertDescription(h, "text-foreground").children(problem),
				),
		...ReportSections(h, detail, nowMs, timeZone),
	]
}
