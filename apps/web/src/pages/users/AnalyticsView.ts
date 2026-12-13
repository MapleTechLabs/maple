// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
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
import { Grid } from "@maple/views/kit/Grid"
import { Meter } from "@maple/views/kit/Meter"
import { Panel, PanelBody, PanelHeader } from "@maple/views/kit/Panel"
import { RetentionGrid } from "@maple/views/kit/RetentionGrid"
import { SegmentedSelect } from "@maple/views/kit/SegmentedSelect"
import { Skeleton } from "@maple/views/kit/Skeleton"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import { DateTime, Number as Num, Array as Arr } from "effect"
import { StatRail, StatRailItem, StatRailItemSkeleton } from "../../kit/StatRail"
import type {
	RetentionInterval,
	UsersActivityData,
	UsersLifecycleData,
	UsersRetentionData,
	UsersScopesData,
} from "../../queries/users"
import {
	type ActiveStats,
	activeChartRows,
	activeStats,
	changeText,
	dayStartMs,
	engagementBands,
	type Figure,
	lifecycleColumns,
	lifecycleLatest,
	lifecycleSummary,
	medianActiveDays,
	retentionGrid,
	sampleNote,
} from "./analytics"

// `/users?view=analytics`: how many identified users are active, whether they come back, and how
// often. Days, weeks and months are UTC, as the reads count them.

/** A read as the view takes it: its value, still out, or why it failed. */
export type Read<A> = A | "loading" | Readonly<{ failure: LoadFailure }>

const isLoading = <A>(read: Read<A>): read is "loading" => read === "loading"
const isFailed = <A>(read: Read<A>): read is Readonly<{ failure: LoadFailure }> =>
	typeof read === "object" && read !== null && "failure" in read

/** What the charts draw with; `null` until the chart runtime and the theme are read. */
export type ChartEnv = Readonly<{ theme: ThemeColors }>

export type AnalyticsChart = "active" | "lifecycle"

export type AnalyticsOptions<M> = Readonly<{
	activity: Read<UsersActivityData>
	retention: Read<UsersRetentionData>
	lifecycle: Read<UsersLifecycleData>
	/** The lifecycle chart's bucket. */
	lifecycleInterval: RetentionInterval
	onLifecycleInterval: (interval: RetentionInterval) => M
	/** The retention grid's cohort interval. */
	interval: RetentionInterval
	env: ChartEnv | null
	/**
	 * The instant the reads were counted through (`countedThrough`): what "whole" is judged by, in
	 * the tiles, the grid and both charts alike. The page clock plays no part.
	 */
	throughMs: number
	charts: Readonly<Record<AnalyticsChart, Chart.Model>>
	onChart: (chart: AnalyticsChart, message: Chart.Message) => M
	onInterval: (interval: RetentionInterval) => M
	onRetry: M
}>

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"]

const dayLabel = (day: string): string => {
	const date = DateTime.toDateUtc(DateTime.makeUnsafe(dayStartMs(day)))
	return `${MONTHS[date.getUTCMonth()] ?? ""} ${date.getUTCDate()}`
}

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

/** The analytics filter rail: Namespace (or the pin's notice), then the services under it. */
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

const TILES = ["Daily active", "Weekly active", "Monthly active", "Stickiness"]

const STICKINESS_HINT =
	"Average daily active users over the last 7 days, as a share of monthly active users. Higher means people come back on more days."

type Tile = Readonly<{
	eyebrow: string
	value: string
	delta: string | undefined
	subline: string
	spark: ReadonlyArray<number> | undefined
	tooltip?: string
}>

const figureTile = (
	eyebrow: string,
	figure: Figure,
	subline: string,
	spark: ReadonlyArray<number>,
): Tile => ({ eyebrow, value: formatNumber(figure.value), delta: changeText(figure), subline, spark })

const stickinessDelta = (stats: ActiveStats): string | undefined => {
	const { value, previous } = stats.stickiness
	if (value === null || previous === null) return undefined
	const points = Num.round(Num.multiply(Num.subtract(value, previous), 100), 0)
	return points === 0 ? "0 pts" : `${points > 0 ? "+" : ""}${points} pts`
}

const tilesOf = (stats: ActiveStats): ReadonlyArray<Tile> => {
	const day = dayLabel(stats.asOf)
	return [
		figureTile("Daily active", stats.daily, `on ${day}, vs a week earlier`, stats.spark.daily),
		figureTile("Weekly active", stats.weekly, `7 days to ${day}, vs the 7 before`, stats.spark.weekly),
		figureTile(
			"Monthly active",
			stats.monthly,
			`28 days to ${day}, vs the 28 before`,
			stats.spark.monthly,
		),
		{
			eyebrow: "Stickiness",
			value: stats.stickiness.value === null ? EMPTY_VALUE : formatPercent(stats.stickiness.value),
			delta: stickinessDelta(stats),
			subline: "daily over monthly actives",
			spark: undefined,
			tooltip: STICKINESS_HINT,
		},
	]
}

