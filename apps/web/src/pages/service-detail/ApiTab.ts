import { ENDPOINTS_LIMIT, isTruncated } from "./service-endpoints"
import {
	formatBytes,
	formatBytesPerSecond,
	formatErrorRate,
	formatLatency,
	formatNumber,
	formatRate,
} from "@maple/ui/lib/format"
import { refreshingClass } from "@maple/ui/lib/refreshing"
import { TONE_FILL, TONE_TEXT, type Tone } from "@maple/ui/lib/tone"
import { cn } from "@maple/ui/lib/utils"
import { Number as Num, Option, Array as Arr, String as Str } from "effect"
import * as AsyncData from "@maple/views/data/async-data"
import { docsUrl } from "../../kit/docs"
import { StatRail, StatRailLoading } from "../../kit/StatRail"
import { DataTableEmpty } from "../../kit/DataTableEmpty"
import { DocsLink } from "@maple/views/kit/DocsLink"
import { windowSeconds } from "./derive"
import {
	apiKpis,
	ENDPOINT_FILTER_LABELS,
	ENDPOINT_FILTERS,
	isServerError,
	kpiSparks,
	leadingCodes,
	perBuckets,
	matchesFilter,
	reasonPhrase,
	routeList,
	slowestEndpoint,
	type StatusCodeSummary,
	bucketAxis,
	onAxis,
	statusCodeSummaries,
	statusMix,
	type WindowMs,
	hasUnknownBuckets,
} from "./derive-api"
import { TRACE_DETAIL_LIMIT_SECONDS } from "./derive-tables"
import { ServiceDetailMessage as Message } from "./messages"
import { type Detail, statusTracesHref } from "./state"
import type { ApiBucket, ApiOverview, Endpoint, StatusRow } from "./data"
import { COLUMN, COLUMN_COUNT, groupRows, groupsOf, type RowContext } from "./endpoint-rows"
import { ApiSparkline, type ChartContext, SPARK_TOKENS, STATUS_COLORS, StatusChart } from "./ApiCharts"
import { headLabel, rangeNote, sortColumnHead, tableSkeletonHead, tableTitle } from "./TableCells"
import { typographyClass } from "@maple/views/kit/typography.helpers"
import { stripClass } from "@maple/views/kit/rule.helpers"
import { commitMarkers } from "../../kit/service-metrics/markers"
import { MarkerLayer } from "../../kit/ServiceMetricsGrid"
import { markerCardOf } from "./Overview"
import type { ThemeColors } from "@maple/views/charts/theme-colors"
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { styleText } from "@maple/views/kit/style-text"
import { EmptyMessage } from "@maple/views/kit/Empty"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { Panel, PanelBody, PanelHeader } from "@maple/views/kit/Panel"
import { SearchInput } from "@maple/views/kit/SearchInput"
import { SelectableRow } from "@maple/views/kit/SelectableRow"
import { SegmentedSelect } from "@maple/views/kit/SegmentedSelect"
import { Skeleton } from "@maple/views/kit/Skeleton"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { StatFigure } from "@maple/views/kit/StatFigure"
import { StatusDot } from "@maple/views/kit/StatusDot"
import { Table, TableBody, TableCell, TableHeader, TableRow } from "@maple/views/kit/Table"
import { Typography } from "@maple/views/kit/Typography"

// The API tab: the KPI strip, the responses chart beside the non-2xx breakdown, and the
// endpoint table with its filters. The endpoint drawer is the page's (`endpoint-peek`).

type H = Html.H<Message>

const toChart = (chartId: string) => (message: Parameters<typeof Message.GotChart>[0]["message"]) =>
	Message.GotChart({ chartId, message })

/** The tab's charts and sparklines share one bucket size (`operationsBucketSeconds`). */
export type ApiTabInputs = Readonly<{ bucketSeconds: number; timeZone: string; window: WindowMs }>

// Deploy labels sit in a gutter above the plot (18px label, 10px gap), off the plotted lines.
const MARKER_LABEL_GAP = 10
const MARKER_GUTTER = 32

