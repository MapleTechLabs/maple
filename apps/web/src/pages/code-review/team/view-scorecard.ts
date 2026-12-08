// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The Team tab's scorecard (Effect UI): everyone next to the team median, or ranked. */
import type { CodeReviewTeamMember } from "@maple/domain/http"
import { EMPTY_VALUE } from "@maple/ui/lib/format"
import { cn } from "@maple/ui/lib/utils"
import { EmptyMessage } from "@maple/views/kit/Empty"
import { Panel, PanelHeader } from "@maple/views/kit/Panel"
import { SegmentedSelect } from "@maple/views/kit/SegmentedSelect"
import {
	SortButton,
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
} from "@maple/views/kit/Table"
import { typographyClass } from "@maple/views/kit/typography.helpers"
import { Array as Arr, Record as Rec } from "effect"
import {
	BusyPage,
	CodeReviewTableSkeleton,
	HeadlineSkeleton,
	Line,
	PanelControl,
	type SkeletonColumn,
} from "../kit/Skeletons"
import type { LinkScope } from "../kit/links"
import { type Column, COLUMNS, HEADLINE_LABELS, RANKED_BY } from "./columns"
import { type H, type Search, TeamMessage as Msg } from "./def"
import {
	ASCENDING,
	isRanked,
	metricOf,
	RANK_MIN_PULL_REQUESTS,
	RANKABLE,
	rankedMetric,
	scorecardRows,
	sortOf,
	teamMedian,
	type TeamScores,
} from "./derive"
import { teamScores } from "./score"
import { MemberLabel } from "./view-stats"

const SortHead = (h: H, column: Column, search: Search, ranked: boolean) => {
	const sort = sortOf(search)
	const isActive = ranked ? rankedMetric(sort) === column.metric : sort === column.metric
	const isAscending = ASCENDING.has(column.metric)
	const className = cn("px-3 text-right", column.className)
	// Ranked orders by rates alone: a count column is a plain header there.
	if (ranked && !RANKABLE.has(column.metric))
		return TableHead(h, [h.span.attr("title", column.hint).children(column.label)], className)
	return TableHead(
		h,
		[
			SortButton(h, { isActive, direction: isAscending ? "asc" : "desc", align: "right" }, [
				column.label,
			])
				.attr("title", column.hint)
				.on("click", Msg.ClickedSort({ sort: column.metric })),
		],
		className,
	).attr("aria-sort", isActive ? (isAscending ? "ascending" : "descending") : "none")
}

const PersonHead = (h: H, search: Search) => {
	const isActive = sortOf(search) === "person" && !isRanked(search)
	return TableHead(
		h,
		[
			SortButton(h, { isActive, direction: "asc" }, ["Person"]).on(
				"click",
				Msg.ClickedSort({ sort: "person" }),
			),
		],
		"px-4",
	).attr("aria-sort", isActive ? "ascending" : "none")
}

const MedianLabel = (h: H) =>
	TableCell(h, "px-4 py-2 text-xs font-medium text-muted-foreground").children("Team median")

const MedianRow = (h: H, members: ReadonlyArray<CodeReviewTeamMember>, scores: TeamScores, ranked: boolean) =>
	TableRow(h, "bg-surface-sunken")
		.key("median")
		.children(
			ranked && TableCell(h, "w-10 px-3"),
			MedianLabel(h),
			Arr.map(COLUMNS, (column) =>
				TableCell(
					h,
					cn("px-3 text-right text-xs tabular-nums text-muted-foreground", column.className),
				).children(column.format(teamMedian(members, column.metric, scores))),
			),
		)

const MemberRow = (
	h: H,
	scope: LinkScope,
	member: CodeReviewTeamMember,
	scores: TeamScores,
	rank: number | null,
	ranked: boolean,
) =>
	TableRow(h)
		.key(member.login)
		.children(
			ranked &&
				TableCell(h, "w-10 px-3 tabular-nums text-muted-foreground").children(
					rank === null ? EMPTY_VALUE : String(rank),
				),
			TableCell(h, "px-4 py-2.5").children(
				MemberLabel(h, member.login, member.pullRequests, scope, "max-w-full"),
			),
			Arr.map(COLUMNS, (column) =>
				TableCell(
					h,
					cn(typographyClass({ numeric: true, className: "px-3 text-right" }), column.className),
				)
					.attr("title", column.detail(member, scores))
					.children(column.format(metricOf(member, column.metric, scores))),
			),
		)

