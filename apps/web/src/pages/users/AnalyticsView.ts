import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { EMPTY_VALUE, formatNumber, formatPercent } from "@maple/ui/lib/format"
import type * as Chart from "@maple/views/charts/chart"
import type { ThemeColors } from "@maple/views/charts/theme-colors"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { AreaChart } from "@maple/views/kit/charts/AreaChart"
import { DivergingBarChart, type DivergingSeries } from "@maple/views/kit/charts/DivergingBarChart"
import { ChartSkeleton } from "@maple/views/kit/ChartSkeleton"
import { EmptyMessage } from "@maple/views/kit/Empty"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { FilterSection } from "@maple/views/kit/filters/FilterSection"
import type { FilterSectionsMessage, FilterSectionsModel } from "@maple/views/kit/filters/FilterSections"
import {
	FilterSidebarBody,
	FilterSidebarError,
	FilterSidebarFrame,
	FilterSidebarHeader,
	FilterSidebarLoading,
} from "@maple/views/kit/filters/FilterSidebar"
import { PinnedNamespaceNotice } from "@maple/views/kit/filters/PinnedNamespaceNotice"
import { Meter } from "@maple/views/kit/Meter"
import { Panel, PanelBody, PanelHeader } from "@maple/views/kit/Panel"
import { RetentionGrid } from "@maple/views/kit/RetentionGrid"
import { SegmentedSelect } from "@maple/views/kit/SegmentedSelect"
import { Skeleton } from "@maple/views/kit/Skeleton"
import { VStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import { Number as Num, Array as Arr } from "effect"
import { StatRail, StatRailItem, StatRailItemSkeleton } from "../../kit/StatRail"
import type {
	RetentionInterval,
	UsersActivityData,
	UsersLifecycleData,
	UsersRetentionData,
	UsersScopesData,
} from "../../queries/users"
import {
	changeText,
	engagementBands,
	lifecycleColumns,
	lifecycleStats,
	lifecycleSummary,
	medianActiveDays,
	newUserColumns,
	pointsText,
	retainedRows,
	retentionGrid,
	sampleNote,
	SHARE_SERIES,
	type Share,
	stickiness,
	stickinessRows,
} from "./analytics"
import type { OverviewMetric } from "./list-messages"

// `/users`' overview: how many identified users are active, whether they come back, and how often.
// Days, weeks and months are UTC, as the reads count them.

/** A read as the view takes it: its value, still out, or why it failed. */
export type Read<A> = A | "loading" | Readonly<{ failure: LoadFailure }>

const isLoading = <A>(read: Read<A>): read is "loading" => read === "loading"
const isFailed = <A>(read: Read<A>): read is Readonly<{ failure: LoadFailure }> =>
	typeof read === "object" && read !== null && "failure" in read

/** What the charts draw with; `null` until the chart runtime and the theme are read. */
export type ChartEnv = Readonly<{ theme: ThemeColors }>

export type OverviewOptions<M> = Readonly<{
	activity: Read<UsersActivityData>
	retention: Read<UsersRetentionData>
	lifecycle: Read<UsersLifecycleData>
	/** The bucket the stats, the main chart and the cohorts share. */
	interval: RetentionInterval
	/** The picked stat: what the main chart draws. */
	metric: OverviewMetric
	onMetric: (metric: OverviewMetric) => M
	env: ChartEnv | null
	/**
	 * The instant the reads were counted through (`countedThrough`): what "whole" is judged by, in
	 * the tiles, the grid and the chart alike. The page clock plays no part.
	 */
	throughMs: number
	chart: Chart.Model
	onChart: (message: Chart.Message) => M
	onRetry: M
}>

// --- the filter rail ------------------------------------------------------------------------------

export type AnalyticsRailOptions<M> = Readonly<{
	scopes: Read<UsersScopesData>
	/** The picks in the URL (a pinned namespace overrides `namespaces`). */
	namespaces: ReadonlyArray<string>
	services: ReadonlyArray<string>
	/** The org-global pin: the Namespace section becomes its notice. */
	pinnedNamespace: string | null
	sections: FilterSectionsModel
	toSectionsMessage: (message: FilterSectionsMessage) => M
	onToggleNamespace: (name: string) => M
	onToggleService: (name: string) => M
	onClearNamespacePin: M
	onClearAll: M
	onRetry: M
}>

/** The services the rail lists: the ones under the namespaces in effect, every one when none is. */
export const servicesInScope = (
	scopes: UsersScopesData,
	namespaces: ReadonlyArray<string>,
): UsersScopesData["services"] =>
	namespaces.length === 0
		? scopes.services
		: Arr.filter(scopes.services, (service) => namespaces.includes(service.namespace))

/** The overview's filter rail: Namespace (or the pin's notice), then the services under it. */
export const UsersAnalyticsRail = <M>(h: Html.H<M>, options: AnalyticsRailOptions<M>) => {
	const { scopes } = options
	if (isLoading(scopes)) return FilterSidebarLoading(h)
	if (isFailed(scopes)) return FilterSidebarError(h, scopes.failure, options.onRetry)
	const namespaces = options.pinnedNamespace === null ? options.namespaces : [options.pinnedNamespace]
	const services = servicesInScope(scopes, namespaces)
	const namespaceOf = new Map(Arr.map(services, (service) => [service.name, service.namespace] as const))
	const hasPicks =
		options.services.length > 0 || (options.pinnedNamespace === null && namespaces.length > 0)
	return FilterSidebarFrame(h, {}).children(
		FilterSidebarHeader(h, hasPicks ? { onClear: options.onClearAll } : {}),
		FilterSidebarBody(h, "users-analytics-filters", [
			options.pinnedNamespace !== null
				? PinnedNamespaceNotice(h, options.pinnedNamespace, options.onClearNamespacePin)
				: FilterSection(h, {
						title: "Namespace",
						description:
							"The service.namespace users were active in: usually one per app or product.",
						options: scopes.namespaces,
						selected: options.namespaces,
						isSearchable: true,
						sections: options.sections,
						toSectionsMessage: options.toSectionsMessage,
						onToggle: options.onToggleNamespace,
					}),
			FilterSection(h, {
				title: "Service",
				description: "The services users reached. Pick some to count only the users active in them.",
				options: Arr.map(services, (service) => ({ name: service.name, count: service.count })),
				getOptionDescription: (name) => (namespaces.length === 1 ? undefined : namespaceOf.get(name)),
				selected: options.services,
				isSearchable: true,
				sections: options.sections,
				toSectionsMessage: options.toSectionsMessage,
				onToggle: options.onToggleService,
			}),
		]),
	)
}

// --- the stat rail --------------------------------------------------------------------------------

const METRICS = ["active", "new", "retained", "stickiness"] as const satisfies ReadonlyArray<OverviewMetric>

const METRIC_LABEL = {
	active: "Active users",
	new: "New users",
	retained: "Retained",
	stickiness: "Stickiness",
} as const satisfies Record<OverviewMetric, string>

const COMPARED_WITH = {
	day: "a week earlier",
	week: "prior week",
	month: "prior month",
} as const satisfies Record<RetentionInterval, string>

type Tile = Readonly<{ value: string; delta?: string | undefined; subline: string }>

const shareTile = (share: Share, subline: string): Tile => ({
	value: share.value === null ? EMPTY_VALUE : formatPercent(share.value),
	delta: pointsText(share),
	subline,
})

/** A tile's number; `null` while its read is out. */
const tileOf = <M>(metric: OverviewMetric, options: OverviewOptions<M>): Tile | null => {
	const { activity, lifecycle, interval, throughMs } = options
	const read = metric === "stickiness" ? activity : lifecycle
	if (isLoading(read)) return null
	if (isFailed(read)) return { value: EMPTY_VALUE, subline: "couldn't load the counts" }
	if (metric === "stickiness")
		return isLoading(activity) || isFailed(activity)
			? null
			: shareTile(stickiness(activity.days, throughMs), "daily over monthly actives")
	const stats = isLoading(lifecycle) || isFailed(lifecycle) ? null : lifecycleStats(lifecycle, throughMs)
	if (stats === null) return { value: EMPTY_VALUE, subline: `no whole ${interval} in this window` }
	if (metric === "retained") return shareTile(stats.retained, `of the prior ${interval}'s users`)
	const figure = metric === "active" ? stats.active : stats.newUsers
	const delta = changeText(figure)
	return {
		value: formatNumber(figure.value),
		delta,
		// With no earlier number there is no change to name.
		subline: delta === undefined ? stats.label : `${stats.label}, vs ${COMPARED_WITH[interval]}`,
	}
}

/** The stats, each a button that puts its history in the chart under them. */
const OverviewStatRail = <M>(h: Html.H<M>, options: OverviewOptions<M>) =>
	StatRail(h, {
		columns: 4,
		isFlush: true,
		isOnPageGutter: true,
		isBusy: isLoading(options.activity) || isLoading(options.lifecycle),
	}).children(
		Arr.map(METRICS, (metric) => {
			const tile = tileOf(metric, options)
			return tile === null
				? StatRailItemSkeleton(h)
				: StatRailItem(h, {
						eyebrow: METRIC_LABEL[metric],
						value: tile.value,
						delta: tile.delta,
						subline: tile.subline,
						compact: true,
						onSelect: options.onMetric(metric),
						isSelected: metric === options.metric,
					})
		}),
	)

// --- the panels -----------------------------------------------------------------------------------

const PLOT = "h-60 w-full"

type PanelFrame<M> = Readonly<{
	title: string
	description: string
	action?: View.Content<M> | undefined
}>

const AnalyticsPanel = <M>(h: Html.H<M>, frame: PanelFrame<M>, body: View.Content<M>) =>
	Panel(h, { className: "min-w-0" }).children(
		PanelHeader(h, { title: frame.title, description: frame.description, action: frame.action }),
		PanelBody(h, "px-4 py-4").children(body),
	)

const Quiet = <M>(h: Html.H<M>, text: string, className = PLOT) =>
	EmptyMessage(h, { dashed: true, className: `flex items-center justify-center ${className}` }).children(
		text,
	)

const INTERVAL_OPTIONS = [
	{ value: "day", label: "Day" },
	{ value: "week", label: "Week" },
	{ value: "month", label: "Month" },
] as const

/** The one switch for the stats, the main chart and the cohorts; it sits beside the time range. */
export const OverviewIntervalSelect = <M>(
	h: Html.H<M>,
	value: RetentionInterval,
	onChange: (interval: RetentionInterval) => M,
) => SegmentedSelect(h, { size: "sm", ariaLabel: "Interval", value, onChange, options: INTERVAL_OPTIONS })

/** Above the line, from it outward: the amber ramp, the newest users the furthest from the canvas. */
const LIFECYCLE_UP: ReadonlyArray<DivergingSeries> = [
	{ key: "retained", name: "Retained", color: "var(--heatmap-amber-2)" },
	{ key: "reactivated", name: "Reactivated", color: "var(--heatmap-amber-3)" },
	{ key: "new", name: "New", color: "var(--heatmap-amber-4)" },
]

/** Under the line, everyone who left, in one quiet grey. */
const LIFECYCLE_DOWN: ReadonlyArray<DivergingSeries> = [
	{ key: "churned", name: "Churned", color: "color-mix(in oklch, var(--foreground) 28%, transparent)" },
]

const NEW_USERS_UP: ReadonlyArray<DivergingSeries> = [
	{ key: "new", name: "New", color: "var(--heatmap-amber-3)" },
]

const MAIN_PLOT = "h-80 w-full"

/** What each stat's chart says, by the interval in effect. */
const METRIC_DESCRIPTION = {
	active: (noun) =>
		`Each ${noun}'s active users by what they were the ${noun} before. Under the line, the users active the ${noun} before who did not come back.`,
	new: (noun) => `Users first seen in each ${noun}.`,
	retained: (noun) => `Of the users active in one ${noun}, the share active in the next one too.`,
	stickiness: () =>
		"Average daily active users over 7 days, as a share of monthly active users. Higher means people come back on more days.",
} as const satisfies Record<OverviewMetric, (noun: RetentionInterval) => string>

const SHARE_COLORS = {
	[SHARE_SERIES.retained]: "var(--chart-1)",
	[SHARE_SERIES.stickiness]: "var(--chart-1)",
}

/** A share over time, as one line; a skeleton until the chart runtime and the theme are in. */
const ShareLine = <M>(
	h: Html.H<M>,
	{ env, metric, chart, onChart }: OverviewOptions<M>,
	rows: ReturnType<typeof stickinessRows>,
): View.Content<M> => {
	if (rows.length === 0) return Quiet(h, "Not enough history in this window", "h-full w-full")
	if (env === null) return ChartSkeleton(h, "line")
	return AreaChart(h, {
		model: chart,
		onMessage: onChart,
		chartId: `users-${metric}`,
		ariaLabel: METRIC_LABEL[metric],
		data: rows,
		theme: env.theme,
		// Only whole buckets are drawn: at the end of time the chart finds no tail still running.
		nowMs: Number.MAX_SAFE_INTEGER,
		timeZone: "UTC",
		unit: "percent",
		seriesColors: SHARE_COLORS,
		mark: "line",
		curveType: "monotone",
		legend: "hidden",
		className: "h-full w-full",
	})
}

/** One read's chart: its failure or a skeleton until it is in. */
const readChart = <M, A>(
	h: Html.H<M>,
	read: Read<A>,
	onRetry: M,
	skeleton: "line" | "bar",
	draw: (data: A) => View.Content<M>,
): View.Content<M> => {
	if (isFailed(read))
		return ErrorState(h, {
			failure: read.failure,
			title: "Couldn't load this chart",
			onRetry,
			variant: "inline",
		})
	return h.div.class(MAIN_PLOT).children(isLoading(read) ? ChartSkeleton(h, skeleton) : draw(read))
}

const mainChart = <M>(h: Html.H<M>, options: OverviewOptions<M>): View.Content<M> => {
	const { activity, lifecycle, interval, throughMs, onRetry } = options
	switch (options.metric) {
		case "active":
			return readChart(h, lifecycle, onRetry, "bar", (data) =>
				DivergingBarChart(h, {
					model: options.chart,
					onMessage: options.onChart,
					ariaLabel: `Users gained and lost per ${interval}`,
					columns: lifecycleColumns(data, throughMs),
					up: LIFECYCLE_UP,
					down: LIFECYCLE_DOWN,
					summary: lifecycleSummary,
				}),
			)
		case "new":
			return readChart(h, lifecycle, onRetry, "bar", (data) =>
				DivergingBarChart(h, {
					model: options.chart,
					onMessage: options.onChart,
					ariaLabel: `New users per ${interval}`,
					columns: newUserColumns(data, throughMs),
					up: NEW_USERS_UP,
					down: [],
				}),
			)
		case "retained":
			return readChart(h, lifecycle, onRetry, "line", (data) =>
				ShareLine(h, options, retainedRows(data, throughMs)),
			)
		case "stickiness":
			return readChart(h, activity, onRetry, "line", (data) =>
				ShareLine(h, options, stickinessRows(data.days, throughMs)),
			)
	}
}

const MainPanel = <M>(h: Html.H<M>, options: OverviewOptions<M>) =>
	AnalyticsPanel(
		h,
		{
			title: METRIC_LABEL[options.metric],
			description: METRIC_DESCRIPTION[options.metric](options.interval),
		},
		mainChart(h, options),
	)

const ENGAGEMENT_ROW = "grid grid-cols-[6.5rem_minmax(0,1fr)_3.5rem_3rem] items-center gap-3"

const EngagementPanel = <M>(h: Html.H<M>, options: OverviewOptions<M>) => {
	const { activity } = options
	const median = isLoading(activity) || isFailed(activity) ? null : medianActiveDays(activity.engagement)
	const body = (): View.Content<M> => {
		if (isFailed(activity))
			return ErrorState(h, {
				failure: activity.failure,
				title: "Couldn't load days active",
				onRetry: options.onRetry,
				variant: "inline",
			})
		if (isLoading(activity))
			return VStack(h, { gap: "3", className: PLOT }).children(
				Arr.makeBy(6, () => Skeleton(h, { className: "h-5 w-full" })),
			)
		const bands = engagementBands(activity.engagement)
		if (Arr.every(bands, (band) => band.users === 0))
			return Quiet(h, "Nobody was active in these 28 days")
		const max = Arr.reduce(bands, 0, (most, band) => Num.ReducerMax.combine(most, band.share))
		return VStack(h, { gap: "3" }).children(
			Arr.map(bands, (band) =>
				h.div
					.key(band.key)
					.class(ENGAGEMENT_ROW)
					.children(
						Typography(h, { size: "xs", tone: "soft", truncate: true }).children(band.label),
						Meter(h, {
							value: band.share,
							max,
							track: "muted",
							label: `${band.label}: ${formatNumber(band.users)} users`,
							// The bar is drawn against the longest band, so its share is said in words.
							valueText: `${formatPercent(band.share)} of active users`,
							className: "h-2",
						}),
						Typography(h, { size: "xs", numeric: true, align: "right" }).children(
							formatNumber(band.users),
						),
						Typography(h, { size: "xs", numeric: true, tone: "muted", align: "right" }).children(
							formatPercent(band.share),
						),
					),
			),
		)
	}
	return AnalyticsPanel(
		h,
		{
			title: "Days active",
			description: "How many of the last 28 days each active user showed up on.",
			action:
				median === null
					? undefined
					: Typography(h, { size: "xs", tone: "muted", numeric: true }).children(
							`Median ${median} ${median === 1 ? "day" : "days"}`,
						),
		},
		body(),
	)
}

const RetentionPanel = <M>(h: Html.H<M>, options: OverviewOptions<M>) => {
	const { retention, interval } = options
	const body = (): View.Content<M> => {
		if (isFailed(retention))
			return ErrorState(h, {
				failure: retention.failure,
				title: "Couldn't load retention",
				onRetry: options.onRetry,
				variant: "inline",
			})
		if (isLoading(retention))
			return VStack(h, { gap: "1.5" }).children(
				Arr.makeBy(8, () => Skeleton(h, { className: "h-7 w-full" })),
			)
		const grid = retentionGrid(retention, options.throughMs)
		if (grid.rows.length === 0)
			return Quiet(
				h,
				"Nobody was first seen in this window, so there is no cohort to follow. Widen the range.",
				"h-32 w-full",
			)
		if (grid.headings.length === 0)
			return Quiet(
				h,
				`The first ${retention.interval} after these cohorts has not started yet.`,
				"h-32 w-full",
			)
		return RetentionGrid(h, {
			ariaLabel: `Retention by ${retention.interval}`,
			cohortHeading: "First seen",
			sizeHeading: "Users",
			periodHeadings: grid.headings,
			rows: grid.rows,
		})
	}
	return AnalyticsPanel(
		h,
		{
			title: "Retention",
			description: `Users grouped by the ${interval} they were first seen, and the share active again in each ${interval} after.`,
		},
		body(),
	)
}

/** Says the counts are estimates, on an org counted from a share of its users. */
const SampleNote = <M>(h: Html.H<M>, activity: Read<UsersActivityData>) => {
	const note = isLoading(activity) || isFailed(activity) ? null : sampleNote(activity)
	return note === null
		? false
		: h.div
				.class("px-(--page-gutter) pt-4")
				.children(Typography(h, { size: "xs", tone: "muted" }).children(note))
}

/** The whole view under the page's tabs: the stat rail edge to edge, the panels on the gutter. */
export const UsersOverviewBody = <M>(h: Html.H<M>, options: OverviewOptions<M>) =>
	VStack(h, { className: "min-w-0" }).children(
		OverviewStatRail(h, options),
		SampleNote(h, options.activity),
		VStack(h, { gap: "4", className: "min-w-0 px-(--page-gutter) py-4" }).children(
			MainPanel(h, options),
			RetentionPanel(h, options),
			EngagementPanel(h, options),
		),
	)
