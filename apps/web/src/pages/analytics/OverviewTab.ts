import { countryLabel, isGoogleSearchHost, languageLabel, referrerLabel, utmLabel } from "./model/labels"
import {
	ANALYTICS_METRICS,
	type AnalyticsMetricDescriptor,
	type AnalyticsMetricSource,
	findMetric,
	isMetricAvailable,
	metricDelta,
} from "@maple/views/lib/analytics-metrics"
import { EMPTY_VALUE, formatNumber, formatPercent, pluralize } from "@maple/ui/lib/format"
import { FUNNEL_POPULATION_FILTER_FIELDS } from "@maple/query-model"
import { Number as Num, Option, Array as Arr, Struct } from "effect"
import * as AsyncData from "@maple/views/data/async-data"
import { AppRoute, hrefOf } from "../../route"
import { isSameFailure, type LoadFailure } from "@maple/views/data/load-failure"
import { DocsLink } from "@maple/views/kit/DocsLink"
import { docsUrl } from "../../kit/docs"
import { ChartCard } from "../../kit/ChartCard"
import { METRIC_TILE, MetricGrid, StatRailItem, StatRailItemSkeleton } from "../../kit/StatRail"
import { AnalyticsMessage as Message } from "./messages"
import type { Summary } from "./rows"
import type { Model } from "./Parts"
import { BREAKDOWN_LIMIT, EVENTS_LIMIT, filtersOf, PAGES_LIMIT, searchSiteOf } from "./reads"
import { type BreakdownCard, breakdownPanel, unreadRows } from "./Breakdown"
import { TrafficChart } from "./TrafficChart"
import { favicon } from "./RowIcons"
import { stripClass } from "@maple/views/kit/rule.helpers"
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { SectionHeading } from "@/kit/SectionHeading"
import { ChartLoading } from "@maple/views/kit/ChartState"
import { Delta } from "@maple/views/kit/Delta"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { Icon } from "@maple/views/kit/Icon"
import { ListRow } from "@maple/views/kit/ListRow"
import { Panel, PanelHeader } from "@maple/views/kit/Panel"
import { DividedList } from "@maple/views/kit/Rule"
import { Skeleton } from "@maple/views/kit/Skeleton"
import { HStack } from "@maple/views/kit/Stack"
import { TextLink } from "@maple/views/kit/TextLink"
import { Timestamp } from "@maple/views/kit/Timestamp"
import { TruncatedId } from "@maple/views/kit/TruncatedId"
import { Typography } from "@maple/views/kit/Typography"

type H = Html.H<Message>

const dataOf = <A>(slot: { readonly data: AsyncData.AsyncData<A, unknown> }): A | undefined =>
	Option.getOrUndefined(AsyncData.getData(slot.data))

/** Shown once bots are at least 5% of the window's sessions. */
const botNotice = (h: H, mix: Summary, traffic: string | undefined) => {
	if (mix.botShare === null || mix.botShare < 0.05) return null
	const excluded =
		traffic === "bots"
			? "the only sessions counted below"
			: traffic === "all"
				? "counted in every number below"
				: "excluded from every number below"
	// The notice's type rides on a `contents` Typography, so the panel keeps its layout classes only.
	return Panel(h, { className: "flex-row flex-wrap items-center gap-x-2 gap-y-1 px-3 py-2" }).children(
		Typography(h, { size: "sm", tone: "muted", className: "contents" }).children(
			Icon(h, "FaceRobotIcon", { size: 14, className: "shrink-0 text-muted-foreground" }),
			Typography(h, { tone: "foreground" }).children(
				formatPercent(mix.botShare),
				" of recorded sessions are bots",
			),
			h.span(
				formatNumber(mix.botSessions),
				" of ",
				formatNumber(mix.sessions),
				` sessions came from crawlers or automated browsers, and are ${excluded}. Change that under Traffic in the sidebar.`,
			),
		),
	)
}

/** The read a metric's series comes from; a page views metric's headline is summed from it too. */
const seriesOf = (
	model: Model,
	metric: AnalyticsMetricDescriptor,
): AsyncData.AsyncData<ReadonlyArray<unknown>, LoadFailure> =>
	metric.isFromPageviews === true ? model.pageviews.data : model.timeseries.data

const isOut = (data: AsyncData.AsyncData<unknown, unknown>) =>
	!AsyncData.hasData(data) && !AsyncData.isFailure(data)

