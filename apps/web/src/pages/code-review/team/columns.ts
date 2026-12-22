/** The Team scorecard's columns, the ranked titles and the headline labels, with their formats. */
import * as Num from "effect/Number"
import type { CodeReviewTeamMember } from "@maple/domain/http"
import { countLabel, EMPTY_VALUE, formatNumber, formatPercent } from "@maple/ui/lib/format"
import { formatExactCount } from "@maple/views/lib/locale"
import { formatSpan } from "../model/kit/code-review-format"
import type { Metric, TeamScores } from "./derive"

export const rateOf = (rate: number | null) => (rate === null ? EMPTY_VALUE : formatPercent(rate))
export const spanOf = (seconds: number | null) => (seconds === null ? EMPTY_VALUE : formatSpan(seconds))
/** Runner time in hours past the first: days of CI read as a calendar span, not as work. */
export const runnerTimeOf = (ms: number) =>
	ms < 3_600_000
		? formatSpan(Num.divideUnsafe(ms, 1000))
		: `${formatExactCount(Num.round(Num.divideUnsafe(ms, 3_600_000), 0))}h`

export type Column = Readonly<{
	metric: Metric
	label: string
	hint: string
	/** Width, and the page width it joins from: one that leaves the ranked view's name 160px. */
	className: string
	format: (value: number | null) => string
	/** The counts behind a member's value. */
	detail: (member: CodeReviewTeamMember, scores: TeamScores) => string
}>

export const COLUMNS: ReadonlyArray<Column> = [
	{
		metric: "score",
		label: "Score",
		hint: "Quality and merged volume in one 0-100 score, the team at about 50: 80% quality (findings merged unfixed, critical findings, first-try CI failures, each against the team), 20% merged pull requests against the team median. Few pull requests read close to the team until there is more to judge",
		className: "w-20",
		format: (value) => (value === null ? EMPTY_VALUE : formatNumber(Num.round(value, 0))),
		detail: (member, scores) => {
			const score = scores.get(member.login)
			return score === undefined
				? "No merged pull request to score"
				: `Quality ${Num.round(Num.multiply(score.quality, 100), 0)} of 100, volume ${Num.round(Num.multiply(score.volume, 100), 0)} of 100 over ${member.mergedPullRequests} merged pull requests`
		},
	},
	{
		metric: "merged",
		label: "Merged",
		hint: "Pull requests merged, of the ones first reviewed in this window",
		className: "hidden w-24 @min-[640px]/page:table-cell",
		format: (value) => (value === null ? EMPTY_VALUE : formatNumber(value)),
		detail: (member) =>
			`${member.mergedPullRequests} of ${member.pullRequests} reviewed pull requests merged`,
	},
	{
		metric: "mergeTime",
		label: "To merge",
		hint: "Median time from a pull request's first review to its merge",
		className: "hidden w-24 @min-[730px]/page:table-cell",
		format: spanOf,
		detail: (member) => `Median over ${member.mergedPullRequests} merged pull requests`,
	},
	{
		metric: "fixRate",
		label: "Fixed",
		hint: "Findings fixed in a later push, over those fixed plus those still open when the pull request merged",
		className: "w-24",
		format: rateOf,
		detail: (member) =>
			`${member.resolvedFindings} fixed, ${member.openAtMergeFindings} still open at merge`,
	},
	{
		metric: "criticalPerPr",
		label: "Critical / PR",
		hint: "Critical findings per reviewed pull request",
		className: "hidden w-28 @min-[940px]/page:table-cell",
		format: (value) => (value === null ? EMPTY_VALUE : value.toFixed(2)),
		detail: (member) => `${member.criticalFindings} critical over ${member.pullRequests} pull requests`,
	},
	{
		metric: "firstTryGreen",
		label: "First-try green",
		hint: "CI runs that passed on their first attempt, over first attempts that passed or failed",
		className: "hidden w-32 @min-[540px]/page:table-cell",
		format: rateOf,
		detail: (member) => `${member.firstTryGreen} of ${member.firstTryRuns} first attempts passed`,
	},
	{
		metric: "rerunRate",
		label: "Reruns",
		hint: "Runs that were a rerun of a workflow, over every run the person started",
		className: "hidden w-24 @min-[1150px]/page:table-cell",
		format: rateOf,
		detail: (member) => `${countLabel(member.reruns, "rerun")} over ${countLabel(member.ciRuns, "run")}`,
	},
	{
		metric: "shippedClean",
		label: "Shipped clean",
		hint: "Merged pull requests the post-merge look found clean, over those it judged",
		className: "hidden w-28 @min-[1050px]/page:table-cell",
		format: rateOf,
		detail: (member) =>
			`${member.shippedClean} clean, ${member.shippedRegressed} regressed after the deploy`,
	},
	{
		metric: "ciTime",
		label: "CI time",
		hint: "Time the person's jobs spent on a runner, queue left out",
		className: "hidden w-24 @min-[830px]/page:table-cell",
		format: (value) => (value === null ? EMPTY_VALUE : runnerTimeOf(value)),
		detail: (member) => `${countLabel(member.ciRuns, "run")}, ${member.cancelledRuns} cancelled`,
	},
]

/** How the panel title names the column a ranked view orders by. */
export const RANKED_BY = {
	score: "score",
	merged: "pull requests merged",
	mergeTime: "time to merge",
	fixRate: "fix rate",
	criticalPerPr: "critical findings per pull request",
	firstTryGreen: "first-try green",
	rerunRate: "rerun rate",
	shippedClean: "shipped clean",
	ciTime: "CI time",
} satisfies Readonly<Record<Metric, string>>

/** The headline tiles' labels, in order; the loading skeleton shows them too. */
export const HEADLINE_LABELS = {
	merged: "Merged",
	mergeTime: "Review to merge",
	firstReview: "First review",
	defaultRed: "Default branch red",
	ciPerMerge: "CI time per merge",
	runnerWait: "Runner wait",
} as const