const scorecardTitle = (search: Search) =>
	isRanked(search) ? `Ranked by ${RANKED_BY[rankedMetric(sortOf(search))]}` : "Scorecard"

const ScorecardFooter = (h: H, ranked: boolean) =>
	h.footer
		.class("border-t px-4 py-3 text-xs text-muted-foreground")
		.children(
			ranked
				? `Ranked on rates, medians and the score, people with at least ${RANK_MIN_PULL_REQUESTS} reviewed pull requests. Bots and CI runs that only waited for approval are left out.`
				: "Each person's numbers next to the team median. Bots, and CI runs that only waited for approval, are left out. Hover a value for the counts behind it.",
		)

export const Scorecard = (h: H, search: Search, members: ReadonlyArray<CodeReviewTeamMember>) => {
	const ranked = isRanked(search)
	const scores = teamScores(members)
	const rows = scorecardRows(members, sortOf(search), ranked, scores)
	return Panel(h).children(
		PanelHeader(h, {
			title: scorecardTitle(search),
			action: SegmentedSelect(h, {
				size: "sm",
				ariaLabel: "Scorecard view",
				value: ranked ? "ranked" : "scorecard",
				onChange: (view) => Msg.SelectedView({ view }),
				options: [
					{ value: "scorecard", label: "Everyone" },
					{ value: "ranked", label: "Ranked" },
				],
			}),
		}),
		rows.length === 0
			? EmptyMessage(h, { className: "px-4 py-6" }).children(
					ranked
						? `Nobody has ${RANK_MIN_PULL_REQUESTS} reviewed pull requests in this window yet`
						: "Nobody in this window",
				)
			: Table(h, { size: "sm", className: "table-fixed" }).children(
					TableHeader(h, { className: "bg-surface-sunken" }).children(
						TableRow(h).children(
							ranked && TableHead(h, ["#"], "w-10 px-3"),
							PersonHead(h, search),
							Arr.map(COLUMNS, (column) => SortHead(h, column, search, ranked)),
						),
					),
					TableBody(h).children(
						MedianRow(h, members, scores, ranked),
						Arr.map(rows, (row) => MemberRow(h, search, row.member, scores, row.rank, ranked)),
					),
				),
		ScorecardFooter(h, ranked),
	)
}

/** The headline and scorecard with their real labels, columns and footer, values still loading. */
export const TeamSkeleton = (h: H, search: Search) => {
	const ranked = isRanked(search)
	const columns: ReadonlyArray<SkeletonColumn> = [
		...(ranked ? [{ label: "#", head: "w-10 px-3", cell: "px-3", bar: "h-3 w-4" }] : []),
		{ label: "Person", head: "px-4", cell: "px-4 py-2.5", bar: "h-3 w-28" },
		...Arr.map(COLUMNS, (column): SkeletonColumn => ({
			label: column.label,
			head: cn("px-3", column.className),
			cell: cn("px-3", column.className),
			align: "right",
		})),
	]
	const median = TableRow(h, "bg-surface-sunken").children(
		ranked && TableCell(h, "w-10 px-3"),
		MedianLabel(h),
		Arr.map(COLUMNS, (column) =>
			TableCell(h, cn("px-3", column.className)).children(Line(h, "h-4 justify-end", "h-2.5 w-8")),
		),
	)
	return BusyPage(h, "Loading the team", [
		HeadlineSkeleton(h, Rec.values(HEADLINE_LABELS), { columns: 3, className: "xl:grid-cols-6" }),
		Panel(h).children(
			PanelHeader(h, { title: scorecardTitle(search), action: PanelControl(h) }),
			CodeReviewTableSkeleton(h, columns, { first: median }),
			ScorecardFooter(h, ranked),
		),
	])
}