type Tile = Readonly<{
	label: string
	dot?: Tone
	value: string
	unit?: string
	/** A tone class when the figure is out of bounds, else undefined. */
	valueClassName?: string | undefined
	aside: string
	asideClassName?: string | undefined
	values: ReadonlyArray<number>
	token: string
}>

// Same anatomy as the shared `statRailItem`: sentence-case label, figure with its unit, caption.
const kpiTile = (h: H, tile: Tile, theme: ThemeColors | null) =>
	VStack(h, { shrink: true, className: "px-5 py-4 last:col-span-2 @2xl/rail:last:col-span-1" })
		.key(tile.label)
		.children(
			HStack(h, { gap: "1.5" }).children(
				tile.dot === undefined ? [] : [StatusDot(h, { tone: tile.dot })],
				Typography(h, { size: "2xs", tone: "muted", weight: "medium", truncate: true }).children(
					tile.label,
				),
			),
			StatFigure(h, {
				value: tile.value,
				unit: tile.unit,
				size: "lg",
				className: "mt-2",
				valueClassName: tile.valueClassName,
			}),
			h.div
				.class(cn("mt-2 truncate text-2xs text-muted-foreground", tile.asideClassName))
				.attr("title", tile.aside)
				.children(tile.aside),
			theme === null || tile.values.length < 2
				? h.div.class("mt-2 h-7 w-full")
				: ApiSparkline(h, {
						chartId: `kpi-${tile.label}`,
						values: tile.values,
						token: tile.token,
						theme,
						className: "mt-2 h-7 w-full",
						onMessage: toChart("sparkline"),
					}),
		)

/** "mostly 402 (98%)": the code most of a class's responses carried; blank while it loads. */
const leadingCode = (summaries: ReadonlyArray<StatusCodeSummary> | null, isServer: boolean): string => {
	if (summaries === null) return ""
	const codes = Arr.filter(summaries, (summary) => isServerError(summary.code) === isServer)
	const total = Arr.reduce(codes, 0, (sum, summary) => Num.sum(sum, summary.count))
	const [top] = codes
	if (top === undefined || total === 0) return "none"
	const share = Num.divideUnsafe(top.count, total)
	if (codes.length === 1) return `${formatNumber(Num.round(total, 0))} · all ${top.code}`
	return `mostly ${top.code} (${Num.round(Num.multiply(share, 100), 0)}%)`
}

/** "3.0 MB/s" as value and unit, so the unit sits small beside the figure like "req/s". */
const splitUnit = (text: string): Readonly<{ value: string; unit?: string }> => {
	return Option.match(Str.indexOf(" ")(text), {
		onNone: () => ({ value: text }),
		onSome: (space) => ({
			value: Str.slice(0, space)(text),
			unit: Str.slice(Num.increment(space))(text),
		}),
	})
}

/** "+12%" / "−8%"; under half a percent either way reads as unchanged. */
const formatChange = (change: number) =>
	Math.abs(change) < 0.005 ? "±0%" : `${change > 0 ? "+" : "−"}${formatErrorRate(Math.abs(change))}`

