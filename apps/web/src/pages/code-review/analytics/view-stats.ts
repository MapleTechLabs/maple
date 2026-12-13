// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The Analytics tab's headline and secondary stat rails (Effect UI). */
import type { CodeReviewTotals } from "@maple/domain/http"
import type { Html } from "effect/ui/html"
import { countLabel, EMPTY_VALUE, formatNumber, formatPercent } from "@maple/ui/lib/format"
import { Delta, relativeChange } from "@maple/views/kit/Delta"
import { formatExactCount } from "@maple/views/lib/locale"
import { Number as Num, Array as Arr } from "effect"
import { formatSpan } from "../model/kit/code-review-format"
import { StatRail, StatRailItem } from "../../../kit/StatRail"

/** Change against the previous window; nothing when there is no baseline to compare with. */
export const changeOf = <M>(
	h: Html.H<M>,
	current: number | null,
	previous: number | null,
	invert = false,
) => {
	const ratio = current === null || previous === null ? null : relativeChange(current, previous)
	return ratio === null ? undefined : Delta(h, { ratio, invert })
}

/** The headline tiles' labels, in order; the loading skeleton shows them too. */
export const HEADLINE_LABELS = {
	reviewed: "Pull requests reviewed",
	reviews: "Total reviews",
	mergeTime: "Avg time to merge",
	issues: "Issues caught",
} as const

/** The secondary tiles' labels, in order; the loading skeleton shows them too. */
export const SECONDARY_LABELS = {
	confidence: "Avg confidence",
	quality: "Avg quality",
	reviewTime: "Avg review time",
	fixRate: "Fixed rate",
	dismissed: "Dismissed",
	critical: "Critical issues",
	tokens: "Tokens",
} as const

export const HeadlineStrip = <M>(
	h: Html.H<M>,
	current: CodeReviewTotals,
	previous: CodeReviewTotals,
	windowLabel: string,
) => {
	const versus = `vs previous ${windowLabel}`
	return StatRail(h).children(
		StatRailItem(h, {
			compact: true,
			eyebrow: HEADLINE_LABELS.reviewed,
			value: formatNumber(current.pullRequests),
			delta: changeOf(h, current.pullRequests, previous.pullRequests),
			subline: versus,
		}),
		StatRailItem(h, {
			compact: true,
			eyebrow: HEADLINE_LABELS.reviews,
			value: formatNumber(current.reviews),
			delta: changeOf(h, current.reviews, previous.reviews),
			subline: versus,
		}),
		h.div.attr("title", "From a pull request's first review to its merge").children(
			StatRailItem(h, {
				compact: true,
				eyebrow: HEADLINE_LABELS.mergeTime,
				value: formatSpan(current.avgMergeSeconds),
				delta: changeOf(h, current.avgMergeSeconds, previous.avgMergeSeconds, true),
				subline: versus,
			}),
		),
		StatRailItem(h, {
			compact: true,
			eyebrow: HEADLINE_LABELS.issues,
			value: formatNumber(current.findings),
			subline:
				current.repositoriesWithFindings > 0
					? `in ${countLabel(current.repositoriesWithFindings, "repo")}`
					: undefined,
		}),
	)
}

type Stat = Readonly<{ label: string; value: string; hint?: string }>

const secondaryStatList = (current: CodeReviewTotals): ReadonlyArray<Stat> => {
	const settled = Num.sum(current.resolvedFindings, current.dismissedFindings)
	return [
		{
			label: SECONDARY_LABELS.confidence,
			value: current.avgConfidence === null ? EMPTY_VALUE : `${current.avgConfidence.toFixed(1)}/10`,
			hint: "How safe the reviewer judged each change to merge",
		},
		{
			label: SECONDARY_LABELS.quality,
			value: current.avgScore === null ? EMPTY_VALUE : `${Num.round(current.avgScore, 0)}/100`,
			hint: "100 minus a fixed penalty per open finding",
		},
		{
			label: SECONDARY_LABELS.reviewTime,
			value: formatSpan(current.avgReviewSeconds),
			hint: "From the push to the posted review",
		},
		{
			label: SECONDARY_LABELS.fixRate,
			value:
				current.findings === 0
					? EMPTY_VALUE
					: formatPercent(Num.divideUnsafe(current.resolvedFindings, current.findings)),
			hint: "Issues a later push resolved",
		},
		{
			label: SECONDARY_LABELS.dismissed,
			value: settled === 0 ? EMPTY_VALUE : formatNumber(current.dismissedFindings),
			hint: "Issues a person dismissed as not worth fixing",
		},
		{ label: SECONDARY_LABELS.critical, value: formatNumber(current.criticalFindings) },
		{
			label: SECONDARY_LABELS.tokens,
			value: formatNumber(Num.sum(current.inputTokens, current.outputTokens)),
			hint: `${formatExactCount(current.inputTokens)} in, ${formatExactCount(current.outputTokens)} out`,
		},
	]
}

export const SecondaryStats = <M>(h: Html.H<M>, current: CodeReviewTotals) =>
	StatRail(h, { columns: 4, className: "xl:grid-cols-7" }).children(
		Arr.map(secondaryStatList(current), (stat) =>
			h.div
				.key(stat.label)
				.attr("title", stat.hint)
				.children(
					StatRailItem(h, {
						compact: true,
						eyebrow: stat.label,
						value: stat.value,
						className: "px-4 py-3",
						valueClassName: "text-lg",
					}),
				),
		),
	)
