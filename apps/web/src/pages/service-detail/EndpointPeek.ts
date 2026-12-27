import { Mount, type View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { styleText } from "@maple/views/kit/style-text"
import {
	countLabel,
	formatBytes,
	formatErrorRate,
	formatLatency,
	formatNumber,
	formatRate,
} from "@maple/ui/lib/format"
import { formatTimestampInTimezone } from "@maple/ui/lib/timezone-format"
import { TONE_FILL, TONE_TEXT, type Tone } from "@maple/ui/lib/tone"
import { refreshingClass } from "@maple/ui/lib/refreshing"
import { cn } from "@maple/ui/lib/utils"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { LinkButton } from "@maple/views/kit/Button"
import { Dialog } from "@maple/views/kit/Dialog"
import { DialogFooter, DialogPanel, DialogPortal } from "@maple/views/kit/DialogView"
import { Kbd } from "@maple/views/kit/Display"
import { EmptyMessage } from "@maple/views/kit/Empty"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { Eyebrow } from "@maple/views/kit/Eyebrow"
import { Icon } from "@maple/views/kit/Icon"
import { IconButton } from "@maple/views/kit/IconButton"
import { SelectableRow } from "@maple/views/kit/SelectableRow"
import { Skeleton } from "@maple/views/kit/Skeleton"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { TextLink } from "@maple/views/kit/TextLink"
import { Timestamp } from "@maple/views/kit/Timestamp"
import { TruncatedId } from "@maple/views/kit/TruncatedId"
import { Typography } from "@maple/views/kit/Typography"
import { typographyClass } from "@maple/views/kit/typography.helpers"
import { vstackClass } from "@maple/views/kit/stack.helpers"
import { Number as Num, Array as Arr, Effect, Option, Order, Queue, Stream, String as Str } from "effect"
import * as AsyncData from "@maple/views/data/async-data"
import { peekStepFor } from "../../kit/peek-keys"
import { AppRoute, hrefOf } from "../../route"
import { SheetDetailHeader } from "../../kit/SheetDetailHeader"
import { StatRail, StatRailItem } from "../../kit/StatRail"
import { type ChartContext, LatencyChart, STATUS_COLORS, StatusChart } from "./ApiCharts"
import type { ApiBucket, EndpointDetail, StatusRow } from "./data"
import { apiBucketSeconds, callsPerSecond, windowSeconds } from "./derive"
import {
	endpointStatusCodes,
	type HistogramBin,
	isServerError,
	knownStatusMix,
	latencyHistogram,
	leadingCodes,
	reasonPhrase,
	type WindowMs,
} from "./derive-api"
import { methodLabel } from "./endpoint-rows"
import { ServiceDetailMessage as Message } from "./messages"
import { serviceAlertHref } from "./service-alert"
import { type Detail, type Peek, peekOf, scopeLabel, seriesSpanNames, traceSearch, windowMs } from "./state"

// The API tab's endpoint drawer (`?endpoint=`): the endpoint's numbers, its requests and latency
// over the window, the status codes, the latency distribution, the clients, the body sizes and the
// slowest requests.

type H = Html.H<Message>

const DIALOG_ID = "service-endpoint-peek"

type PeekInputs = Readonly<{
	series: AsyncData.AsyncData<ReadonlyArray<ApiBucket>, LoadFailure>
	bucketSeconds: number
	window: WindowMs
	statusRows: AsyncData.AsyncData<ReadonlyArray<StatusRow>, LoadFailure>
	chartContext: ChartContext | null
	seconds: number
	scopeLabel: string
	tracesHref: (filter: Readonly<{ statusCode?: string; slowest?: boolean }>) => string
	alertHref: string
	timeZone: string
	nowMs: number
}>

/** Down / J step forward, up / K back, while the drawer shows an endpoint. */
export const MountEndpointPeekKeys = Mount.makeStream("MountEndpointPeekKeys", {}, () =>
	Stream.callback<Message>((queue) =>
		Effect.acquireRelease(
			Effect.sync(() => {
				const onKeyDown = (event: Event) => {
					if (!(event instanceof KeyboardEvent)) return
					const step = peekStepFor(event)
					if (step === undefined) return
					event.preventDefault()
					event.stopPropagation()
					Queue.offerUnsafe(queue, Message.SteppedEndpoint({ step }))
				}
				document.addEventListener("keydown", onKeyDown, true)
				return onKeyDown
			}),
			(onKeyDown) => Effect.sync(() => document.removeEventListener("keydown", onKeyDown, true)),
		).pipe(Effect.flatMap(() => Effect.never)),
	),
)

const sectionLabel = (h: H, label: string) => Eyebrow(h, { variant: "label", as: "h3" }, [label])

const Card = (
	h: H,
	label: string,
	aside: View.Content<Message> | null,
	children: ReadonlyArray<View.Content<Message>>,
	className?: string,
) =>
	VStack(h, {
		as: "section",
		gap: "2.5",
		shrink: true,
		className: cn("rounded-md border bg-card p-3", className),
	})
		.key(label)
		.children(
			HStack(h, { gap: "2", align: "baseline", justify: "between" }).children(
				sectionLabel(h, label),
				aside,
			),
			children,
		)

const hint = (h: H, text: string) => Typography(h, { size: "3xs", tone: "muted" }).children(text)

const stat = (h: H, label: string, value: string, sub: string, tone?: Tone) =>
	StatRailItem(h, { eyebrow: label, value, subline: sub, tone, size: "sm", className: "min-w-0" })

const stats = (h: H, peek: Peek, codes: ReturnType<typeof endpointStatusCodes>, seconds: number) => {
	const { endpoint } = peek
	const mix = knownStatusMix(endpoint)
	const topClient = Option.getOrUndefined(Arr.findFirst(codes, (code) => Str.startsWith("4")(code.name)))
	const serverShare = mix?.server ?? endpoint.errorRate
	return StatRail(h, {
		columns: 2,
		className: "overflow-hidden @max-md/rail:divide-y @md/rail:grid-cols-4",
	}).children(
		stat(
			h,
			"Req/s",
			formatRate(callsPerSecond(endpoint.estimatedSpanCount, seconds)),
			`${formatNumber(Num.round(endpoint.estimatedSpanCount, 0))} total`,
		),
		stat(
			h,
			"4xx",
			mix === null ? "—" : formatErrorRate(mix.client),
			// The leading code comes from the status rows; until they land it stays blank.
			mix === null || mix.client === 0
				? "none in this window"
				: topClient === undefined
					? ""
					: `mostly ${topClient.name}`,
			mix !== null && mix.client > 0 ? "warn" : undefined,
		),
		stat(
			h,
			"5xx",
			mix === null ? formatErrorRate(endpoint.errorRate) : formatErrorRate(mix.server),
			serverShare === 0
				? "none in this window"
				: countLabel(
						Num.round(Num.multiply(endpoint.estimatedSpanCount, serverShare), 0),
						"response",
					),
			serverShare > 0 ? "crit" : undefined,
		),
		stat(h, "p95", formatLatency(endpoint.p95DurationMs), `p99 ${formatLatency(endpoint.p99DurationMs)}`),
	)
}

const legendSwatch = (h: H, label: string, color: string) =>
	HStack(h, { gap: "1" })
		.key(label)
		.children(
			h.span.class("h-0.5 w-2").attr("style", styleText({ background: color })),
			h.span.children(label),
		)

const chartSection = (
	h: H,
	title: string,
	legend: ReadonlyArray<View.Content<Message>>,
	body: View.Content<Message>,
) =>
	VStack(h, { gap: "2", as: "section" })
		.key(title)
		.children(
			HStack(h, { justify: "between" }).children(
				sectionLabel(h, title),
				HStack(h, {
					gap: "3",
					align: "center",
					className: typographyClass({ size: "3xs", tone: "muted" }),
				}).children(legend),
			),
			body,
		)

const toChart = (chartId: string) => (message: Parameters<typeof Message.GotChart>[0]["message"]) =>
	Message.GotChart({ chartId, message })

const charts = (h: H, model: Detail, inputs: PeekInputs): ReadonlyArray<View.Content<Message>> => {
	if (AsyncData.isFailure(inputs.series))
		return [
			ErrorState(h, {
				failure: inputs.series.error,
				title: "Couldn't load this endpoint's requests and latency",
				onRetry: Message.ClickedRetry({ target: "EndpointPeek" }),
			}),
		]
	const buckets = AsyncData.getOrElse(inputs.series, () => [])
	// Until the series lands the charts are skeletons, not an endpoint that served nothing.
	const isPending = AsyncData.isIdle(inputs.series) || AsyncData.isLoading(inputs.series)
	const context = isPending ? null : inputs.chartContext
	return [
		chartSection(
			h,
			"Requests",
			[
				legendSwatch(h, "2xx", STATUS_COLORS["2xx"]),
				legendSwatch(h, "4xx", STATUS_COLORS["4xx"]),
				legendSwatch(h, "5xx", STATUS_COLORS["5xx"]),
			],
			context === null
				? Skeleton(h, { className: "h-[120px] w-full" })
				: StatusChart(h, {
						chartId: "peek-requests",
						chart: model.charts["peek-requests"],
						buckets,
						bucketSeconds: inputs.bucketSeconds,
						window: inputs.window,
						context,
						className: "h-[120px] w-full",
						onMessage: toChart("peek-requests"),
					}),
		),
		chartSection(
			h,
			"Latency",
			[
				legendSwatch(h, "p50", "var(--chart-p50)"),
				legendSwatch(h, "p95", "var(--chart-p95)"),
				legendSwatch(h, "p99", "var(--chart-p99)"),
			],
			context === null
				? Skeleton(h, { className: "h-[120px] w-full" })
				: LatencyChart(h, {
						chartId: "peek-latency",
						chart: model.charts["peek-latency"],
						buckets,
						bucketSeconds: inputs.bucketSeconds,
						window: inputs.window,
						context,
						className: "h-[120px] w-full",
						onMessage: toChart("peek-latency"),
					}),
		),
	]
}

/** The rows read so far: the drawer's numbers and links leave a code out until it is known. */
const knownStatusRows = (inputs: PeekInputs) => AsyncData.getOrElse(inputs.statusRows, () => [])

const statusCard = (h: H, inputs: PeekInputs, spanName: string) => {
	if (AsyncData.isFailure(inputs.statusRows))
		return Card(h, "Status codes", null, [
			ErrorState(h, {
				variant: "row",
				failure: inputs.statusRows.error,
				title: "Couldn't load status codes",
				onRetry: Message.ClickedRetry({ target: "StatusBreakdown" }),
			}),
		])
	if (AsyncData.isIdle(inputs.statusRows) || AsyncData.isLoading(inputs.statusRows))
		return Card(h, "Status codes", null, [Skeleton(h, { className: "h-12 w-full" })])
	const rows = knownStatusRows(inputs)
	const codes = leadingCodes(endpointStatusCodes(rows, spanName), (code) => code.name)
	const errorType = Arr.sort(
		Arr.filter(
			rows,
			(row) => row.spanName === spanName && row.errorType !== "" && Number(row.httpStatusCode) >= 400,
		),
		Order.flip(Order.mapInput(Order.Number, (row: StatusRow) => row.estimatedSpanCount)),
	)[0]
	return Card(h, "Status codes", null, [
		...(codes.length === 0
			? [
					Typography(h, { size: "2xs", tone: "muted", as: "p" }).children(
						"No status codes recorded in this window",
					),
				]
			: Arr.map(codes, (code) => {
					const tone = Str.startsWith("2")(code.name)
						? { text: TONE_TEXT.info, bar: TONE_FILL.ok }
						: isServerError(code.name)
							? { text: TONE_TEXT.crit, bar: TONE_FILL.crit }
							: { text: TONE_TEXT.warn, bar: TONE_FILL.warn }
					return VStack(h, { gap: "1" })
						.key(code.name)
						.children(
							HStack(h, {
								gap: "2",
								align: "stretch",
								justify: "between",
								className: typographyClass({ size: "2xs", numeric: true }),
							}).children(
								h.span
									.class(cn("truncate", tone.text))
									.children(Str.trim(`${code.name} ${reasonPhrase(code.name)}`)),
								h.span
									.class("shrink-0")
									.children(
										`${formatNumber(Num.round(code.count, 0))} · ${formatErrorRate(code.share)}`,
									),
							),
							h.div.class("h-1 rounded-full bg-muted").children(
								h.div.class(cn("h-1 rounded-full", tone.bar)).attr(
									"style",
									styleText({
										width: `${Num.ReducerMax.combine(Num.multiply(code.share, 100), 1)}%`,
									}),
								),
							),
						)
				})),
		...(errorType === undefined
			? []
			: [
					h.span
						.class("mt-auto truncate text-3xs text-muted-foreground")
						.children(
							"error.type ",
							Typography(h, { tone: "soft" }).children(errorType.errorType),
							` on most ${errorType.httpStatusCode}s`,
						),
				]),
	])
}

const BAND_CLASS = {
	p50: "bg-chart-p50",
	p95: "bg-chart-p95",
	p99: "bg-chart-p99",
} as const satisfies Record<HistogramBin["band"], string>

const distributionCard = (h: H, detail: EndpointDetail) => {
	const bins = latencyHistogram(detail.latencyQuantileLevels, detail.latencyQuantilesMs)
	const peak = Arr.reduce(bins, 0, (max, bin) => Num.ReducerMax.combine(max, bin.share))
	const first = bins[0]
	const last = bins[Num.decrement(bins.length)]
	return Card(h, "Distribution", hint(h, "log scale"), [
		bins.length === 0 || first === undefined || last === undefined
			? Typography(h, { size: "2xs", tone: "muted", as: "p" }).children(
					"Not enough requests to draw a distribution.",
				)
			: VStack(h, { gap: "1.5" }).children(
					HStack(h, { align: "end", className: "h-16 gap-1" }).children(
						Arr.map(bins, (bin, index) =>
							h.div
								.key(String(index))
								.attrs({
									class: cn("flex-1 rounded-t-xs", BAND_CLASS[bin.band]),
									title: `${formatLatency(bin.fromMs)} to ${formatLatency(bin.toMs)}: ${formatErrorRate(bin.share)} of requests`,
								})
								.attr(
									"style",
									styleText({
										height: `${peak > 0 ? Num.ReducerMax.combine(Num.multiply(Num.divideUnsafe(bin.share, peak), 100), 2) : 2}%`,
									}),
								),
						),
					),
					HStack(h, {
						align: "stretch",
						justify: "between",
						className: "text-3xs text-muted-foreground tabular-nums",
					}).children(
						h.span.children(formatLatency(first.fromMs)),
						h.span.children(formatLatency(last.toMs)),
					),
				),
	])
}

/** User-agent counts are stored spans, so their share is of the endpoint's stored spans. */
const clientsCard = (h: H, detail: EndpointDetail, spanCount: number) =>
	Card(h, "Top clients", hint(h, "user_agent.original"), [
		detail.userAgents.length === 0
			? Typography(h, { size: "2xs", tone: "muted", as: "p" }).children(
					"No requests carried a user agent",
				)
			: VStack(h, { gap: "1.5", className: typographyClass({ size: "2xs", mono: true }) }).children(
					Arr.map(detail.userAgents.slice(0, 5), (agent) =>
						HStack(h, { gap: "2" })
							.key(agent.value)
							.children(
								Typography(h, { truncate: true, className: "min-w-0 flex-1" })
									.attr("title", agent.value)
									.children(agent.value === "" ? "(no user agent)" : agent.value),
								agent.count === null || spanCount === 0
									? null
									: Typography(h, { tone: "muted", className: "shrink-0" }).children(
											formatErrorRate(Num.divideUnsafe(agent.count, spanCount)),
										),
							),
					),
				),
	])

const bodyCard = (h: H, detail: EndpointDetail) =>
	Card(h, "Request body", null, [
		detail.body === null
			? Typography(h, { size: "2xs", tone: "muted", as: "p" }).children(
					"No request carried ",
					Typography(h, { tone: "soft" }).children("http.request.body.size"),
					".",
				)
			: VStack(h, { gap: "2" }).children(
					h.div.class("grid grid-cols-3 gap-2").children(
						Arr.map(
							[
								{ label: "p50", bytes: detail.body.p50Bytes },
								{ label: "p95", bytes: detail.body.p95Bytes },
								{ label: "max", bytes: detail.body.maxBytes },
							],
							({ label, bytes }) =>
								VStack(h)
									.key(label)
									.children(
										Typography(h, { size: "3xs", tone: "muted" }).children(label),
										h.span.class("text-ui tabular-nums").children(formatBytes(bytes)),
									),
						),
					),
					hint(h, `${formatNumber(detail.body.count)} requests reported a size`),
				),
	])

const slowestCard = (h: H, detail: EndpointDetail, inputs: PeekInputs) =>
	VStack(h, { as: "section", className: "overflow-hidden rounded-md border bg-card" }).children(
		HStack(h, { align: "center", justify: "between", className: "h-9 border-b px-3" }).children(
			HStack(h, { gap: "2", align: "baseline" }).children(
				sectionLabel(h, "Slowest requests"),
				h.span
					.class("hidden text-3xs text-muted-foreground sm:inline")
					.children("slowest per hour and status"),
			),
			TextLink(h, { size: "2xs", href: inputs.tracesHref({ slowest: true }), tone: "muted" }).children(
				"All traces",
				Icon(h, "ArrowRightIcon", { size: 12 }),
			),
		),
		detail.slowest.length === 0
			? EmptyMessage(h).children("No requests in this window")
			: Arr.map(detail.slowest, (request) =>
					SelectableRow(h, {
						href: hrefOf(
							AppRoute.Trace({ traceId: request.traceId, search: { t: request.timestamp } }),
						),
						isSelected: false,
						className:
							"flex h-9 items-center gap-2 border-b px-3 text-2xs tabular-nums sm:gap-3 last:border-b-0 hover:bg-surface-sunken active:bg-surface-sunken",
					})
						.key(`${request.traceId}-${request.timestamp}`)
						.children(
							TruncatedId(h, {
								value: request.traceId,
								kind: "trace",
								className: "w-16 shrink-0 text-severity-debug sm:w-20",
							}),
							h.span
								.class("w-14 shrink-0 text-right")
								.children(formatLatency(request.durationMs)),
							h.span
								.class(
									cn(
										"w-10 shrink-0",
										Str.startsWith("2")(request.httpStatusCode)
											? TONE_TEXT.info
											: TONE_TEXT[
													isServerError(request.httpStatusCode) ? "crit" : "warn"
												],
									),
								)
								.children(request.httpStatusCode),
							h.span
								.class("hidden min-w-0 flex-1 truncate text-muted-foreground sm:block")
								.children(request.bodyBytes === null ? "" : formatBytes(request.bodyBytes)),
							Timestamp(h, {
								value: request.timestamp,
								timeZone: inputs.timeZone,
								nowMs: inputs.nowMs,
								label: formatTimestampInTimezone(request.timestamp, {
									timeZone: inputs.timeZone,
									style: "range",
								}),
								className: "ml-auto shrink-0 whitespace-nowrap text-muted-foreground",
							}),
						),
				),
	)

const detailSections = (
	h: H,
	model: Detail,
	peek: Peek,
	inputs: PeekInputs,
): ReadonlyArray<View.Content<Message>> => {
	const data = model.endpointDetails[peek.endpoint.spanName] ?? AsyncData.Loading()
	return AsyncData.matchData(data, {
		onEmpty: () => [
			h.div
				.key("detail-loading")
				.attrs({ class: "grid grid-cols-1 gap-3 sm:grid-cols-2", "aria-busy": "true" })
				.children(
					Arr.map([0, 1, 2, 3], (index) =>
						h.div
							.key(String(index))
							.children(Skeleton(h, { className: "h-[148px] w-full rounded-md" })),
					),
				),
			Skeleton(h, { className: "h-[180px] w-full rounded-md" }),
		],
		onFailure: (failure) => [
			ErrorState(h, {
				failure,
				title: "Couldn't load endpoint details",
				onRetry: Message.ClickedRetry({ target: "EndpointPeek" }),
			}),
		],
		onData: (detail) => [
			Typography(h, { size: "2xs", tone: "muted", as: "p" })
				.key("detail-grain")
				.children("The cards below count whole hours, so they can reach past the window's edges."),
			h.div
				.key("detail-grid")
				.class(
					cn(
						"grid grid-cols-1 gap-3 sm:grid-cols-2",
						refreshingClass(AsyncData.isRefreshing(data)),
					),
				)
				.children(
					statusCard(h, inputs, peek.endpoint.spanName),
					distributionCard(h, detail),
					clientsCard(h, detail, peek.endpoint.spanCount),
					bodyCard(h, detail),
				),
			slowestCard(h, detail, inputs),
		],
	})
}

const stepButton = (
	h: H,
	label: string,
	iconName: "ChevronUpIcon" | "ChevronDownIcon",
	isEnabled: boolean,
	step: 1 | -1,
) =>
	IconButton(h, { variant: "outline", label, isDisabled: !isEnabled }, [Icon(h, iconName)]).on(
		"click",
		Message.SteppedEndpoint({ step }),
	)

const header = (h: H, peek: Peek, inputs: PeekInputs) =>
	SheetDetailHeader(h, {
		dialogId: DIALOG_ID,
		kind: [methodLabel(h, peek.endpoint.method, "")],
		title: [peek.endpoint.route],
		description: inputs.scopeLabel,
		meta: [
			// The header's hidden description already reads the scope to screen readers.
			Typography(h, { size: "xs", tone: "muted" })
				.attr("aria-hidden", "true")
				.children(inputs.scopeLabel),
			HStack(h, { gap: "1", align: "center", className: "ml-auto shrink-0" }).children(
				stepButton(h, "Previous endpoint", "ChevronUpIcon", peek.index > 0, -1),
				stepButton(h, "Next endpoint", "ChevronDownIcon", peek.index < Num.decrement(peek.count), 1),
			),
		],
		className: "border-b pb-4",
	})

const footer = (h: H, peek: Peek, inputs: PeekInputs) => {
	const topError = Option.getOrUndefined(
		Arr.findFirst(
			endpointStatusCodes(knownStatusRows(inputs), peek.endpoint.spanName),
			(code) => Number(code.name) >= 400,
		),
	)
	return DialogFooter(
		h,
		"sheet",
		"flex-row items-center justify-between gap-3 border-t sm:justify-between",
	).children(
		HStack(h, { gap: "2" }).children(
			LinkButton(h, { size: "sm", variant: "outline", href: inputs.tracesHref({}) }, [
				"Traces",
				Icon(h, "ArrowRightIcon"),
			]),
			topError === undefined
				? null
				: LinkButton(
						h,
						{
							size: "sm",
							variant: "outline",
							href: inputs.tracesHref({ statusCode: topError.name }),
						},
						[`${topError.name} traces`, Icon(h, "ArrowRightIcon")],
					),
			h.span
				.class("ml-1 hidden items-center gap-1 text-2xs text-muted-foreground sm:inline-flex")
				.children(Kbd(h).children("↑"), Kbd(h).children("↓"), " walk the list"),
		),
		LinkButton(h, { size: "sm", variant: "ghost", href: inputs.alertHref }, [
			Icon(h, "BellIcon"),
			h.span.class("hidden sm:inline").children("Create alert"),
		]).attr("aria-label", "Create alert"),
	)
}

const content = (
	h: H,
	model: Detail,
	peek: Peek,
	inputs: PeekInputs,
): ReadonlyArray<View.Content<Message>> => [
	h.span.attr("hidden", "").onMount(MountEndpointPeekKeys()),
	header(h, peek, inputs),
	DialogPanel(h, "sheet", DIALOG_ID, { className: vstackClass({ gap: "4" }) }).children(
		stats(h, peek, endpointStatusCodes(knownStatusRows(inputs), peek.endpoint.spanName), inputs.seconds),
		charts(h, model, inputs),
		detailSections(h, model, peek, inputs),
	),
	footer(h, peek, inputs),
]

/** The peeked endpoint's buckets: the tab's sparkline read, or the drawer's own for the rest. */
const peekSeries = (model: Detail, spanName: string) =>
	seriesSpanNames(
		AsyncData.getOrElse(model.endpoints, () => []),
		model.sorts.endpoints,
	).includes(spanName)
		? AsyncData.map(model.endpointSeries, (buckets) =>
				Arr.filter(buckets, (bucket) => bucket.spanName === spanName),
			)
		: model.peekSeries

const inputsOf = (model: Detail, peek: Peek | null): PeekInputs => {
	const spanName = peek?.endpoint.spanName ?? ""
	const theme = model.themeColors
	const trace = traceSearch(model.serviceName, model.search, model.window, spanName)
	return {
		series: peek === null ? AsyncData.Idle() : peekSeries(model, spanName),
		bucketSeconds: model.window === null ? 60 : apiBucketSeconds(model.window),
		window: windowMs(model.window),
		statusRows: model.statusBreakdown,
		chartContext:
			theme === null ? null : { theme, timeZone: model.context.timeZone, nowMs: model.nowMs ?? 0 },
		seconds: model.window === null ? 0 : windowSeconds(model.window),
		scopeLabel: scopeLabel(model.serviceName, model.search),
		tracesHref: (filter) =>
			hrefOf(
				AppRoute.Traces({
					search: {
						...trace,
						httpStatusCodes: Option.getOrUndefined(
							Option.map(Option.fromUndefinedOr(filter.statusCode), (statusCode) => [
								statusCode,
							]),
						),
						sortBy: filter.slowest === true ? "durationMs" : undefined,
						sortDir: filter.slowest === true ? "desc" : undefined,
					},
				}),
			),
		alertHref: serviceAlertHref(model.serviceName, model.search, spanName),
		timeZone: model.context.timeZone,
		nowMs: model.nowMs ?? 0,
	}
}

/** The drawer; its content renders only while an endpoint is peeked. */
export const EndpointPeek = (h: H, model: Detail) => {
	const peek = peekOf(model)
	return Dialog(h, {
		key: DIALOG_ID,
		props: { id: DIALOG_ID, kind: "sheet", open: peek !== null, hasTrigger: false, isPopupFocused: true },
		onEmit: (event) => (event._tag === "RequestedClose" ? Message.ClosedEndpoint() : undefined),
		view: (dialog) =>
			DialogPortal(h, dialog, { className: "p-0", side: "right", size: "detail" })?.children(
				peek === null ? [] : content(h, model, peek, inputsOf(model, peek)),
			) ?? h.text(""),
	})
}
