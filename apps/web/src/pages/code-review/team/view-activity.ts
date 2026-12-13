// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The Team tab's activity panel (Effect UI): a year of pull requests, a card per day naming who and where. */
import { type CodeReviewTeam, type GithubIntegrationStatus, VcsRepositoryId } from "@maple/domain/http"
import type { View } from "effect/ui"
import { formatNumber } from "@maple/ui/lib/format"
import { ContributionCalendar, contributionLevel } from "@maple/views/kit/ContributionCalendar"
import { HoverCard, HoverCardPortal } from "@maple/views/kit/HoverCard"
import { Panel, PanelHeader } from "@maple/views/kit/Panel"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { styleText } from "@maple/views/kit/style-text"
import { Typography } from "@maple/views/kit/Typography"
import { DateTime, Number as Num, Array as Arr, Order, Schema, String as Str } from "effect"
import { repositoriesOf } from "../kit/Filters"
import { AuthorLabel, AuthorLink, type LinkScope, RepositoryLink } from "../kit/links"
import { type ActivityCount, type ActivityDay, activityByDay, daysOf, totalOf } from "./activity"
import { ACTIVITY_CARD_ID, type H, type Search, type TeamMessage } from "./def"

/** People and repositories a day card lists before folding the rest into a count. */
const CARD_PEOPLE = 6
const CARD_REPOSITORIES = 4

/** A `YYYY-MM-DD` as "Tue, Oct 14": the day is already in the viewer's zone. */
const dayLabelOf = (
	day: string,
	options: Intl.DateTimeFormatOptions = { weekday: "short", month: "short", day: "numeric" },
) =>
	DateTime.toDateUtc(DateTime.makeUnsafe(`${day}T00:00:00Z`)).toLocaleDateString("en-US", {
		...options,
		timeZone: "UTC",
	})

const countLine = (count: { readonly opened: number; readonly merged: number }) =>
	Arr.join(
		Arr.filter(
			[
				count.opened > 0 ? `${formatNumber(count.opened)} opened` : null,
				count.merged > 0 ? `${formatNumber(count.merged)} merged` : null,
			],
			(part) => part !== null,
		),
		", ",
	)

const pullRequestCount = (count: number) => `${formatNumber(count)} pull request${count === 1 ? "" : "s"}`

const CardSection = (h: H, title: string, rows: ReadonlyArray<View.Content<TeamMessage>>, more: number) =>
	VStack(h, { gap: "1.5", className: "border-t px-3 py-2.5" }).children(
		Typography(h, { size: "2xs", tone: "muted", weight: "medium" }).children(title),
		rows,
		more > 0 && Typography(h, { size: "2xs", tone: "muted" }).children(`and ${formatNumber(more)} more`),
	)

const CountCell = (h: H, count: ActivityCount) =>
	Typography(h, { size: "xs", tone: "muted", numeric: true, className: "shrink-0" }).children(
		countLine(count),
	)

/**
 * `wrap` for the day card: the pointer passes through it, so a truncated name has no title to hover.
 * It breaks after the owner's slash first.
 */
const RepositoryLabel = (h: H, repository: string, wrap = false) =>
	Typography(h, {
		size: "xs",
		mono: true,
		truncate: !wrap,
		className: wrap ? "min-w-0 wrap-anywhere" : "min-w-0",
	})
		.attr("title", repository)
		.children(
			wrap
				? Arr.flatMap(Str.split("/")(repository), (part, index) =>
						index === 0 ? [part] : ["/", h.wbr, part],
					)
				: repository,
		)

/** What a calendar day's card says: the totals, then who and where. */
const DayCard = (h: H, day: string, activity: ActivityDay | undefined) => [
	VStack(h, { gap: "0.5", className: "px-3 py-2.5" }).children(
		Typography(h, { size: "xs", weight: "medium" }).children(
			dayLabelOf(day, { weekday: "long", month: "long", day: "numeric", year: "numeric" }),
		),
		Typography(h, { size: "xs", tone: "muted" }).children(
			activity === undefined
				? "No pull requests"
				: `${pullRequestCount(totalOf(activity))}: ${countLine(activity)}`,
		),
	),
	activity !== undefined &&
		CardSection(
			h,
			"People",
			Arr.map(activity.people.slice(0, CARD_PEOPLE), (person) =>
				HStack(h, { gap: "3", justify: "between" })
					.key(person.key)
					.children(AuthorLabel(h, person.key, "text-xs", true), CountCell(h, person)),
			),
			Num.subtract(activity.people.length, CARD_PEOPLE),
		),
	activity !== undefined &&
		CardSection(
			h,
			"Repositories",
			Arr.map(activity.repositories.slice(0, CARD_REPOSITORIES), (repository) =>
				HStack(h, { gap: "3", justify: "between" })
					.key(repository.key)
					.children(RepositoryLabel(h, repository.key, true), CountCell(h, repository)),
			),
			Num.subtract(activity.repositories.length, CARD_REPOSITORIES),
		),
]

const dayTriggerId = (day: string) => `${ACTIVITY_CARD_ID}-day-${day}`
const dayOfTrigger = (triggerId: string) => Str.slice(-10)(triggerId)

const byTotal = Order.make<readonly [string, number]>((a, b) =>
	a[1] === b[1] ? Str.localeCompare(b[0])(a[0]) : Order.Number(b[1], a[1]),
)

