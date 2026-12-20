/** The frame every Code Review tab renders in (Effect UI): the title, the tab links and the filter row. */
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import type { IconName } from "@maple/views/kit/Icon"
import { Array as Arr, Option, Record as Rec } from "effect"
import type { BreadcrumbEntry } from "../../../breadcrumb"
import { AppRoute, hrefOf } from "../../../route"
import { DashboardPage } from "../../../kit/DashboardPage"
import { LinkTabStrip } from "../../../kit/LinkTabStrip"
import { ListToolbar } from "../../../kit/ListToolbar"
import type { LinkScope } from "./links"

export type CodeReviewTab =
	| "analytics"
	| "pull-requests"
	| "ci"
	| "deployments"
	| "team"
	| "issues"
	| "settings"

const TABS: ReadonlyArray<{ tab: CodeReviewTab; label: string; icon: IconName }> = [
	{ tab: "analytics", label: "Analytics", icon: "ChartBarIcon" },
	{ tab: "pull-requests", label: "Pull requests", icon: "PullRequestIcon" },
	{ tab: "ci", label: "CI", icon: "PlayRotateClockwiseIcon" },
	{ tab: "deployments", label: "Deployments", icon: "RocketIcon" },
	{ tab: "team", label: "Team", icon: "UsersIcon" },
	{ tab: "issues", label: "Issues", icon: "CircleWarningIcon" },
	{ tab: "settings", label: "Settings", icon: "GearIcon" },
]

export const tabLabel = (tab: CodeReviewTab): string =>
	Arr.findFirst(TABS, (entry) => entry.tab === tab).pipe(
		Option.map((found) => found.label),
		Option.getOrElse(() => ""),
	)

export const breadcrumbsOf = (tab: CodeReviewTab): ReadonlyArray<BreadcrumbEntry> => [
	{ label: TITLE, href: "/code-review" },
	{ label: tabLabel(tab) },
]

/** Defined keys only, in the order given, so an `undefined` value leaves no search param. */
const defined = (search: Readonly<Record<string, string | undefined>>): Readonly<Record<string, string>> =>
	Rec.fromEntries(
		Arr.flatMap(Rec.toEntries(search), ([key, value]) =>
			value === undefined ? [] : [[key, value] as const],
		),
	)

const hrefFor = (tab: CodeReviewTab, search: Readonly<Record<string, string | undefined>>): string => {
	switch (tab) {
		case "analytics":
			return hrefOf(AppRoute.CodeReview({ search }))
		case "pull-requests":
			return hrefOf(AppRoute.CodeReviewPullRequests({ search }))
		case "ci":
			return hrefOf(AppRoute.CodeReviewCi({ search }))
		case "deployments":
			return hrefOf(AppRoute.Deployments({ search: {} }))
		case "team":
			return hrefOf(AppRoute.CodeReviewTeam({ search }))
		case "issues":
			return hrefOf(AppRoute.CodeReviewIssues({ search }))
		case "settings":
			return hrefOf(AppRoute.CodeReviewSettings())
	}
}

/** The tab links; each carries the window, repository and author to the next tab (Settings and Deployments take none). */
const Tabs = <M>(h: Html.H<M>, active: CodeReviewTab, search: LinkScope, hasDeployments: boolean) => {
	const carried = {
		startTime: search.startTime,
		endTime: search.endTime,
		timePreset: search.timePreset,
		repo: search.repo,
		author: search.author,
	}
	return LinkTabStrip(
		h,
		"Review & CI views",
		Arr.map(
			Arr.filter(TABS, (entry) => entry.tab !== "deployments" || hasDeployments),
			(entry) => ({
				key: entry.tab,
				href: hrefFor(entry.tab, defined(entry.tab === "settings" ? {} : carried)),
				label: entry.label,
				icon: entry.icon,
				isCurrent: entry.tab === active,
				isRouteActive: entry.tab === active,
			}),
		),
	)
}

export type LayoutOptions<M, R = never> = Readonly<{
	active: CodeReviewTab
	search: LinkScope
	/** The org is in the deployments rollout and the reader may read them (`canReadDeployments`). */
	hasDeployments: boolean
	/** Header actions: the window, reload and create. */
	toolbar?: View.Content<M> | undefined
	/** Every filter of the tab, on one row under the tabs. */
	filters?: ReadonlyArray<View.Content<M>> | undefined
	/** Above the content (the AI card notice). */
	notice?: View.Content<M> | undefined
	/** The page's own sheet or dialog, rendered after the content. */
	overlay?: View.Content<M, R> | undefined
}>

const TITLE = "Review & CI"
const DESCRIPTION = "AI reviews of your pull requests, the CI runs behind them, and what shipped."

/** The title, description and tab links, for a tab that draws its own `DashboardPage` (Deployments, with its rail). */
export const codeReviewHeader = <M>(
	h: Html.H<M>,
	active: CodeReviewTab,
	search: LinkScope,
	hasDeployments: boolean,
) => ({ title: TITLE, description: DESCRIPTION, tabs: Tabs(h, active, search, hasDeployments) })

export const CodeReviewLayout = <M, R = never>(
	h: Html.H<M>,
	options: LayoutOptions<M, R>,
	content: ReadonlyArray<View.Content<M>>,
) => {
	const children = options.notice === undefined ? content : [options.notice, ...content]
	const page = DashboardPage(
		h,
		{
			...codeReviewHeader(h, options.active, options.search, options.hasDeployments),
			actions: options.toolbar,
			gap: "lg",
			scrollClassName: "pb-8",
		},
		options.filters === undefined || options.filters.length === 0
			? children
			: [ListToolbar(h, { className: "pb-0", trailing: options.filters }), ...children],
	)
	return options.overlay === undefined ? page : h.div.class("contents").children(page, options.overlay)
}