const metricStrip = (
	h: H,
	model: Model,
	source: AnalyticsMetricSource,
	previous: AnalyticsMetricSource | undefined,
	selected: string,
) =>
	MetricGrid(h, {}).children(
		Arr.map(ANALYTICS_METRICS, (metric) => {
			// The strip draws once the summary is in, so only the other read can still be out.
			const headline = metric.isFromPageviews === true ? model.pageviews.data : null
			if (headline !== null && isOut(headline)) return StatRailItemSkeleton(h, METRIC_TILE.className)
			const isFailed = headline !== null && AsyncData.isFailure(headline)
			const isAvailable = !isFailed && isMetricAvailable(metric, source)
			const value = metric.value(source)
			const change = isAvailable ? metricDelta(metric, source, previous) : null
			return StatRailItem(h, {
				eyebrow: metric.label,
				value: isAvailable && value !== null ? metric.format(value) : EMPTY_VALUE,
				spark: isAvailable ? Arr.map(metric.series(source), (point) => point.value) : undefined,
				delta:
					change === null
						? undefined
						: Delta(h, {
								ratio: change,
								...Option.match(Option.fromUndefinedOr(metric.invertDelta), {
									onNone: () => undefined,
									onSome: (invertDelta) => ({ invert: invertDelta }),
								}),
							}),
				subline: isFailed ? "Couldn't load" : isAvailable ? metric.subline(source) : "No visitor ids",
				isSelected: metric.key === selected,
				// A failed metric can still be picked: its chart holds the Try again.
				isDisabled: !isAvailable && !isFailed,
				onSelect: Message.PickedMetric({ metric: metric.key }),
				...METRIC_TILE,
			})
		}),
	)

/** The selected metric's companion, when it reports something. */
const pairedCompanion = (metric: AnalyticsMetricDescriptor, source: AnalyticsMetricSource) => {
	if (metric.companion === undefined) return undefined
	const companion = findMetric(metric.companion)
	return isMetricAvailable(companion, source) ? companion : undefined
}

/** The selected metric's chart, once its series and its companion's have answered. */
const trendChart = (
	h: H,
	model: Model,
	metric: AnalyticsMetricDescriptor,
	source: AnalyticsMetricSource,
	view: Readonly<{ timeZone: string; isNarrow: boolean }>,
) => {
	const companion = pairedCompanion(metric, source)
	const isCompanionOut = companion !== undefined && isOut(seriesOf(model, companion))
	const loading = () => ChartLoading(h, { variant: "area", height: 224 })
	return AsyncData.matchData(seriesOf(model, metric), {
		onEmpty: loading,
		onFailure: (failure) =>
			ChartCard(h, { title: metric.label }, [
				ErrorState(h, {
					failure,
					variant: "row",
					title: "Couldn't load the trend",
					onRetry: Message.ClickedRetryTrend(),
				}),
			]),
		onData: () =>
			isCompanionOut
				? loading()
				: model.themeColors === null
					? null
					: TrafficChart(
							h,
							model.chart,
							{
								metricKey: metric.key,
								companionKey:
									companion !== undefined && AsyncData.hasData(seriesOf(model, companion))
										? companion.key
										: undefined,
								source,
								theme: model.themeColors,
								...view,
							},
							(message) => Message.GotChartMessage({ message }),
						),
	})
}