const kpiStrip = (
	h: H,
	overview: ApiOverview,
	summaries: ReadonlyArray<StatusCodeSummary> | null,
	seconds: number,
	inputs: ApiTabInputs,
	theme: ThemeColors | null,
) => {
	const kpis = apiKpis(overview.totals, overview.previous, seconds)
	const sparks = kpiSparksOf(overview.buckets, inputs.bucketSeconds, inputs.window)
	const client = kpis.mix?.client ?? null
	const server = kpis.mix?.server ?? null
	const tiles: ReadonlyArray<Tile> = [
		{
			label: "Requests",
			value: formatRate(kpis.requestsPerSecond),
			unit: "req/s",
			aside: `${formatNumber(Num.round(kpis.totalRequests, 0))} total`,
			values: sparks.requests,
			token: SPARK_TOKENS.requests,
		},
		{
			label: "4xx responses",
			dot: "warn",
			value: client === null ? "—" : formatErrorRate(client),
			valueClassName: client !== null && client > 0 ? TONE_TEXT.warn : undefined,
			aside: client === null ? "no status codes" : leadingCode(summaries, false),
			asideClassName: client !== null && client > 0 ? TONE_TEXT.warn : undefined,
			values: sparks.client,
			token: client !== null && client > 0 ? SPARK_TOKENS.client : SPARK_TOKENS.quiet,
		},
		{
			label: "5xx responses",
			dot: "crit",
			value: server === null ? "—" : formatErrorRate(server),
			valueClassName: server !== null && server > 0.01 ? TONE_TEXT.crit : undefined,
			aside: server === null ? "no status codes" : leadingCode(summaries, true),
			asideClassName: server !== null && server > 0 ? TONE_TEXT.crit : undefined,
			values: sparks.server,
			token: server !== null && server > 0 ? SPARK_TOKENS.server : SPARK_TOKENS.quiet,
		},
		{
			label: "p95 latency",
			value: formatLatency(kpis.p95DurationMs),
			aside: kpis.p95Change === null ? "no prior data" : `${formatChange(kpis.p95Change)} vs prev`,
			asideClassName:
				kpis.p95Change === null || Math.abs(kpis.p95Change) < 0.05
					? undefined
					: kpis.p95Change < 0
						? TONE_TEXT.info
						: TONE_TEXT.warn,
			values: sparks.p95,
			token: SPARK_TOKENS.latency,
		},
		{
			label: "Request bytes",
			...splitUnit(kpis.bytesPerSecond === null ? "—" : formatBytesPerSecond(kpis.bytesPerSecond)),
			aside:
				kpis.avgBodyBytes === null ? "no body sizes" : `avg body ${formatBytes(kpis.avgBodyBytes)}`,
			values: sparks.bytes,
			token: SPARK_TOKENS.bytes,
		},
	]
	return StatRail(h, { columns: 5, className: "w-full overflow-hidden" }).children(
		Arr.map(tiles, (tile) => kpiTile(h, tile, theme)),
	)
}

const kpiSkeleton = (h: H) => StatRailLoading(h, 5, 5, "w-full overflow-hidden")

const legendItem = (h: H, swatch: View.Content<Message>, label: string) =>
	HStack(h, { gap: "1.5" }).key(label).children(swatch, h.span(label))

const swatch = (h: H, color: string) =>
	h.span.class("size-2 rounded-xs").attr("style", styleText({ background: color }))

const responsesChart = (
	h: H,
	model: Detail,
	overview: ApiOverview,
	inputs: ApiTabInputs,
	theme: ThemeColors | null,
) => {
	const mix = statusMix(overview.totals)
	const markers = Option.match(AsyncData.getData(model.overview), {
		onNone: () => [],
		onSome: (data) =>
			commitMarkers(
				data.releases,
				Arr.map(overview.buckets, (bucket) => bucket.bucket),
				model.commits,
			),
	})
	const chartModel = model.charts["api-responses"]
	const overlay =
		chartModel === undefined
			? null
			: MarkerLayer<Message>(h, {
					markers,
					plot: chartModel.plot,
					labelGap: MARKER_LABEL_GAP,
					scope: "markers-api-responses",
					card: markerCardOf(model),
				})
	const context: ChartContext | null =
		theme === null ? null : { theme, timeZone: inputs.timeZone, nowMs: model.nowMs ?? 0 }
	return Panel(h, { className: "min-w-0 flex-1" }).children(
		PanelHeader(h, {
			title: "Responses by status",
			scope: Typography(h, { size: "2xs", tone: "subtle" }).children("req/s, all endpoints"),
			divided: false,
			action: HStack(h, {
				gap: "4",
				align: "center",
				className: "text-2xs text-muted-foreground",
			}).children(
				legendItem(
					h,
					swatch(h, STATUS_COLORS["2xx"]),
					`2xx ${mix === null ? "—" : formatErrorRate(mix.ok)}`,
				),
				legendItem(
					h,
					swatch(h, STATUS_COLORS["4xx"]),
					`4xx ${mix === null ? "—" : formatErrorRate(mix.client)}`,
				),
				legendItem(
					h,
					swatch(h, STATUS_COLORS["5xx"]),
					`5xx ${mix === null ? "—" : formatErrorRate(mix.server)}`,
				),
				hasUnknownBuckets(overview.buckets)
					? [legendItem(h, swatch(h, STATUS_COLORS.unknown), "no status code")]
					: [],
				markers.length === 0
					? []
					: [
							legendItem(
								h,
								h.span.class("h-2.5 w-0 border-l border-dashed border-muted-foreground"),
								"deploy",
							),
						],
			),
		}),
		PanelBody(h, "px-4 pb-4 pt-2").children(
			context === null
				? Skeleton(h, { className: "h-[200px] w-full" })
				: // The markers sit beside the chart (their card's handlers bind to this page).
					h.div.class("relative h-[200px] w-full").children(
						StatusChart(h, {
							chartId: "api-responses",
							chart: chartModel,
							buckets: overview.buckets,
							bucketSeconds: inputs.bucketSeconds,
							window: inputs.window,
							context,
							className: "h-full w-full",
							marginTop: markers.length === 0 ? undefined : MARKER_GUTTER,
							reportPlot: markers.length > 0,
							onMessage: toChart("api-responses"),
						}),
						overlay,
					),
		),
	)
}

