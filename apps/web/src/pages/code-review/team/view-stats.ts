// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The Team tab's headline strip and highlights (Effect UI). */
import type { CodeReviewTeamMember, CodeReviewTeamTotals } from "@maple/domain/http"
import type { Html } from "effect/ui/html"
import { EMPTY_VALUE, formatNumber, formatPercent } from "@maple/ui/lib/format"
import { Number as Num, Array as Arr } from "effect"
import { formatSpan } from "../model/kit/code-review-format"
import { StatRail, StatRailItem } from "../../../kit/StatRail"
import { AuthorLabel, AuthorLink, type LinkScope } from "../kit/links"
import { HEADLINE_LABELS, rateOf, runnerTimeOf, spanOf } from "./columns"
import { highlightsOf } from "./derive"

export const HeadlineStrip = <M>(h: Html.H<M>, totals: CodeReviewTeamTotals) => {
	const failRate =
		totals.defaultBranchRuns === 0
			? null
			: Num.divideUnsafe(totals.defaultBranchFailed, totals.defaultBranchRuns)
	const stats: ReadonlyArray<{ label: string; value: string; subline?: string; hint: string }> = [
		{
			label: HEADLINE_LABELS.merged,
			value: formatNumber(totals.mergedPullRequests),
			subline: `of ${formatNumber(totals.pullRequests)} reviewed`,
			hint: "Pull requests by people, first reviewed in this window, that merged",
		},
		{
			label: HEADLINE_LABELS.mergeTime,
			value: spanOf(totals.medianMergeSeconds),
			subline: "median",
			hint: "Median time from a pull request's first review to its merge",
		},
		{
			label: HEADLINE_LABELS.firstReview,
			value: spanOf(totals.medianFirstReviewSeconds),
			subline: "median",
			hint: "Median time from a pull request's first review being queued to it being posted",
		},
		{
			label: HEADLINE_LABELS.defaultRed,
			value: rateOf(failRate),
			subline: `of ${formatNumber(totals.defaultBranchRuns)} pushes`,
			hint: "CI runs on pushes to a repository's default branch that failed",
		},
		{
			label: HEADLINE_LABELS.ciPerMerge,
			value:
				totals.mergedPullRequests === 0
					? EMPTY_VALUE
					: formatSpan(
							Num.divideUnsafe(
								Num.divideUnsafe(totals.runnerMs, 1000),
								totals.mergedPullRequests,
							),
						),
			subline: `${runnerTimeOf(totals.runnerMs)} in total`,
			hint: "Runner time of every CI run, bots included, per merged pull request",
		},
		{
			label: HEADLINE_LABELS.runnerWait,
			value:
				totals.p95QueueMs === null
					? EMPTY_VALUE
					: formatSpan(Num.divideUnsafe(totals.p95QueueMs, 1000)),
			subline: "p95",
			hint: "How long the slowest 5% of jobs waited for a runner",
		},
	]
	return StatRail(h, { columns: 3, className: "xl:grid-cols-6" }).children(
		Arr.map(stats, (stat) =>
			h.div
				.key(stat.label)
				.attr("title", stat.hint)
				.children(
					StatRailItem(h, {
						compact: true,
						eyebrow: stat.label,
						value: stat.value,
						subline: stat.subline,
					}),
				),
		),
	)
}

const highlightLine = (key: "fixed" | "steady" | "fast", value: number) => {
	switch (key) {
		case "fixed":
			return `${formatNumber(value)} findings fixed before merge`
		case "steady":
			return `${formatPercent(value)} green on the first try`
		case "fast":
			return `${formatSpan(value)} median to merge`
	}
}

/** A member as a link to their pull requests; plain when they have CI runs and no reviewed pull request. */
export const MemberLabel = <M>(
	h: Html.H<M>,
	login: string,
	pullRequests: number,
	scope: LinkScope,
	size?: "base",
) =>
	pullRequests === 0
		? AuthorLabel(h, login, size === "base" ? "max-w-full text-base" : "max-w-full")
		: AuthorLink(h, login, { scope, size, className: "max-w-full" })

export const Highlights = <M>(
	h: Html.H<M>,
	members: ReadonlyArray<CodeReviewTeamMember>,
	scope: LinkScope,
) => {
	const items = highlightsOf(members)
	const pullRequestsOf = new Map(Arr.map(members, (member) => [member.login, member.pullRequests] as const))
	if (items.length === 0) return null
	return h.section.attr("aria-label", "Highlights").children(
		// One per row on a phone: a login and its line need the width.
		StatRail(h, { columns: 3, className: "grid-cols-1" }).children(
			Arr.map(items, (item) =>
				h.div.key(item.key).children(
					StatRailItem(h, {
						compact: true,
						eyebrow: item.title,
						value: MemberLabel(h, item.login, pullRequestsOf.get(item.login) ?? 0, scope, "base"),
						subline: highlightLine(item.key, item.value),
					}),
				),
			),
		),
	)
}