const summarySection = (
	h: H,
	model: Model,
	timeZone: string,
	isNarrow: boolean,
): ReadonlyArray<View.Content<Message>> =>
	AsyncData.matchData(model.summary.data, {
		onEmpty: () => [
			MetricGrid(h, { isBusy: true }).children(
				Arr.map(ANALYTICS_METRICS, () => StatRailItemSkeleton(h, METRIC_TILE.className)),
			),
			ChartLoading(h, { variant: "area", height: 224 }),
		],
		onFailure: (failure) => [
			ErrorState(h, {
				failure,
				title: "Couldn't load analytics summary",
				onRetry: Message.ClickedRetrySummary(),
			}),
		],
		onData: (summary) => {
			const source: AnalyticsMetricSource = {
				summary,
				timeseries: dataOf(model.timeseries) ?? [],
				pageviews: dataOf(model.pageviews) ?? [],
			}
			const previousSummary = dataOf(model.previousSummary)
			const previous: AnalyticsMetricSource | undefined = Option.getOrUndefined(
				Option.map(Option.fromUndefinedOr(previousSummary), (previousSummary) => ({
					summary: previousSummary,
					timeseries: [],
					pageviews: dataOf(model.previousPageviews) ?? [],
				})),
			)
			const picked = Option.filter(
				model.pickedMetric === null
					? Option.none()
					: Arr.findFirst(ANALYTICS_METRICS, (m) => m.key === model.pickedMetric),
				(candidate) => isMetricAvailable(candidate, source),
			)
			const metric = Option.getOrElse(
				Option.orElse(picked, () =>
					Arr.findFirst(ANALYTICS_METRICS, (candidate) => isMetricAvailable(candidate, source)),
				),
				() => findMetric("visitors"),
			)
			const mix = dataOf(model.mix) ?? (model.mixIsSummary ? summary : undefined)
			const notice = mix === undefined ? null : botNotice(h, mix, filtersOf(model.search).traffic)
			return [
				...(notice === null ? [] : [notice]),
				metricStrip(h, model, source, previous, metric.key),
				...Arr.fromNullishOr(trendChart(h, model, metric, source, { timeZone, isNarrow })),
			]
		},
	})

/**
 * Under the referrers, once the Search Console status is in: how many sessions Google's search
 * sent, and the way to what they searched (the Search tab, which also holds the connect step).
 */
const googleSearchNote = (model: Model, referrers: ReadonlyArray<{ name: string; count: number }>) => {
	const status = dataOf(model.searchStatus)
	const sessions = Arr.reduce(referrers, 0, (sum, row) =>
		isGoogleSearchHost(row.name) ? Num.sum(sum, row.count) : sum,
	)
	if (status === undefined || sessions === 0) return undefined
	const isImported = searchSiteOf(model.search, status) !== undefined
	return (h: H) =>
		HStack(h, {
			justify: "between",
			wrap: true,
			className: stripClass("row", "gap-x-3 gap-y-1 text-2xs text-muted-foreground"),
		}).children(
			HStack(h, { gap: "2", as: "span" }).children(
				Icon(h, "GoogleIcon", { size: 12, className: "shrink-0" }),
				`${formatNumber(sessions)} ${pluralize(sessions, "session")} from Google Search`,
			),
			TextLink(h, {
				href: hrefOf(AppRoute.Analytics({ search: { ...model.search, tab: "search" } })),
			}).children(
				isImported ? "See what they searched" : "Connect Search Console",
				Icon(h, "ArrowRightIcon", { size: 12 }),
			),
		)
}

/**
 * The overview's cards, built from the page's data (the dialog reads the same list). The events
 * card links to Product analytics.
 */