const codeRow = (h: H, summary: StatusCodeSummary, href: string) => {
	const isServer = isServerError(summary.code)
	const [errorType] = summary.errorTypes
	return SelectableRow(h, {
		isSelected: false,
		href,
		className:
			"-m-1.5 flex min-w-0 flex-col gap-1 rounded-sm p-1.5 hover:bg-surface-sunken active:bg-surface-sunken",
	})
		.key(summary.code)
		.attr("title", `Open the traces that answered ${summary.code}`)
		.children(
			HStack(h, {
				gap: "2",
				align: "baseline",
				className: typographyClass({ size: "2xs", numeric: true }),
			}).children(
				h.span
					.class(cn("rounded-sm bg-muted px-1 font-medium", TONE_TEXT[isServer ? "crit" : "warn"]))
					.children(summary.code),
				Typography(h, { tone: "foreground", truncate: true }).children(reasonPhrase(summary.code)),
				h.span.class("ml-auto text-foreground").children(formatNumber(Num.round(summary.count, 0))),
				h.span
					.class("w-11 text-right text-muted-foreground")
					.children(formatErrorRate(summary.share)),
			),
			h.div.class("h-1 w-full rounded-full bg-muted").children(
				h.div.class(cn("h-1 rounded-full", TONE_FILL[isServer ? "crit" : "warn"])).attr(
					"style",
					styleText({
						width: `${Num.ReducerMax.combine(Num.multiply(summary.share, 100), 1)}%`,
					}),
				),
			),
			h.span
				.class("block w-full truncate text-3xs text-muted-foreground")
				.children(
					errorType === undefined
						? []
						: [Typography(h, { tone: "soft" }).children(errorType.name), " · "],
					routeList(summary.routes),
				),
		)
}

const breakdownPanel = (
	h: H,
	summaries: ReadonlyArray<StatusCodeSummary> | null,
	hasCodes: boolean,
	tracesHref: (code: string) => string,
) => {
	const total =
		summaries === null ? 0 : Arr.reduce(summaries, 0, (sum, summary) => Num.sum(sum, summary.count))
	return Panel(h, { className: "w-full shrink-0 lg:w-[400px]" }).children(
		PanelHeader(h, {
			title: "Non-2xx responses",
			action:
				summaries === null
					? undefined
					: Typography(h, { size: "2xs", tone: "muted", numeric: true })
							.attr(
								"title",
								"Counted over complete hours, so the total can reach past the window's edges",
							)
							.children(`${formatNumber(Num.round(total, 0))} in complete hours`),
		}),
		PanelBody(h, "p-4").children(
			summaries === null
				? VStack(h, { gap: "3" })
						.attr("aria-busy", "true")
						.children(
							Arr.map([0, 1, 2, 3], (index) =>
								h.div.key(String(index)).children(Skeleton(h, { className: "h-9 w-full" })),
							),
						)
				: summaries.length === 0
					? EmptyMessage(h).children(
							hasCodes
								? "Every response in this window was below 400"
								: "No status codes recorded in this window",
						)
					: VStack(h, { gap: "3" }).children(
							Arr.map(
								leadingCodes(summaries, (summary) => summary.code),
								(summary) => codeRow(h, summary, tracesHref(summary.code)),
							),
						),
		),
	)
}

