// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * Where a billing cycle's AI credits went: totals, each surface and model, and code review by
 * repository and pull request, for the AI credits page.
 */
import type {
	AiCreditSourceUsage,
	AiCreditUsageResponse,
	CodeReviewSpend,
	CodeReviewSpendPullRequest,
} from "@maple/domain/http"
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { formatDateInTimezone } from "@maple/ui/lib/timezone-format"
import { Badge } from "@maple/views/kit/Display"
import { Grid } from "@maple/views/kit/Grid"
import { SegmentedBar } from "@maple/views/kit/Meter"
import { Panel } from "@maple/views/kit/Panel"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { Swatch } from "@maple/views/kit/Swatch"
import {
	NumericTableCell,
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
	TruncatedTableCell,
} from "@maple/views/kit/Table"
import { TextLink } from "@maple/views/kit/TextLink"
import { Typography } from "@maple/views/kit/Typography"
import { DateTime, Array as Arr, Number as Num, Option, String as Str } from "effect"
import { formatCredits } from "../../../kit/billing/usage"
import { SectionHeading } from "../../../kit/SectionHeading"
import { StatRail, StatRailItem, StatRailLoading } from "../../../kit/StatRail"

/** Names for the `source` each AI credit charge is tracked with. */
const AI_SOURCE_LABELS = {
	chat: "Chat",
	triage: "Investigations",
	review: "Code review",
	bot: "Slack and Discord",
	security_audit: "Security audits",
	other: "Other",
} satisfies Record<AiCreditSourceUsage["source"], string>

/** A chart colour per surface, the same wherever a surface's credits are drawn. */
const SOURCE_COLORS = {
	review: "var(--chart-1)",
	security_audit: "var(--chart-2)",
	chat: "var(--chart-3)",
	triage: "var(--chart-4)",
	bot: "var(--chart-5)",
	other: "var(--muted-foreground)",
} satisfies Record<AiCreditSourceUsage["source"], string>

/** A pull request reviewed this often in one cycle gets a "Reviewed N×" chip. */
const REPEATED_REVIEWS = 4

/** `openrouter/deepseek/deepseek-v4.1-flash` reads as `deepseek/deepseek-v4.1-flash`. */
export const modelLabel = (model: string): string =>
	Option.match(Str.indexOf("/")(model), {
		onNone: () => model,
		onSome: (slash) => Str.slice(Num.increment(slash))(model),
	})

const shareBar = <M>(h: Html.H<M>, value: number, total: number, color: string) =>
	SegmentedBar(h, {
		className: "h-1 w-full rounded-none bg-muted",
		total,
		segments: [{ key: "share", value, color }],
	})

const figure = <M>(h: Html.H<M>, value: string) => Typography(h, { numeric: true }).children(value)

/** The breakdown's loading state: the totals rail's tiles. */
export const AiCreditsBreakdownLoading = <M>(h: Html.H<M>) => StatRailLoading(h, 4, 4)

/**
 * Where a cycle's AI credits went: totals, each surface and model, and code review by repository and
 * pull request. Nothing spent and no reviews run reads as a quiet empty line.
 */
export const AiCreditsBreakdown = <M>(
	h: Html.H<M>,
	usage: AiCreditUsageResponse,
	timeZone: string,
): ReadonlyArray<View.Content<M>> => {
	const total = Num.sumAll(Arr.map(usage.bySource, (entry) => entry.credits))
	if (total <= 0 && usage.codeReview === null)
		return [
			Typography(h, { size: "sm", tone: "muted", as: "p", className: "font-prose" }).children(
				"No AI credits spent this cycle yet. Code review, chat, investigations and the Slack and Discord bot draw on them.",
			),
		]
	return [
		totalsRail(h, usage, total, timeZone),
		Grid(h, { lg: 2, gap: "4" }).children(sourcesTable(h, usage, total), modelsTable(h, usage, total)),
		...(usage.codeReview === null ? [] : codeReviewDetail(h, usage.codeReview)),
	]
}

