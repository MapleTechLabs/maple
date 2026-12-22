import { Mount, type View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { shortId } from "@maple/ui/lib/ids"
import { refreshingClass } from "@maple/ui/lib/refreshing"
import { cn } from "@maple/ui/lib/utils"
import { ChartSpec, type FixedMetricRow } from "@maple/views/charts/chart-spec"
import { latencySeries } from "@maple/views/charts/fixed-metric-legend"
import {
	fixedMetricModel,
	hasRequests,
	LATENCY_SERIES,
	throughputLegend,
	throughputPlot,
} from "@maple/views/charts/fixed-metric-series"
import { resolveColor, type ThemeColors } from "@maple/views/charts/theme-colors"
import { chartFrameClass } from "@maple/views/kit/ChartFrame"
import { ChartEmpty } from "@maple/views/kit/ChartState"
import { ChartSkeleton, type ChartSkeletonVariant } from "@maple/views/kit/ChartSkeleton"
import * as Chart from "@maple/views/kit/charts/Chart"
import { FixedMetricChart } from "@maple/views/kit/charts/FixedMetricChart"
import {
	LINKED_CURSOR_STYLE,
	LINKED_ZOOM_CLASS,
	type LinkedCursorMessage,
	LinkedCursorOverlay,
	MountLinkedZoom,
} from "@maple/views/kit/charts/LinkedCursor"
import { HoverCard, type HoverCardParts, HoverCardPortal } from "@maple/views/kit/HoverCard"
import { Skeleton } from "@maple/views/kit/Skeleton"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { styleText } from "@maple/views/kit/style-text"
import { TruncatedText } from "@maple/views/kit/TruncatedText"
import { Typography } from "@maple/views/kit/Typography"
import { Number as Num, Array as Arr, Option, Record as Rec } from "effect"
import * as AsyncData from "@maple/views/data/async-data"
import { firstLine, isResolvableSha } from "./commit-card"
import { MARKER_CARD_COMMITS } from "./service-metrics/marker-card"
import {
	type LabelGroup,
	type MarkerCommit,
	type MarkerAttempt,
	markerCount,
} from "./service-metrics/marker-layout"
import { type commitMarkers, type MarkerLayout, markerLayout } from "./service-metrics/markers"
import type { CommitData } from "./service-metrics/points"
import { CommitAvatar } from "./CommitCard"
import { RelativeTime } from "./RelativeTime"
import { WidgetShell } from "./WidgetShell"

// The four golden-signal cards (Effect UI), as `page/kit/service-metrics/grid`, with the commit
// markers over each chart (`markers-view`) and the card a marker opens on hover (`marker-card`).
// Each chart's markers own their hover card; the Foldkit page shared one card across charts.

export const CHART_TOKENS = [
	"--chart-throughput",
	"--chart-error",
	"--chart-apdex",
	"--chart-p99",
	"--chart-p95",
	"--chart-p50",
	"--border",
	"--background",
]

const Y_AXIS_WIDTH = 72

type Kind = "Latency" | "Throughput" | "Apdex" | "ErrorRate"

type ChartConfig = Readonly<{
	id: string
	kind: Kind
	title: string
	ariaLabel: string
	skeleton: ChartSkeletonVariant
	gradientPrefix: string
	titleHint?: { text: string; href: string }
}>

const CHARTS: ReadonlyArray<ChartConfig> = [
	{
		id: "latency",
		kind: "Latency",
		title: "Latency",
		ariaLabel: "Latency percentiles",
		skeleton: "line",
		gradientPrefix: "latency",
	},
	{
		id: "throughput",
		kind: "Throughput",
		title: "Throughput",
		ariaLabel: "Throughput",
		skeleton: "area",
		gradientPrefix: "throughput",
	},
	{
		id: "apdex",
		kind: "Apdex",
		title: "Apdex",
		ariaLabel: "Apdex score",
		skeleton: "area",
		gradientPrefix: "apdex",
		titleHint: {
			text: "The share of requests that were fast enough to keep a user happy, scored from 0 to 1 against a 500ms target. Slow and failed requests pull it down.",
			href: "https://maple.dev/docs/alerting/apdex-alerts",
		},
	},
	{
		id: "error-rate",
		kind: "ErrorRate",
		title: "Error rate",
		ariaLabel: "Error rate",
		skeleton: "area",
		gradientPrefix: "errorRate",
	},
]

const colorsOf = (kind: Kind, theme: ThemeColors): Readonly<Record<string, string>> => {
	const chrome = {
		border: resolveColor(theme, "--border"),
		background: resolveColor(theme, "--background"),
	}
	switch (kind) {
		case "Latency":
			return {
				...chrome,
				...Rec.fromEntries(
					Arr.map(LATENCY_SERIES, (entry) => [entry.key, resolveColor(theme, entry.token)]),
				),
			}
		case "Throughput":
			return {
				...chrome,
				throughput: resolveColor(theme, "--chart-throughput"),
				error: resolveColor(theme, "--chart-error"),
			}
		case "Apdex":
			return { ...chrome, apdexScore: resolveColor(theme, "--chart-apdex") }
		case "ErrorRate":
			return { ...chrome, errorRate: resolveColor(theme, "--chart-error") }
	}
}

export type GridContext = Readonly<{ theme: ThemeColors; timeZone: string; nowMs: number }>

const specOf = (chart: ChartConfig, rows: ReadonlyArray<FixedMetricRow>, context: GridContext) =>
	ChartSpec.FixedMetric({
		chart: chart.kind,
		marginLeft: Y_AXIS_WIDTH,
		rows,
		colors: colorsOf(chart.kind, context.theme),
		perSecond: chart.kind === "Throughput",
		timeZone: context.timeZone,
		nowMs: context.nowMs,
		gradientPrefix: chart.gradientPrefix,
		showTooltip: true,
	})

/** Every card's legend sits in its header: only latency and throughput have one. */
const headerChips = (chart: ChartConfig, rows: ReadonlyArray<FixedMetricRow>, context: GridContext) =>
	chart.kind === "Latency"
		? latencySeries(context.theme)
		: chart.kind !== "Throughput"
			? []
			: throughputLegend(
					throughputPlot(fixedMetricModel(rows, context.timeZone, context.nowMs), true),
					{
						throughput: resolveColor(context.theme, "--chart-throughput"),
						error: resolveColor(context.theme, "--chart-error"),
					},
				)

// MARKER CARD

/** What the markers need to open their card: the resolved commits and the clock. */
export type MarkerCardData = Readonly<{
	commits: Readonly<Record<string, CommitData>>
	clock: Readonly<{ nowMs: number; timeZone: string }>
}>

const CommitRow = <M>(h: Html.H<M>, card: MarkerCardData, commit: MarkerCommit) => {
	const data = card.commits[commit.sha]
	const sha = isResolvableSha(commit.sha) ? shortId(commit.sha, "sha") : commit.sha
	const shaText = Typography(h, { size: "2xs", tone: "muted", mono: true, className: "shrink-0" }).children(
		sha,
	)
	if (data === undefined || !AsyncData.isSuccess(data)) {
		const isLoading = data !== undefined && AsyncData.isLoading(data)
		return HStack(h, { gap: "2.5", className: "px-3 py-2" }).children(
			isLoading
				? Skeleton(h, { className: "size-5 shrink-0 rounded-full" })
				: CommitAvatar(h, null, "?"),
			isLoading
				? Skeleton(h, { className: "h-3 flex-1" })
				: Typography(h, { size: "xs", tone: "muted", className: "flex-1" }).children(
						"Commit details unavailable",
					),
			shaText,
		)
	}
	const detail = data.data
	const author = detail.authorLogin ?? detail.authorName ?? "Unknown author"
	return HStack(h, { gap: "2.5", align: "start", className: "px-3 py-2" }).children(
		CommitAvatar(h, detail.authorAvatarUrl, author),
		VStack(h, { gap: "0.5", shrink: true, grow: true }).children(
			Typography(h, { size: "xs", weight: "medium", truncate: true }).children(
				firstLine(detail.message),
			),
			HStack(h, { gap: "1", shrink: true }).children(
				Typography(h, { size: "2xs", tone: "muted", truncate: true }).children(author),
				Typography(h, { size: "2xs", tone: "faint" }).children("·"),
				RelativeTime(h, {
					value: detail.committedAt,
					...card.clock,
					variant: "short",
					className: "shrink-0 text-2xs text-muted-foreground",
				}),
			),
		),
		shaText,
	)
}

/** The card's body for one marker group: a header, one row per commit, and the overflow count. */
export const MarkerCardBody = <M>(
	h: Html.H<M>,
	card: MarkerCardData,
	commits: ReadonlyArray<MarkerCommit>,
	attempts: ReadonlyArray<MarkerAttempt> = [],
) => {
	const shown = commits.slice(0, MARKER_CARD_COMMITS)
	const hidden = Num.subtract(commits.length, shown.length)
	const count = commits.length
	const recorded =
		attempts.length === 0
			? []
			: [
					Typography(h, {
						size: "2xs",
						tone: "muted",
						as: "div",
						className: "border-b border-border-subtle px-3 py-2",
					}).children("Recorded deployments"),
					VStack(h, { gap: "2", className: "max-h-48 overflow-auto px-3 py-2" }).children(
						...Arr.map(attempts, (d) =>
							VStack(h, { gap: "0.5" })
								.key(d.id)
								.children(
									HStack(h, { gap: "2", justify: "between" }).children(
										Typography(h, {
											size: "xs",
											weight: "medium",
											truncate: true,
										}).children(`${d.stack}/${d.stage}`),
										Typography(h, {
											size: "xs",
											tone: d.outcome === "failed" ? "destructive" : "foreground",
										}).children(d.outcome),
									),
									HStack(h, { gap: "2" }).children(
										RelativeTime(h, {
											value: d.at,
											...card.clock,
											variant: "short",
											className: "text-2xs text-muted-foreground",
										}),
										d.release
											? Typography(h, {
													size: "2xs",
													tone: "muted",
													mono: true,
													truncate: true,
												})
													.attr("title", d.release)
													.children(
														isResolvableSha(d.release)
															? shortId(d.release, "sha")
															: d.release,
													)
											: null,
									),
								),
						),
					),
				]
	if (count === 0) return recorded
	return [
		...recorded,
		Typography(h, {
			size: "2xs",
			tone: "muted",
			as: "div",
			className: "border-b border-border-subtle px-3 py-2",
		}).children(
			count === 1 ? "1 revision first seen in traffic" : count + " revisions first seen in traffic",
		),
		VStack(h, { className: "py-1" }).children(Arr.map(shown, (commit) => CommitRow(h, card, commit))),
		hidden > 0 &&
			Typography(h, {
				size: "2xs",
				tone: "muted",
				as: "div",
				className: "border-t border-border-subtle px-3 py-2",
			}).children(`+${hidden} more`),
	]
}

// MARKERS OVERLAY

const LABEL_HEIGHT = 18
const LABEL_GAP = 4
const DASH_HIT = 5

const px = (value: number) => `${value}px`

/** A commit's tone on the chart: a flagged deploy's marker draws in it, the rest stay quiet. */
export type MarkerTone = (sha: string) => "crit" | "warn" | undefined

/** What an overlay draws: both, or only the dashes (each stacked chart) or the labels (a lane above). */
export type MarkerPart = "all" | "dashes" | "labels"

const DASH_TONE = { crit: "border-severity-error opacity-80", warn: "border-severity-warn opacity-80" }
const LABEL_TONE = { crit: "border-severity-error-a3", warn: "border-severity-warn-a3" }

const groupTone = (group: LabelGroup, toneOf: MarkerTone | undefined): "crit" | "warn" | undefined => {
	if (Arr.some(group.attempts, (d) => d.outcome === "failed")) return "crit"
	if (toneOf === undefined) return undefined
	const tones = Arr.map(group.commits, (commit) => toneOf(commit.sha))
	return tones.includes("crit") ? "crit" : tones.includes("warn") ? "warn" : undefined
}

const labelTriggerId = (scope: string, groupIndex: number) => `${scope}-marker-${groupIndex}-label`
const dashTriggerId = (scope: string, groupIndex: number, dashIndex: number) =>
	`${scope}-marker-${groupIndex}-dash-${dashIndex}`

type CardTarget = Parameters<HoverCardParts["trigger"]>[0]

/** Makes a marker part the card's trigger under its id. */
type Trigger = <B extends CardTarget>(builder: B, triggerElementId: string) => B

type GroupInput = Readonly<{
	layout: MarkerLayout
	labelGap: number
	plot: Chart.PlotGeometry
	scope: string
	group: LabelGroup
	groupIndex: number
	trigger: Trigger | undefined
	tone: "crit" | "warn" | undefined
	part: MarkerPart
}>

const GroupParts = <M>(h: Html.H<M>, input: GroupInput) => {
	const { layout, plot, group, tone, trigger, labelGap, part } = input
	const hasCard = trigger !== undefined
	const labelTop = Num.subtract(Num.subtract(plot.y, LABEL_HEIGHT), labelGap)
	const reachesLabel = layout.labeled && part === "all"
	const dashTop = reachesLabel ? Num.subtract(plot.y, labelGap) : plot.y
	const dashHeight = reachesLabel ? Num.ReducerMax.combine(Num.sum(plot.height, labelGap), 0) : plot.height
	const badge = Num.decrement(markerCount(group))
	const dashes = Arr.map(group.dashXs, (x, index) => {
		const dash = h.div.key(`${group.key}-dash-${index}`).attrs({
			"data-commit-marker-dash": "",
			class: cn("group/dash pointer-events-auto", hasCard && !layout.labeled && "cursor-pointer"),
			style: styleText({
				position: "absolute",
				left: px(Num.subtract(x, DASH_HIT)),
				top: px(dashTop),
				width: px(Num.multiply(DASH_HIT, 2)),
				height: px(dashHeight),
				display: "flex",
				"justify-content": "center",
			}),
		})
		return (
			trigger !== undefined && !layout.labeled
				? trigger(dash, dashTriggerId(input.scope, input.groupIndex, index))
				: dash
		).children(
			h.div.class(
				cn(
					"h-full w-0 border-l border-dashed",
					tone === undefined ? "border-muted-foreground opacity-40" : DASH_TONE[tone],
					hasCard && "group-hover/dash:opacity-100 group-data-[popup-open]/dash:opacity-100",
				),
			),
		)
	})
	const labelBase = h.div.key(`${group.key}-label`).attrs({
		"data-commit-marker-label": "",
		title: hasCard ? undefined : group.label,
		style: styleText({
			position: "absolute",
			left: px(group.boxLeft),
			top: px(labelTop),
			width: px(group.boxWidth),
			height: px(LABEL_HEIGHT),
		}),
		class: cn(
			"pointer-events-auto flex cursor-pointer items-center justify-center gap-1 rounded-sm border px-1.5 font-mono text-2xs leading-none backdrop-blur-sm",
			tone === undefined ? "border-border-subtle" : LABEL_TONE[tone],
			"bg-surface-float text-muted-foreground hover:text-popover-foreground active:text-popover-foreground",
			"data-[popup-open]:border-border data-[popup-open]:text-popover-foreground",
		),
	})
	const label = (
		trigger === undefined ? labelBase : trigger(labelBase, labelTriggerId(input.scope, input.groupIndex))
	).children(
		TruncatedText(h, { text: group.label }),
		badge > 0 &&
			h.span
				.class(
					cn(
						"shrink-0 rounded-xs px-1 text-3xs tabular-nums",
						"bg-surface-strong text-muted-foreground",
					),
				)
				.children(`+${Num.ReducerMin.combine(badge, 99)}`),
	)
	return [...(part === "labels" ? [] : dashes), ...(layout.labeled && part !== "dashes" ? [label] : [])]
}

export type MarkersOverlayOptions = Readonly<{
	layout: MarkerLayout
	plot: Chart.PlotGeometry
	/** The overlay's scope: its trigger ids and its card's id. */
	scope: string
	/** Lifts the labels clear of the plot, into a gutter the chart reserves above it. */
	labelGap?: number | undefined
	/** The resolved commits: with them, a hovered marker opens its card. */
	card?: MarkerCardData | undefined
	toneOf?: MarkerTone | undefined
	/** Only the dashes or only the labels, for charts stacked on one time axis (labels once, above). */
	part?: MarkerPart | undefined
}>

/** Commit markers over a chart; with a `card`, hovering a label (or a dash on a dense chart) opens it. */
export const MarkersOverlay = <M>(h: Html.H<M>, options: MarkersOverlayOptions) => {
	const { layout, plot, scope } = options
	const part = options.part ?? "all"
	if (layout.groups.length === 0) return null
	const overlay = (trigger: Trigger | undefined, portal: View.Content<M> | null) =>
		h.div
			.attrs({ "data-commit-markers": "", class: cn("absolute inset-0", "pointer-events-none") })
			.children(
				Arr.flatMap(layout.groups, (group, groupIndex) =>
					GroupParts(h, {
						layout,
						labelGap: options.labelGap ?? LABEL_GAP,
						plot,
						scope,
						group,
						groupIndex,
						trigger,
						tone: groupTone(group, options.toneOf),
						part,
					}),
				),
				portal,
			)
	const card = options.card
	if (card === undefined) return overlay(undefined, null)
	// Labels open the card when they are drawn; a dense chart's dashes open it instead.
	const opens = layout.labeled ? part !== "dashes" : part !== "labels"
	const groupOf = new Map<string, LabelGroup>(
		Arr.flatMap(layout.groups, (group, index): ReadonlyArray<readonly [string, LabelGroup]> =>
			!opens
				? []
				: layout.labeled
					? [[labelTriggerId(scope, index), group]]
					: Arr.map(group.dashXs, (_, dash) => [dashTriggerId(scope, index, dash), group] as const),
		),
	)
	return HoverCard(h, {
		key: `${scope}-marker-card`,
		props: {
			id: `${scope}-marker-card`,
			openDelayMs: 300,
			side: "bottom",
			align: "center",
			sideOffset: 6,
		},
		view: (hoverCard) => {
			const group = groupOf.get(hoverCard.triggerId)
			const trigger: Trigger = (builder, triggerElementId) =>
				hoverCard.trigger(builder, triggerElementId)
			return overlay(
				trigger,
				group === undefined
					? null
					: (HoverCardPortal(h, hoverCard, "w-80 p-0")?.children(
							MarkerCardBody(h, card, group.commits, group.attempts),
						) ?? null),
			)
		},
	})
}

export type MarkerLayerOptions = Omit<MarkersOverlayOptions, "layout" | "plot"> &
	Readonly<{
		markers: ReturnType<typeof commitMarkers>
		/** `Chart.Model.plot` of a chart drawn with `reportPlot`. */
		plot: Option.Option<Chart.PlotGeometry>
	}>

/**
 * The deploy marker layer of any time chart that reports its plot: the service charts, the API
 * tab and the dashboard tiles draw it beside the chart, in a box the chart fills.
 */
export const MarkerLayer = <M>(h: Html.H<M>, options: MarkerLayerOptions) => {
	const { markers, plot: maybePlot, ...rest } = options
	return markers.length === 0
		? null
		: Option.match(maybePlot, {
				onNone: () => null,
				onSome: (plot) =>
					MarkersOverlay<M>(h, { ...rest, layout: markerLayout(markers, plot), plot }),
			})
}

/**
 * A chart and the layers drawn over its plot (deploy markers, exemplar dots): the box the chart
 * fills, so a layer placed by the chart's plot geometry lines up as is.
 */
export const PlotLayers = <M>(
	h: Html.H<M>,
	chart: View.Content<M>,
	layers: ReadonlyArray<View.Content<M> | null>,
) => h.div.class("relative h-full min-h-0 w-full").children(chart, layers)

// GRID

export type GridState = Readonly<{
	/** No overview yet, or the chart runtime and theme are still loading. */
	isLoading: boolean
	isWaiting: boolean
	context: GridContext | null
}>

export type GridInput<M> = Readonly<{
	charts: Readonly<Record<string, Chart.Model>>
	rows: ReadonlyArray<FixedMetricRow>
	markers: ReturnType<typeof commitMarkers>
	/** The resolved commits and clock; without them the markers draw idle. */
	markerCard?: MarkerCardData | undefined
	/** A commit's verdict tone: a flagged deploy's marker draws in it. */
	markerTone?: MarkerTone | undefined
	onChart: (chartId: string, message: Chart.Message) => M
	onLinkedCursor: (message: LinkedCursorMessage) => M
}>

const EMPTY_CHART = Chart.init()

const ChartBody = <M>(h: Html.H<M>, input: GridInput<M>, chart: ChartConfig, context: GridContext) => {
	const chartModel = input.charts[chart.id] ?? EMPTY_CHART
	const overlay = MarkerLayer<M>(h, {
		markers: input.markers,
		plot: chartModel.plot,
		scope: `markers-${chart.id}`,
		card: input.markerCard,
		toneOf: input.markerTone,
	})
	return PlotLayers(
		h,
		FixedMetricChart(h, {
			model: chartModel,
			onMessage: (message) => input.onChart(chart.id, message),
			chartId: chart.id,
			ariaLabel: chart.ariaLabel,
			spec: specOf(chart, input.rows, context),
			className: chartFrameClass("fill"),
			reportPlot: true,
		}),
		// Beside the chart, not its `overlay`: the plot box fills this wrapper, so the geometry lines up.
		[overlay, LinkedCursorOverlay(h, chart.id)],
	)
}

/** The four cards in a 2-column grid, the hover cursor linked across them. */
export const ServiceMetricsGrid = <M>(
	h: Html.H<M>,
	input: GridInput<M>,
	state: GridState,
	timeZone: string,
) => {
	const hasOverlay = input.markers.length > 0
	const isQuiet = !hasRequests(input.rows)
	return h.div
		.attrs({
			"data-metrics-grid": "",
			"aria-busy": state.isWaiting ? "true" : undefined,
			class: cn(
				"grid grid-cols-1 md:grid-cols-2 gap-3",
				refreshingClass(state.isWaiting),
				LINKED_ZOOM_CLASS,
			),
			style: styleText(LINKED_CURSOR_STYLE),
		})
		.onMount(MountLinkedZoom({ timeZone }).pipe(Mount.map(input.onLinkedCursor)))
		.children(
			Arr.map(CHARTS, (chart) => {
				const context = state.context
				const isReady = !state.isLoading && context !== null
				const isChart = isReady && !isQuiet
				return h.div
					.key(chart.id)
					.attrs({ "data-linked-cursor-chart": chart.id, class: "h-[240px] md:h-[280px]" })
					.children(
						WidgetShell(
							h,
							{
								title: chart.title,
								titleHint: chart.titleHint,
								legend: isChart ? headerChips(chart, input.rows, context) : [],
								contentClassName: hasOverlay
									? "flex-1 min-h-0 p-2 overflow-visible"
									: undefined,
							},
							isChart
								? ChartBody(h, input, chart, context)
								: isReady
									? ChartEmpty(h, {}, ["No requests in this window"])
									: ChartSkeleton(h, chart.skeleton),
						),
					)
			}),
		)
}