const toolbar = (h: H, model: Detail, count: number) =>
	tableTitle(h, {
		title: "Endpoints",
		count,
		action: HStack(h, { gap: "3", wrap: true }).children(
			AsyncData.isFailure(model.endpointSeries)
				? [
						Typography(h, { size: "2xs", tone: "error" }).children(
							"Couldn't load the trends. Reload to try again.",
						),
					]
				: [],
			SegmentedSelect(h, {
				options: Arr.map(ENDPOINT_FILTERS, (filter) => ({
					value: filter,
					label: ENDPOINT_FILTER_LABELS[filter],
				})),
				value: model.endpointFilter,
				onChange: (filter) => Message.ClickedEndpointFilter({ filter }),
				size: "xs",
				ariaLabel: "Filter endpoints",
			}),
			SearchInput(h, {
				id: "service-endpoint-search",
				shortcutFocus: "search",
				value: model.endpointQuery,
				placeholder: "Filter routes…",
				ariaLabel: "Filter routes",
				onInput: (value) => Message.ChangedEndpointQuery({ value }),
				onClear: Message.ChangedEndpointQuery({ value: "" }),
				className: "w-60",
			}),
		),
	})

const kpiSparksOf = perBuckets(kpiSparks)

/** Request rate per bucket by span name on one axis; a bucket an endpoint was quiet in reads 0. */
const sparksBySpanName = perBuckets(
	(buckets: ReadonlyArray<ApiBucket>, bucketSeconds: number, window: WindowMs) => {
		const axis = bucketAxis(buckets, bucketSeconds, window)
		const bySpanName = Arr.reduce(buckets, new Map<string, ReadonlyArray<ApiBucket>>(), (acc, bucket) =>
			acc.set(bucket.spanName, [...(acc.get(bucket.spanName) ?? []), bucket]),
		)
		return new Map(
			Arr.map([...bySpanName], ([spanName, rows]) => [
				spanName,
				onAxis(axis, rows, (bucket) =>
					Num.divideUnsafe(bucket.estimatedSpanCount, Num.ReducerMax.combine(1, bucketSeconds)),
				),
			]),
		)
	},
)

