/** The Analytics tab's list cards (Effect UI): repositories, categories, outcomes and authors. */
import type { CodeReviewAnalytics, CodeReviewTotals, VcsRepositoryId } from "@maple/domain/http"
import type { Html } from "effect/ui/html"
import { formatNumber } from "@maple/ui/lib/format"
import { TONE_FILL } from "@maple/ui/lib/tone"
import { EmptyMessage } from "@maple/views/kit/Empty"
import { Icon } from "@maple/views/kit/Icon"
import { Meter } from "@maple/views/kit/Meter"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@maple/views/kit/Table"
import { Typography } from "@maple/views/kit/Typography"
import { Number as Num, Array as Arr } from "effect"
import { CATEGORY_LABELS } from "../model/kit/code-review-format"
import { AnalyticsPanel } from "../kit/AnalyticsPanel"
import { AuthorLink, type LinkScope, RepositoryLink } from "../kit/links"

type Row = Readonly<{ key: VcsRepositoryId; name: string; value: number }>

/** Each repository links to its pull requests, in the page's window and author. */
export const RepositoryList = <M>(h: Html.H<M>, title: string, rows: ReadonlyArray<Row>, scope: LinkScope) =>
	VStack(h, { gap: "2" }).children(
		Typography(h, { size: "xs", tone: "muted" }).children(title),
		rows.length === 0
			? h.span.class("py-1 text-sm text-foreground-subtle").children("No repositories in this window")
			: VStack(h, { as: "ul" }).children(
					Arr.map(rows, (row) =>
						HStack(h, { gap: "2.5", align: "center", as: "li", className: "py-1.5 text-sm" })
							.key(row.key)
							.children(
								Icon(h, "GithubIcon", {
									size: 16,
									className: "shrink-0 text-muted-foreground",
								}),
								RepositoryLink(
									h,
									row.key,
									Typography(h, { truncate: true })
										.attr("title", row.name)
										.children(row.name),
									{ scope, className: "flex-1" },
								),
								Typography(h, { tone: "muted", numeric: true }).children(
									formatNumber(row.value),
								),
							),
					),
				),
	)

type BarRow = Readonly<{ key: string; label: string; value: number; tone?: string }>

const BarList = <M>(h: Html.H<M>, rows: ReadonlyArray<BarRow>, emptyLabel: string) => {
	const max = Num.ReducerMax.combineAll([...Arr.map(rows, (row) => row.value), 1])
	if (rows.length === 0) return EmptyMessage(h).children(emptyLabel)
	return VStack(h, { gap: "2.5", as: "ul" }).children(
		Arr.map(rows, (row) =>
			VStack(h, { gap: "1", as: "li" })
				.key(row.key)
				.children(
					HStack(h, {
						gap: "2",
						align: "center",
						justify: "between",
						as: "span",
						className: "text-sm",
					}).children(
						Typography(h, { truncate: true }).children(row.label),
						Typography(h, { tone: "muted", numeric: true }).children(formatNumber(row.value)),
					),
					Meter(h, {
						value: row.value,
						max,
						track: "muted",
						className: "h-1.5",
						fillClassName: row.tone ?? "bg-primary",
					}),
				),
		),
	)
}

export const CategoriesCard = <M>(h: Html.H<M>, analytics: CodeReviewAnalytics) =>
	AnalyticsPanel(h, { title: "Issues by category" }, [
		BarList(
			h,
			Arr.map(analytics.categories, (row) => ({
				key: row.category,
				label: CATEGORY_LABELS[row.category],
				value: row.findings,
			})),
			"No issues in this window",
		),
	])

export const OutcomesCard = <M>(h: Html.H<M>, current: CodeReviewTotals, analytics: CodeReviewAnalytics) => {
	const rows: ReadonlyArray<BarRow> = [
		{ key: "issues", label: "Issues found", value: analytics.verdicts.issues, tone: TONE_FILL.warn },
		{ key: "clean", label: "Clean", value: analytics.verdicts.clean, tone: TONE_FILL.ok },
		{
			key: "not_applicable",
			label: "Nothing to review",
			value: analytics.verdicts.notApplicable,
			tone: TONE_FILL.neutral,
		},
		{ key: "failed", label: "Failed", value: current.failedReviews, tone: TONE_FILL.crit },
		{ key: "skipped", label: "Skipped", value: current.skippedReviews, tone: "bg-foreground-faint" },
	]
	return AnalyticsPanel(h, { title: "Review outcomes" }, [
		BarList(
			h,
			Arr.filter(rows, (row) => row.value > 0),
			"No reviews in this window",
		),
	])
}

/** The answer lists every author, for the filters; the card is a leaderboard. */
const TOP_AUTHORS = 8

export const AuthorsCard = <M>(h: Html.H<M>, analytics: CodeReviewAnalytics, scope: LinkScope) => {
	const authors = Arr.filter(analytics.authors, (row) => row.pullRequests > 0)
	return AnalyticsPanel(h, { title: "Top authors" }, [
		authors.length === 0
			? EmptyMessage(h).children("No authors in this window")
			: Table(h, { size: "sm", variant: "bare" }).children(
					TableHeader(h).children(
						TableRow(h).children(
							TableHead(h, ["Author"], "pl-0"),
							TableHead(h, ["PRs"], "text-right"),
							TableHead(h, ["Issues"], "pr-0 text-right"),
						),
					),
					TableBody(h).children(
						Arr.map(authors.slice(0, TOP_AUTHORS), (row) =>
							TableRow(h)
								.key(row.author)
								.children(
									TableCell(h, "max-w-0 pl-0 text-sm").children(
										AuthorLink(h, row.author, { scope, className: "max-w-full" }),
									),
									TableCell(h, "text-right text-sm tabular-nums").children(
										formatNumber(row.pullRequests),
									),
									TableCell(
										h,
										"pr-0 text-right text-sm tabular-nums text-muted-foreground",
									).children(formatNumber(row.findings)),
								),
						),
					),
				),
	])
}