export const overviewCards = (model: Model): ReadonlyArray<BreakdownCard & { readonly isWide?: boolean }> => {
	const breakdowns = dataOf(model.breakdowns)
	if (breakdowns === undefined) return []
	const pages = dataOf(model.pages) ?? []
	const isMultiSite = new Set(Arr.map(pages, (page) => page.host)).size > 1
	const events = dataOf(model.events) ?? []
	const eventsCard: BreakdownCard & { readonly isWide?: boolean } = {
		id: "events",
		isWide: true,
		dimensions: [
			{
				tab: "Events",
				limit: EVENTS_LIMIT,
				unread: unreadRows(model.events, Message.ClickedRetryEvents()),
				rows: Arr.map(events, (event) => ({
					name: event.name,
					count: event.sessions,
					views: event.events,
				})),
				filterKey: "eventName",
				noun: "event",
				nounPlural: "events",
				viewsLabel: "Events",
				emptyMessage: (h: H) => [
					'No custom events in this window. Send one with track("name", props) from the browser SDK.',
					HStack(h, {
						align: "stretch",
						justify: "center",
						as: "span",
						className: "mt-2",
					}).children(DocsLink(h, docsUrl("productEventsApi"))),
				],
			},
		],
	}
	const funnelsLink = {
		label: "Funnels and paths",
		href: hrefOf(
			AppRoute.ProductAnalytics({
				search: {
					startTime: model.search.startTime,
					endTime: model.search.endTime,
					timePreset: model.search.timePreset,
					...Struct.pick(filtersOf(model.search), FUNNEL_POPULATION_FILTER_FIELDS),
				},
			}),
		),
	}
	return [
		{
			id: "acquisition",
			dimensions: [
				{
					tab: "Referrers",
					rows: breakdowns.referrerHosts,
					limit: BREAKDOWN_LIMIT,
					filterKey: "referrerHost",
					noun: "referrer",
					nounPlural: "referrers",
					formatValue: referrerLabel,
					note: googleSearchNote(model, breakdowns.referrerHosts),
				},
				{
					tab: "UTM source",
					rows: breakdowns.utmSources,
					limit: BREAKDOWN_LIMIT,
					filterKey: "utmSource",
					noun: "source",
					nounPlural: "sources",
					formatValue: utmLabel,
				},
				{
					tab: "Medium",
					rows: breakdowns.utmMediums,
					limit: BREAKDOWN_LIMIT,
					filterKey: "utmMedium",
					noun: "medium",
					nounPlural: "mediums",
					formatValue: utmLabel,
				},
				{
					tab: "Campaign",
					rows: breakdowns.utmCampaigns,
					limit: BREAKDOWN_LIMIT,
					filterKey: "utmCampaign",
					noun: "campaign",
					nounPlural: "campaigns",
					formatValue: utmLabel,
				},
			],
		},
		{
			id: "content",
			dimensions: [
				{
					tab: "Pages",
					limit: PAGES_LIMIT,
					unread: unreadRows(model.pages, Message.ClickedRetryPages()),
					rows: Arr.map(pages, (page) => ({
						name: page.pagePath,
						count: page.sessions,
						views: page.pageViews,
						secondary: page.host,
						...(isMultiSite && { host: page.host }),
					})),
					filterKey: "pagePath",
					noun: "page",
					nounPlural: "pages",
					...(isMultiSite && {
						renderIcon: (h: H, row: { readonly secondary?: string }) =>
							favicon(h, model, row.secondary ?? ""),
					}),
					emptyMessage: (h: H) => [
						"No page views in this window",
						HStack(h, {
							align: "stretch",
							justify: "center",
							as: "span",
							className: "mt-2",
						}).children(DocsLink(h, docsUrl("webAnalytics"))),
					],
				},
				{
					tab: "Entries",
					rows: breakdowns.entryPaths,
					limit: BREAKDOWN_LIMIT,
					filterKey: "pagePath",
					noun: "entry page",
					nounPlural: "entry pages",
				},
				{
					tab: "Exits",
					rows: breakdowns.exitPaths,
					limit: BREAKDOWN_LIMIT,
					filterKey: "pagePath",
					noun: "exit page",
					nounPlural: "exit pages",
				},
			],
		},
		{
			id: "technology",
			dimensions: [
				{
					tab: "Devices",
					rows: breakdowns.deviceTypes,
					limit: BREAKDOWN_LIMIT,
					filterKey: "deviceType",
					noun: "device",
					nounPlural: "devices",
				},
				{
					tab: "Browsers",
					rows: breakdowns.browsers,
					limit: BREAKDOWN_LIMIT,
					filterKey: "browserName",
					noun: "browser",
					nounPlural: "browsers",
				},
				{
					tab: "OS",
					rows: breakdowns.operatingSystems,
					limit: BREAKDOWN_LIMIT,
					filterKey: "osName",
					noun: "OS",
					nounPlural: "operating systems",
				},
			],
		},
		{
			id: "audience",
			dimensions: [
				{
					tab: "Countries",
					rows: breakdowns.countries,
					limit: BREAKDOWN_LIMIT,
					filterKey: "country",
					noun: "country",
					nounPlural: "countries",
					formatValue: countryLabel,
					emptyMessage: () => [
						"No geo data. Country is resolved at the ingest gateway from the Cloudflare edge header, and only for traffic received after that was enabled. It is never backfilled.",
					],
				},
				{
					tab: "Languages",
					rows: breakdowns.languages,
					limit: BREAKDOWN_LIMIT,
					filterKey: "language",
					noun: "language",
					nounPlural: "languages",
					formatValue: languageLabel,
				},
				{
					tab: "Sites",
					rows: breakdowns.hosts,
					limit: BREAKDOWN_LIMIT,
					filterKey: "host",
					noun: "site",
					nounPlural: "sites",
				},
			],
		},
		{ ...eventsCard, link: funnelsLink },
	]
}