const endpointsTable = (
	h: H,
	model: Detail,
	endpoints: ReadonlyArray<Endpoint>,
	inputs: ApiTabInputs,
	theme: ThemeColors | null,
) => {
	const sort = model.sorts.endpoints
	const seconds = model.window === null ? 0 : windowSeconds(model.window)
	const visible = Arr.filter(endpoints, (endpoint) =>
		matchesFilter(endpoint, model.endpointFilter, model.endpointQuery),
	)
	const groups = groupsOf(visible, sort)
	const context: RowContext = {
		seconds,
		sparks: sparksBySpanName(
			AsyncData.getOrElse(model.endpointSeries, () => []),
			inputs.bucketSeconds,
			inputs.window,
		),
		theme,
		selected: model.search.endpoint,
		slowest: slowestEndpoint(visible),
		isOneMethod: new Set(Arr.map(visible, (endpoint) => endpoint.method)).size === 1,
	}
	const column = (sortKey: string, label: string, className: string, align?: "left", title?: string) =>
		sortColumnHead(h, {
			table: "endpoints",
			sortKey,
			label,
			sort,
			className: cn(className, "pr-0"),
			align,
			title,
		})
	// A sampled endpoint's rate is scaled up from its traced spans; the header says so.
	const isEstimated = Arr.some(visible, (endpoint) => endpoint.estimatedSpanCount > endpoint.spanCount)
	return Panel(h, { className: "w-full" }).children(
		toolbar(h, model, visible.length),
		Table(h).children(
			TableHeader(h).children(
				TableRow(h, "border-b hover:bg-transparent active:bg-transparent").children(
					column("path", "Endpoint", "pl-4", "left"),
					isEstimated
						? column(
								"traffic",
								"Req/s est.",
								COLUMN.rate,
								undefined,
								"Estimated from sampled traces",
							)
						: column("traffic", "Req/s", COLUMN.rate),
					headLabel(
						h,
						[
							h.span.class("md:hidden").children("4xx"),
							h.span.class("hidden md:inline").children("2xx / 4xx / 5xx"),
						],
						cn("pr-0 text-right", COLUMN.mix),
					),
					column("errorRate", "5xx", COLUMN.err),
					column("p50", "p50", COLUMN.p50),
					column("p95", "p95", COLUMN.p95),
					column("p99", "p99", COLUMN.p99),
					headLabel(h, ["Body avg"], cn("pr-0 text-right", COLUMN.body)),
					headLabel(h, [], COLUMN.chevron),
				),
			),
			TableBody(h).children(
				groups.length === 0
					? [
							TableRow(h, "hover:bg-transparent active:bg-transparent").children(
								TableCell(h, "p-0")
									.attr("colspan", String(COLUMN_COUNT))
									.children(endpointsFilteredEmpty(h)),
							),
						]
					: Arr.flatMap(groups, (group) =>
							groupRows(h, group, context, model.expandedEndpointGroups.includes(group.kind)),
						),
			),
		),
	)
}

const endpointsFilteredEmpty = (h: H) =>
	DataTableEmpty(h, ["No endpoints match these filters"], {
		onClear: Message.ClickedClearEndpointFilters(),
	})

const loadingState = (h: H) =>
	VStack(h, { gap: "3" }).children(
		kpiSkeleton(h),
		h.div
			.class("flex flex-col gap-3 lg:flex-row")
			.children(
				Skeleton(h, { className: "h-[282px] flex-1 rounded-md" }),
				Skeleton(h, { className: "h-[282px] w-full rounded-md lg:w-[400px]" }),
			),
		Panel(h).children(
			tableSkeletonHead(h, "Endpoints"),
			VStack(h)
				.attr("aria-busy", "true")
				.children(
					Array.from({ length: 8 }, (_, index) =>
						HStack(h, { gap: "3", className: stripClass("skeletonRow") })
							.key(String(index))
							.children(
								Skeleton(h, { className: "h-2.5 w-9" }),
								Skeleton(h, { className: "h-2.5 w-40" }),
								h.span.class("flex-1"),
								Skeleton(h, { className: "h-2.5 w-24" }),
								Skeleton(h, { className: "h-2.5 w-24" }),
								Skeleton(h, { className: "h-2.5 w-12" }),
							),
					),
				),
		),
	)

/** Names the two conditions an endpoint needs. */
const emptyState = (h: H, serviceName: string) => {
	const mono = (text: string) => Typography(h, { tone: "soft" }).children(text)
	return Panel(h, { className: "items-center gap-3.5 px-4 py-11 text-center" }).children(
		h.span
			.class("text-title font-medium text-foreground-soft")
			.children("No HTTP endpoints in this window"),
		h.span
			.class("max-w-[620px] text-ui leading-5.25 text-muted-foreground")
			.children(
				mono(serviceName),
				" reported spans in this window, but none are HTTP server spans with a route. An endpoint needs a server span carrying",
				" ",
				mono("http.route"),
				" or",
				" ",
				mono("url.path"),
				".",
			),
		DocsLink(h, docsUrl("otelConventions")),
	)
}