const totalsRail = <M>(h: Html.H<M>, usage: AiCreditUsageResponse, total: number, timeZone: string) => {
	const review = usage.codeReview
	const spentTile = StatRailItem(h, {
		eyebrow: "Spent this cycle",
		value: formatCredits(total),
		subline: `Since ${formatDateInTimezone(DateTime.toDateUtc(DateTime.makeUnsafe(usage.cycleStartMs)), { timeZone, withYear: false })}`,
	})
	if (review === null) {
		const top = usage.bySource[0]
		return StatRail(h, { columns: 2 }).children(
			spentTile,
			StatRailItem(h, {
				eyebrow: "Most spent on",
				value: top === undefined ? formatCredits(0) : formatCredits(top.credits),
				subline: top === undefined ? "No AI features ran" : AI_SOURCE_LABELS[top.source],
			}),
		)
	}
	const priced = Num.subtract(review.reviews, review.unpricedReviews)
	return StatRail(h, { columns: 4 }).children(
		spentTile,
		StatRailItem(h, {
			eyebrow: "Code reviews",
			value: review.reviews.toLocaleString("en-US"),
			subline: `${review.pullRequests.toLocaleString("en-US")} pull request${review.pullRequests === 1 ? "" : "s"}`,
		}),
		StatRailItem(h, {
			eyebrow: "Per review",
			value: priced > 0 ? formatCredits(Num.divideUnsafe(review.credits, priced)) : "Not yet known",
			subline: `${formatCredits(review.credits)} in all`,
		}),
		StatRailItem(h, {
			eyebrow: "Re-reviews",
			eyebrowTooltip:
				"Reviews after a pull request's first this cycle: Maple reviews each new push again.",
			value: review.reReviews.toLocaleString("en-US"),
			subline: `${formatCredits(review.reReviewCredits)} in all`,
		}),
	)
}

/** A headed panel around one table. */
const tableSection = <M>(
	h: Html.H<M>,
	heading: Readonly<{ title: string; hint?: string }>,
	ariaLabel: string,
	head: ReadonlyArray<View.Content<M>>,
	rows: ReadonlyArray<View.Content<M>>,
) =>
	VStack(h, { gap: "3" }).children(
		SectionHeading(h, { ...heading, as: "h3" }),
		Panel(h).children(
			Table(h, { size: "sm", ariaLabel }).children(
				TableHeader(h).children(TableRow(h).children(head)),
				TableBody(h).children(rows),
			),
		),
	)

const sourcesTable = <M>(h: Html.H<M>, usage: AiCreditUsageResponse, total: number) =>
	tableSection(
		h,
		{ title: "By feature" },
		"AI credits by feature",
		[
			TableHead(h, ["Feature"]),
			TableHead(h, ["Share"], "hidden w-32 sm:table-cell"),
			TableHead(h, ["Credits"], "w-24 text-right"),
		],
		usage.bySource.length === 0
			? [emptyRow(h, 3, "No AI credits spent this cycle")]
			: Arr.map(usage.bySource, (entry) =>
					TableRow(h)
						.key(entry.source)
						.children(
							TableCell(h).children(
								HStack(h, { gap: "2", shrink: true }).children(
									Swatch(h, {
										color: SOURCE_COLORS[entry.source],
										round: true,
										ariaHidden: true,
									}),
									Typography(h, { truncate: true }).children(
										AI_SOURCE_LABELS[entry.source],
									),
								),
							),
							TableCell(h, "hidden sm:table-cell").children(
								shareBar(h, entry.credits, total, SOURCE_COLORS[entry.source]),
							),
							NumericTableCell(h).children(figure(h, formatCredits(entry.credits))),
						),
				),
	)

/** Spend no model is named on (a security audit's sandbox fee) shows as its own row, so the table adds up. */
const UNATTRIBUTED = "Unattributed"

const modelsTable = <M>(h: Html.H<M>, usage: AiCreditUsageResponse, total: number) => {
	const named = Num.sumAll(Arr.map(usage.byModel, (entry) => entry.credits))
	const rest = Num.subtract(total, named)
	const rows = rest >= 0.005 ? [...usage.byModel, { model: UNATTRIBUTED, credits: rest }] : usage.byModel
	return tableSection(
		h,
		{ title: "By model" },
		"AI credits by model",
		[
			TableHead(h, ["Model"]),
			TableHead(h, ["Share"], "hidden w-32 sm:table-cell"),
			TableHead(h, ["Credits"], "w-24 text-right"),
		],
		rows.length === 0
			? [emptyRow(h, 3, "No model calls this cycle")]
			: Arr.map(rows, (entry) =>
					TableRow(h)
						.key(entry.model)
						.children(
							TruncatedTableCell(h).children(
								Typography(h, { mono: true, truncate: true })
									.attr("title", entry.model)
									.children(modelLabel(entry.model)),
							),
							TableCell(h, "hidden sm:table-cell").children(
								shareBar(h, entry.credits, total, "var(--muted-foreground)"),
							),
							NumericTableCell(h).children(figure(h, formatCredits(entry.credits))),
						),
				),
	)
}