const AnalyticsStatRail = <M>(h: Html.H<M>, options: AnalyticsOptions<M>) => {
	const { activity } = options
	if (isLoading(activity))
		return StatRail(h, { columns: 4, isFlush: true, isBusy: true, isOnPageGutter: true }).children(
			Arr.map(TILES, () => StatRailItemSkeleton(h)),
		)
	const stats = isFailed(activity) ? null : activeStats(activity.days, options.throughMs)
	return StatRail(h, { columns: 4, isFlush: true, isOnPageGutter: true }).children(
		stats === null
			? Arr.map(TILES, (eyebrow) =>
					StatRailItem(h, {
						eyebrow,
						value: EMPTY_VALUE,
						subline: isFailed(activity)
							? "couldn't load the counts"
							: "no whole day in this window",
						compact: true,
					}),
				)
			: Arr.map(tilesOf(stats), (tile) =>
					StatRailItem(h, {
						eyebrow: tile.eyebrow,
						eyebrowTooltip: tile.tooltip,
						value: tile.value,
						delta: tile.delta,
						subline: tile.subline,
						spark: tile.spark,
						compact: tile.spark === undefined,
					}),
				),
	)
}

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

/** The chart's box: a skeleton until both the read and the chart runtime are in. */
const Plot = <M>(
	h: Html.H<M>,
	options: AnalyticsOptions<M>,
	skeleton: "line" | "bar",
	isEmpty: (data: UsersActivityData) => boolean,
	chart: (data: UsersActivityData, env: ChartEnv) => View.Content<M>,
): View.Content<M> => {
	const { activity, env } = options
	if (isFailed(activity)) return Quiet(h, "Couldn't load this chart")
	if (isLoading(activity) || env === null) return h.div.class(PLOT).children(ChartSkeleton(h, skeleton))
	if (isEmpty(activity)) return Quiet(h, "Nothing in this window")
	return h.div.class(PLOT).children(chart(activity, env))
}

const ActiveUsersPanel = <M>(h: Html.H<M>, options: AnalyticsOptions<M>) =>
	AnalyticsPanel(
		h,
		{
			title: "Active users",
			description:
				"Identified users with any signal each UTC day, and over the 7 and 28 days ending on it.",
		},
		Plot(
			h,
			options,
			"line",
			(data) => data.days.length === 0,
			(data, env) =>
				AreaChart(h, {
					model: options.charts.active,
					onMessage: (message) => options.onChart("active", message),
					chartId: "users-active",
					data: activeChartRows(data.days),
					theme: env.theme,
					// The chart dashes the day still running at this instant: the last one counted, not today.
					nowMs: options.throughMs,
					timeZone: "UTC",
					mark: "line",
					curveType: "monotone",
					legend: "visible",
					className: "h-full w-full",
				}),
		),
	)

const INTERVAL_OPTIONS = [
	{ value: "day", label: "Day" },
	{ value: "week", label: "Week" },
	{ value: "month", label: "Month" },
] as const

const INTERVAL_NOUN = { day: "day", week: "week", month: "month" } as const satisfies Record<
	RetentionInterval,
	string
>

const neutral = (percent: number): string => `color-mix(in oklch, var(--foreground) ${percent}%, transparent)`

/** Above the line, from it outward: the amber ramp, the newest users the furthest from the canvas. */
const LIFECYCLE_UP: ReadonlyArray<DivergingSeries> = [
	{ key: "retained", name: "Retained", color: "var(--heatmap-amber-2)" },
	{ key: "reactivated", name: "Reactivated", color: "var(--heatmap-amber-3)" },
	{ key: "new", name: "New", color: "var(--heatmap-amber-4)" },
]

/** Under the line, the same three as they left, in greys that step the same way. */
const LIFECYCLE_DOWN: ReadonlyArray<DivergingSeries> = [
	{ key: "churned-retained", name: "Retained churned", color: neutral(18) },
	{ key: "churned-reactivated", name: "Reactivated churned", color: neutral(32) },
	{ key: "churned-new", name: "New churned", color: neutral(48) },
]

const LIFECYCLE_PLOT = "h-80 w-full"

const LatestFigure = <M>(h: Html.H<M>, label: string, value: string) =>
	VStack(h, { gap: "0.5" }).children(
		Typography(h, { size: "2xs", tone: "muted" }).children(label),
		Typography(h, { size: "lg", weight: "medium", numeric: true }).children(value),
	)