const notes = (h: H, count: number, seconds: number): ReadonlyArray<View.Content<Message>> => [
	...(isTruncated(count)
		? [
				Typography(h, { size: "xs", tone: "muted", as: "p" }).children(
					`Showing the ${ENDPOINTS_LIMIT} busiest endpoints. This service has more. Narrow the time range or environment to see the rest.`,
				),
			]
		: []),
	...(seconds > TRACE_DETAIL_LIMIT_SECONDS ? [rangeNote(h, "Endpoint")] : []),
]

const loaded = (
	h: H,
	model: Detail,
	endpoints: ReadonlyArray<Endpoint>,
	isWaiting: boolean,
	inputs: ApiTabInputs,
	theme: ThemeColors | null,
) => {
	if (endpoints.length === 0) return emptyState(h, model.serviceName)
	const seconds = model.window === null ? 0 : windowSeconds(model.window)
	const statusRows: ReadonlyArray<StatusRow> | null = Option.getOrNull(
		AsyncData.getData(model.statusBreakdown),
	)
	const summaries = statusRows === null ? null : statusCodeSummaries(statusRows)
	const overview = AsyncData.getData(model.apiOverview)
	// A failed refresh keeps its data on screen (Stale); only a read with nothing to show errors.
	const overviewFailure = AsyncData.isFailure(model.apiOverview) ? model.apiOverview.error : null
	const breakdownFailure = AsyncData.isFailure(model.statusBreakdown) ? model.statusBreakdown.error : null
	return VStack(h, { gap: "3", className: refreshingClass(isWaiting) })
		.attr("aria-busy", isWaiting ? "true" : undefined)
		.children(
			notes(h, endpoints.length, seconds),
			overviewFailure !== null
				? ErrorState(h, {
						failure: overviewFailure,
						title: "Couldn't load API overview",
						onRetry: Message.ClickedRetry({ target: "ApiOverview" }),
					})
				: Option.match(overview, {
						onNone: () => kpiSkeleton(h),
						onSome: (data) => kpiStrip(h, data, summaries, seconds, inputs, theme),
					}),
			h.div.class("flex flex-col gap-3 lg:flex-row").children(
				overviewFailure !== null
					? h.div.class("min-w-0 flex-1").children(
							ErrorState(h, {
								failure: overviewFailure,
								title: "Couldn't load responses",
								onRetry: Message.ClickedRetry({ target: "ApiOverview" }),
							}),
						)
					: Option.match(overview, {
							onNone: () => Skeleton(h, { className: "h-[282px] flex-1 rounded-md" }),
							onSome: (data) => responsesChart(h, model, data, inputs, theme),
						}),
				breakdownFailure !== null
					? h.div.class("w-full shrink-0 lg:w-[400px]").children(
							ErrorState(h, {
								failure: breakdownFailure,
								title: "Couldn't load status codes",
								onRetry: Message.ClickedRetry({ target: "StatusBreakdown" }),
							}),
						)
					: // The read holds only responses with a status, so no rows means none was recorded.
						breakdownPanel(h, summaries, statusRows !== null && statusRows.length > 0, (code) =>
							statusTracesHref(model.serviceName, model.search, model.window, code),
						),
			),
			endpointsTable(h, model, endpoints, inputs, theme),
		)
}

const retryEndpoints = Message.ClickedRetry({ target: "Endpoints" })

/** The API tab: skeleton, error, the empty explanation, or the strip, charts and table. */
export const apiTab = (h: H, model: Detail, inputs: ApiTabInputs, theme: ThemeColors | null) =>
	AsyncData.match(model.endpoints, {
		onIdle: () => loadingState(h),
		onLoading: () => loadingState(h),
		onFailure: (failure) =>
			ErrorState(h, { failure, title: "Couldn't load endpoints", onRetry: retryEndpoints }),
		onStale: ({ error }) =>
			ErrorState(h, { failure: error, title: "Couldn't load endpoints", onRetry: retryEndpoints }),
		onRefreshing: (endpoints) => loaded(h, model, endpoints, true, inputs, theme),
		onSuccess: (endpoints) => loaded(h, model, endpoints, false, inputs, theme),
	})