const codeReviewDetail = <M>(h: Html.H<M>, review: CodeReviewSpend): ReadonlyArray<View.Content<M>> => {
	const manyRepositories = review.repositories.length > 1
	return [
		tableSection(
			h,
			{ title: "Code review by repository", hint: "Each review is one run on one push" },
			"Code review credits by repository",
			[
				TableHead(h, ["Repository"]),
				TableHead(h, ["Pull requests"], "hidden w-28 text-right sm:table-cell"),
				TableHead(h, ["Reviews"], "w-20 text-right"),
				TableHead(h, ["Share"], "hidden w-32 md:table-cell"),
				TableHead(h, ["Credits"], "w-24 text-right"),
			],
			Arr.map(review.repositories, (repo) =>
				TableRow(h)
					.key(repo.repositoryId)
					.children(
						TruncatedTableCell(h).children(
							Typography(h, { truncate: true }).children(repo.fullName),
						),
						NumericTableCell(h, "hidden sm:table-cell").children(
							figure(h, String(repo.pullRequests)),
						),
						NumericTableCell(h).children(figure(h, String(repo.reviews))),
						TableCell(h, "hidden md:table-cell").children(
							shareBar(h, repo.credits, review.credits, "var(--chart-1)"),
						),
						NumericTableCell(h).children(figure(h, formatCredits(repo.credits))),
					),
			),
		),
		VStack(h, { gap: "3" }).children(
			SectionHeading(h, {
				title: "Most expensive pull requests",
				hint: "Every review of a pull request this cycle",
				as: "h3",
			}),
			Panel(h).children(
				Table(h, { size: "sm", ariaLabel: "Most expensive pull requests" }).children(
					TableHeader(h).children(
						TableRow(h).children(
							TableHead(h, ["Pull request"]),
							TableHead(h, ["Reviews"], "w-20 text-right"),
							TableHead(h, ["Credits"], "w-24 text-right"),
						),
					),
					TableBody(h).children(
						Arr.map(review.topPullRequests, (pr) => pullRequestRow(h, pr, manyRepositories)),
					),
				),
			),
			review.unpricedReviews > 0 &&
				Typography(h, { size: "xs", tone: "muted", as: "p", className: "font-prose" }).children(
					`${review.unpricedReviews.toLocaleString("en-US")} of this cycle's reviews have no recorded cost: they ran before Maple kept each review's cost, or the model provider reported none. They count above, without credits.`,
				),
		),
	]
}

const pullRequestRow = <M>(h: Html.H<M>, pr: CodeReviewSpendPullRequest, showRepository: boolean) => {
	const isRepeated = pr.reviews >= REPEATED_REVIEWS
	return TableRow(h)
		.key(`${pr.repositoryId}#${pr.number}`)
		.children(
			TruncatedTableCell(h).children(
				VStack(h, { gap: "1", shrink: true }).children(
					HStack(h, { gap: "2", shrink: true }).children(
						TextLink(h, { href: pr.url, tone: "inherit", isMono: true })
							.attrs({
								target: "_blank",
								rel: "noreferrer",
								"aria-label": `Pull request #${pr.number} in ${pr.fullName}, opens in a new tab`,
							})
							.children(`#${pr.number}`),
						Typography(h, { tone: "muted", truncate: true }).children(pr.title ?? ""),
					),
					(showRepository || isRepeated) &&
						HStack(h, { gap: "2", shrink: true }).children(
							showRepository &&
								Typography(h, { size: "2xs", tone: "muted", truncate: true }).children(
									pr.fullName,
								),
							isRepeated &&
								Badge(h, { variant: "warn", pill: true }).children(`Reviewed ${pr.reviews}×`),
						),
				),
			),
			NumericTableCell(h).children(figure(h, String(pr.reviews))),
			NumericTableCell(h).children(figure(h, formatCredits(pr.credits))),
		)
}

const emptyRow = <M>(h: Html.H<M>, columns: number, text: string) =>
	TableRow(h).children(
		TableCell(h)
			.attr("colspan", String(columns))
			.children(Typography(h, { tone: "muted" }).children(text)),
	)