/** The window's busiest people or repositories with a bar each, beside the calendar. */
const TopList = (
	h: H,
	title: string,
	byDay: ReadonlyMap<string, ActivityDay>,
	countsOf: (day: ActivityDay) => ReadonlyArray<ActivityCount>,
	label: (key: string) => View.Content<TeamMessage>,
) => {
	const totals = Arr.reduce(
		Arr.flatMap([...byDay.values()], countsOf),
		new Map<string, number>(),
		(sums, count) => sums.set(count.key, Num.sum(sums.get(count.key) ?? 0, totalOf(count))),
	)
	const ranked = Arr.sort([...totals.entries()], byTotal).slice(0, 5)
	const max = ranked[0]?.[1] ?? 0
	if (ranked.length === 0) return null
	return VStack(h, { gap: "2.5", className: "min-w-0" }).children(
		Typography(h, { size: "2xs", tone: "muted", weight: "medium" }).children(title),
		Arr.map(ranked, ([key, total]) =>
			VStack(h, { gap: "1" })
				.key(key)
				.children(
					HStack(h, { gap: "3", justify: "between" }).children(
						label(key),
						Typography(h, {
							size: "xs",
							tone: "muted",
							numeric: true,
							className: "shrink-0",
						}).children(formatNumber(total)),
					),
					h.div.class("h-1 w-full rounded-full bg-muted").children(
						h.div.attrs({
							class: "h-full rounded-full",
							style: styleText({
								width: `${Num.multiply(Num.divideUnsafe(total, max), 100)}%`,
								"background-color": "var(--heatmap-amber-3)",
							}),
						}),
					),
				),
		),
	)
}

const isRepositoryId = Schema.is(VcsRepositoryId)

/** A GitHub-style calendar of the team's pull requests, a card per day naming who and where. */
export const ActivityPanel = (
	h: H,
	search: Search,
	githubStatus: GithubIntegrationStatus | null,
	team: CodeReviewTeam,
	timeZone: string,
) => {
	const byDay = activityByDay(team.activity)
	const days = daysOf(team.activityStartTime, team.endTime, timeZone)
	const max = Num.ReducerMax.combineAll([0, ...Arr.map([...byDay.values()], totalOf)])
	const opened = Arr.reduce(team.activity, 0, (sum, row) => Num.sum(sum, row.opened))
	const merged = Arr.reduce(team.activity, 0, (sum, row) => Num.sum(sum, row.merged))
	// The calendar's year and repository, so a top list's link shows the pull requests it counted.
	const activityScope: LinkScope = {
		startTime: DateTime.formatIso(DateTime.makeUnsafe(team.activityStartTime)),
		endTime: DateTime.formatIso(DateTime.makeUnsafe(team.endTime)),
		repo: search.repo,
	}
	const repositoryIds = new Map(
		Arr.map(
			repositoriesOf(githubStatus, false),
			(repository) => [Str.toLowerCase(repository.fullName), repository.id] as const,
		),
	)
	// A repository the server could not name comes as its id.
	const repositoryIdOf = (repository: string) =>
		repositoryIds.get(Str.toLowerCase(repository)) ??
		(isRepositoryId(repository) ? repository : undefined)
	const sides = Arr.filter(
		[
			TopList(
				h,
				"Most active people",
				byDay,
				(day) => day.people,
				(login) => AuthorLink(h, login, { scope: activityScope, className: "text-xs" }),
			),
			TopList(
				h,
				"Most active repositories",
				byDay,
				(day) => day.repositories,
				(repository) =>
					RepositoryLink(h, repositoryIdOf(repository), RepositoryLabel(h, repository), {
						scope: activityScope,
					}),
			),
		],
		(side) => side !== null,
	)
	return HoverCard(h, {
		key: ACTIVITY_CARD_ID,
		props: { id: ACTIVITY_CARD_ID, openDelayMs: 80, side: "top", sideOffset: 6, interactive: false },
		view: (hoverCard) => {
			const portal = HoverCardPortal(h, hoverCard, "w-72 p-0")
			const day = dayOfTrigger(hoverCard.triggerId)
			return Panel(h).children(
				PanelHeader(h, {
					title: "Activity",
					action: Typography(h, { size: "xs", tone: "muted" }).children("Last 12 months"),
				}),
				VStack(h, { gap: "0" }).children(
					ContributionCalendar(h, {
						ariaLabel: "Pull requests opened and merged per day",
						className: "px-5 pt-5 pb-4",
						summary:
							Num.sum(opened, merged) === 0
								? "No pull requests in the last 12 months"
								: `${formatNumber(opened)} opened and ${formatNumber(merged)} merged in the last 12 months`,
						days: Arr.map(days, (entry) => {
							const activity = byDay.get(entry)
							const total = activity === undefined ? 0 : totalOf(activity)
							return {
								day: entry,
								level: contributionLevel(total, max),
								label: `${dayLabelOf(entry)}: ${activity === undefined ? "no pull requests" : countLine(activity)}`,
							}
						}),
						cellTrigger: (builder, entry) => hoverCard.trigger(builder, dayTriggerId(entry)),
					}),
					sides.length > 0 &&
						h.div.class("grid gap-8 border-t px-5 py-4 md:grid-cols-2").children(sides),
					portal?.children(DayCard(h, day, byDay.get(day))) ?? null,
				),
			)
		},
	})
}