const LifecyclePanel = <M>(h: Html.H<M>, options: AnalyticsOptions<M>) => {
	const { lifecycle, lifecycleInterval } = options
	const noun = INTERVAL_NOUN[lifecycleInterval]
	const body = (): View.Content<M> => {
		if (isFailed(lifecycle))
			return ErrorState(h, {
				failure: lifecycle.failure,
				title: "Couldn't load the lifecycle chart",
				onRetry: options.onRetry,
				variant: "inline",
			})
		if (isLoading(lifecycle)) return h.div.class(LIFECYCLE_PLOT).children(ChartSkeleton(h, "bar"))
		const latest = lifecycleLatest(lifecycle, options.throughMs)
		return VStack(h, { gap: "4" }).children(
			latest !== null &&
				HStack(h, {
					align: "end",
					wrap: true,
					className: "gap-x-8 gap-y-3 border-b border-border-subtle pb-4",
				}).children(
					LatestFigure(h, "Active", formatNumber(latest.active)),
					LatestFigure(h, "New", formatNumber(latest.newUsers)),
					LatestFigure(h, "Reactivated", formatNumber(latest.reactivated)),
					LatestFigure(h, "Retained", formatNumber(latest.retained)),
					LatestFigure(h, "Churned", formatNumber(latest.churned)),
					Typography(h, { size: "2xs", tone: "muted", className: "ml-auto pb-0.5" }).children(
						latest.label,
					),
				),
			h.div.class(LIFECYCLE_PLOT).children(
				DivergingBarChart(h, {
					model: options.charts.lifecycle,
					onMessage: (message) => options.onChart("lifecycle", message),
					ariaLabel: `Users gained and lost per ${noun}`,
					columns: lifecycleColumns(lifecycle, options.throughMs),
					up: LIFECYCLE_UP,
					down: LIFECYCLE_DOWN,
					summary: lifecycleSummary,
				}),
			),
		)
	}
	return AnalyticsPanel(
		h,
		{
			title: "Lifecycle",
			description: `Each ${noun}'s active users by what they were the ${noun} before. Under the line, the users active the ${noun} before who did not come back.`,
			action: SegmentedSelect(h, {
				size: "sm",
				ariaLabel: "Lifecycle interval",
				value: lifecycleInterval,
				onChange: options.onLifecycleInterval,
				options: INTERVAL_OPTIONS,
			}),
		},
		body(),
	)
}

const ENGAGEMENT_ROW = "grid grid-cols-[6.5rem_minmax(0,1fr)_3.5rem_3rem] items-center gap-3"

const EngagementPanel = <M>(h: Html.H<M>, options: AnalyticsOptions<M>) => {
	const { activity } = options
	const median = isLoading(activity) || isFailed(activity) ? null : medianActiveDays(activity.engagement)
	const body = (): View.Content<M> => {
		if (isFailed(activity)) return Quiet(h, "Couldn't load the spread")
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

const RetentionPanel = <M>(h: Html.H<M>, options: AnalyticsOptions<M>) => {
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
				`The first ${INTERVAL_NOUN[retention.interval]} after these cohorts has not started yet.`,
				"h-32 w-full",
			)
		return RetentionGrid(h, {
			ariaLabel: `Retention by ${INTERVAL_NOUN[retention.interval]}`,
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
			description: `Users grouped by the ${INTERVAL_NOUN[interval]} they were first seen, and the share active again in each ${INTERVAL_NOUN[interval]} after.`,
			action: SegmentedSelect(h, {
				size: "sm",
				ariaLabel: "Cohort interval",
				value: interval,
				onChange: options.onInterval,
				options: INTERVAL_OPTIONS,
			}),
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
export const UsersAnalyticsBody = <M>(h: Html.H<M>, options: AnalyticsOptions<M>) =>
	VStack(h, { className: "min-w-0" }).children(
		AnalyticsStatRail(h, options),
		SampleNote(h, options.activity),
		isFailed(options.activity)
			? h.div.class("px-(--page-gutter) pt-4").children(
					ErrorState(h, {
						failure: options.activity.failure,
						title: "Couldn't load user activity",
						onRetry: options.onRetry,
					}),
				)
			: false,
		VStack(h, { gap: "4", className: "min-w-0 px-(--page-gutter) py-4" }).children(
			LifecyclePanel(h, options),
			RetentionPanel(h, options),
			Grid(h, { lg: 2, gap: "4" }).children(ActiveUsersPanel(h, options), EngagementPanel(h, options)),
		),
	)