/** The traces behind a filtered event, when it came from a span. */
const traceSamples = (h: H, model: Model, eventName: string, timeZone: string) => {
	const header = PanelHeader(h, {
		className: "justify-start gap-2 px-3 py-2",
		content: [
			Icon(h, "ChartBarTrendUpIcon", { className: "size-3.5 text-muted-foreground" }),
			SectionHeading(h, { title: `Traces behind “${eventName}”` }),
		],
	})
	return AsyncData.matchData(model.traceSamples.data, {
		onEmpty: () => null,
		onFailure: (failure) =>
			Panel(h).children(
				header,
				ErrorState(h, {
					failure,
					title: "Couldn't load traces for this event",
					onRetry: Message.ClickedRetryTraceSamples(),
					variant: "inline",
					className: "px-3 py-2",
				}),
			),
		onData: (samples) =>
			samples.length === 0
				? null
				: Panel(h).children(
						header,
						DividedList(h, { as: "ul", bordered: false }).children(
							Arr.map(samples, (sample, index) =>
								h.li.key(`${index}:${sample.traceId}:${sample.spanId}`).children(
									ListRow(h, {
										density: "compact",
										className: "gap-2 py-2",
										href: hrefOf(
											AppRoute.Trace({
												traceId: sample.traceId,
												search: { spanId: sample.spanId, t: sample.timestamp },
											}),
										),
										leading: TruncatedId(h, { value: sample.traceId, kind: "trace" }),
										title: Typography(h, { weight: "normal" }).children(
											sample.serviceName,
											sample.userId || sample.visitorId
												? [
														Typography(h, { tone: "muted" }).children(
															sample.serviceName === "" ? "" : " ",
															"· ",
															sample.userId || sample.visitorId,
														),
													]
												: [],
										),
										trailing: Timestamp(h, {
											value: sample.timestamp,
											timeZone,
											nowMs: model.nowMs,
											className: "text-muted-foreground",
										}),
									}),
								),
							),
						),
					),
	})
}

const breakdownSection = (h: H, model: Model, timeZone: string) =>
	AsyncData.matchData(model.breakdowns.data, {
		onEmpty: () =>
			h.div
				.class("grid gap-4 @min-[880px]/page:grid-cols-2")
				.children(
					Skeleton(h, { className: "h-72 w-full" }),
					Skeleton(h, { className: "h-72 w-full" }),
				),
		onFailure: (failure) =>
			ErrorState(h, {
				failure,
				title: "Couldn't load breakdowns",
				onRetry: Message.ClickedRetryBreakdowns(),
			}),
		onData: () => {
			const filters = filtersOf(model.search)
			const isWaiting = AsyncData.isRefreshing(model.breakdowns.data)
			const samples =
				filters.eventName === undefined ? null : traceSamples(h, model, filters.eventName, timeZone)
			return h.div.class("grid items-start gap-4 @min-[880px]/page:grid-cols-2").children(
				Arr.map(overviewCards(model), (card) =>
					h.div
						.class(card.isWide === true ? "@min-[880px]/page:col-span-2" : undefined)
						.key(card.id)
						.children(
							breakdownPanel(h, model, card, {
								selectedOf: (key) => filters[key],
								isWaiting,
							}) ?? h.div,
						),
				),
				samples === null ? [] : [h.div.class("@min-[880px]/page:col-span-2").children(samples)],
			)
		},
	})

/** Summary and breakdowns failing the same way read as one page failure, with one Try again. */
export const sharedPageFailure = (model: Model) => {
	const summary = Option.getOrUndefined(AsyncData.getError(model.summary.data))
	const breakdowns = Option.getOrUndefined(AsyncData.getError(model.breakdowns.data))
	return summary !== undefined && breakdowns !== undefined && isSameFailure(summary, breakdowns)
		? summary
		: undefined
}

export const overviewContent = (h: H, model: Model, timeZone: string, isNarrow: boolean) => {
	const shared = sharedPageFailure(model)
	return h.div.class("space-y-6").children(
		shared === undefined
			? [...summarySection(h, model, timeZone, isNarrow), breakdownSection(h, model, timeZone)]
			: [
					ErrorState(h, {
						failure: shared,
						title: "Couldn't load analytics",
						onRetry: Message.ClickedRetrySummaryAndBreakdowns(),
					}),
				],
	)
}
