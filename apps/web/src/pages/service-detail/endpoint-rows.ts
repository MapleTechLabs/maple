// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { EMPTY_VALUE } from "@maple/ui/lib/empty-value"
import { type EndpointGroup, type EndpointSort, groupEndpoints, leafLabel } from "./endpoint-grouping"
import {
	countLabel,
	formatBytes,
	formatErrorRate,
	formatLatency,
	formatNumber,
	formatRate,
} from "@maple/ui/lib/format"
import { TONE_FILL, TONE_TEXT } from "@maple/ui/lib/tone"
import { cn } from "@maple/ui/lib/utils"
import type { ThemeColors } from "@maple/views/charts/theme-colors"
import { NIL_VALUE } from "@maple/views/kit/values.helpers"
import { callsPerSecond } from "./derive"
import { knownStatusMix, serverShare, type StatusMix } from "./derive-api"
import { ServiceDetailMessage as Message } from "./messages"
import type { Endpoint } from "./data"
import { ApiSparkline, SPARK_TOKENS } from "./ApiCharts"
import { Number as Num, Array as Arr, Option } from "effect"
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { styleText } from "@maple/views/kit/style-text"
import { Button } from "@maple/views/kit/Button"
import { Badge } from "@maple/views/kit/Display"
import { Icon } from "@maple/views/kit/Icon"
import { Pressable } from "@maple/views/kit/Pressable"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { TableCell, TableRow } from "@maple/views/kit/Table"
import { TruncatedText } from "@maple/views/kit/TruncatedText"
import { Typography } from "@maple/views/kit/Typography"
import { EmptyValue, LatencyValue, Measure } from "@maple/views/kit/Values"

// The API tab's endpoint rows and group rows, as the Foldkit page's `view-api`.

type H = Html.H<Message>

/** Below `md` the table keeps the endpoint, its rate, 4xx share and p95; the rest hide. */
export const COLUMN = {
	rate: "w-14 md:w-44",
	mix: "w-12 md:w-44",
	err: "hidden w-20 md:table-cell",
	p50: "hidden w-20 md:table-cell",
	p95: "w-16 md:w-20",
	p99: "hidden w-20 md:table-cell",
	body: "hidden w-24 md:table-cell",
	chevron: "w-6 md:w-10",
} as const

export const COLUMN_COUNT = 9

/** What every row reads besides its endpoint. */
export type RowContext = Readonly<{
	seconds: number
	/** Per span name, the request rate per bucket for the sparkline. */
	sparks: ReadonlyMap<string, ReadonlyArray<number>>
	theme: ThemeColors | null
	selected: string | undefined
	slowest: string | null
	/** Every listed endpoint uses one method, so its tint would repeat on every row and say nothing. */
	isOneMethod: boolean
}>

const methodTone = (method: string): string =>
	method === "POST" || method === "PUT" || method === "PATCH"
		? "text-severity-warn"
		: method === "DELETE"
			? "text-severity-error"
			: "text-muted-foreground"

export const methodLabel = <M>(h: Html.H<M>, method: string, className = "w-10", isTinted = true) =>
	h.span
		.class(
			cn(
				"shrink-0 text-2xs font-medium uppercase",
				isTinted ? methodTone(method) : "text-muted-foreground",
				className,
			),
		)
		.children(method)

const COLLAPSED_COPY = {
	unrouted: {
		label: "Unrouted paths",
		explainer: "URL paths rather than route templates. Each distinct id counts as its own endpoint.",
	},
	probes: {
		label: "Scanner probes",
		explainer:
			"Paths no route matched, in the shape bots scan for. Kept out of the endpoint list, not deleted.",
	},
} as const

const numeric = "text-right align-middle tabular-nums"

/** The 2xx/4xx/5xx bar; an unknown mix (rows older than the counters) is an empty track. */
export const statusMixBar = <M>(h: Html.H<M>, mix: StatusMix | null, className = "w-24") =>
	HStack(h, {
		align: "stretch",
		className: cn("h-1.5 shrink-0 overflow-hidden rounded-full bg-muted", className),
	})
		.attr(
			"title",
			mix === null
				? "No status codes recorded in this window"
				: `2xx ${formatErrorRate(mix.ok)} · 4xx ${formatErrorRate(mix.client)} · 5xx ${formatErrorRate(mix.server)}`,
		)
		.children(
			mix === null
				? []
				: [
						h.div
							.class(cn("h-full", TONE_FILL.ok))
							.attr("style", styleText({ width: `${Num.multiply(mix.ok, 100)}%` })),
						h.div
							.class(cn("h-full", TONE_FILL.warn))
							.attr("style", styleText({ width: `${Num.multiply(mix.client, 100)}%` })),
						h.div
							.class(cn("h-full", TONE_FILL.crit))
							.attr("style", styleText({ width: `${Num.multiply(mix.server, 100)}%` })),
					],
		)

/** A share as the table prints it: zero and unknown in the nil grey, anything else toned. */
const shareText = (h: H, share: number | null, tone: string) =>
	share === null
		? EmptyValue(h)
		: h.span.class(share === 0 ? NIL_VALUE : tone).children(formatErrorRate(share))

const rateText = (endpoint: Endpoint, seconds: number) =>
	formatRate(callsPerSecond(endpoint.estimatedSpanCount, seconds))

// The "slowest" tag on the route carries the highlight; the latency cells stay plain.
const latencyCell = (h: H, ms: number, scale: "p50" | "p95" | "p99", width: string) =>
	TableCell(h, cn(numeric, "py-0 pr-0", width)).children(
		LatencyValue(h, { ms, scale, className: "text-ui" }),
	)

const endpointRow = (
	h: H,
	endpoint: Endpoint,
	stem: string,
	context: RowContext,
	/** A sibling shares this row's route, so only the method tells them apart. */
	isRouteShared = false,
) => {
	const { head, tail } = leafLabel(endpoint.route, stem)
	const mix = knownStatusMix(endpoint)
	const isSelected = context.selected === endpoint.spanName
	const isSlowest = context.slowest === endpoint.spanName
	const isQuiet = callsPerSecond(endpoint.estimatedSpanCount, context.seconds) < 0.1
	return TableRow(
		h,
		cn(
			"group/row h-11 cursor-pointer border-b text-ui last:border-b-0 has-[button:focus-visible]:ring-1 has-[button:focus-visible]:ring-ring has-[button:focus-visible]:ring-inset",
			isSelected ? "bg-surface-strong" : "hover:bg-surface-sunken active:bg-surface-sunken",
		),
	)
		.key(endpoint.spanName)
		.on("click", Message.ClickedEndpoint({ spanName: endpoint.spanName }))
		.children(
			TableCell(h, cn("max-w-0 py-0 align-middle", stem.length > 0 ? "pl-6 md:pl-9" : "pl-4")).children(
				HStack(h, { gap: "3", shrink: true }).children(
					Pressable(h, { label: `Open ${endpoint.spanName}`, className: "sr-only" }).attrs({
						"aria-haspopup": "dialog",
						"aria-expanded": isSelected ? "true" : "false",
					}),
					methodLabel(
						h,
						endpoint.method,
						// Narrow screens drop the method unless a sibling shares the route.
						isRouteShared ? "w-9 md:w-10" : "hidden w-10 md:inline-block",
						!context.isOneMethod,
					),
					TruncatedText(h, { text: endpoint.route, className: "text-ui" }, [
						...(head.length > 0
							? [
									h.span
										.class(
											cn(
												"text-muted-foreground",
												stem.length > 0 && "hidden md:inline",
											),
										)
										.children(head),
								]
							: []),
						h.span
							.class(
								cn(
									"text-foreground",
									isRouteShared && tail === "(index)" && "hidden md:inline",
								),
							)
							.children(tail),
					]),
					isSlowest
						? [
								Badge(h, {
									variant: "muted",
									size: "xs",
									className: "hidden px-1.5 md:inline-flex",
									textTone: "warn",
								}).children("slowest"),
							]
						: [],
				),
			),
			TableCell(h, cn(numeric, "py-0 pr-0", COLUMN.rate)).children(
				HStack(h, { gap: "3", align: "center", justify: "end" }).children(
					h.div.class("hidden h-5 w-24 md:block").children(
						context.theme === null
							? []
							: [
									ApiSparkline(h, {
										chartId: `endpoint-${endpoint.spanName}`,
										values: context.sparks.get(endpoint.spanName) ?? [],
										token: SPARK_TOKENS.requests,
										theme: context.theme,
										className: cn("h-5 w-24", isQuiet && "opacity-60"),
										onMessage: (message) =>
											Message.GotChart({ chartId: "sparkline", message }),
									}),
								],
					),
					h.span
						.class(cn("w-12 text-right", isQuiet ? "text-muted-foreground" : "text-foreground"))
						.attr(
							"title",
							endpoint.estimatedSpanCount > endpoint.spanCount
								? "Estimated from sampled traces"
								: undefined,
						)
						.children(rateText(endpoint, context.seconds)),
				),
			),
			TableCell(h, cn(numeric, "py-0 pr-0", COLUMN.mix)).children(
				HStack(h, { gap: "3", align: "center", justify: "end" }).children(
					statusMixBar(h, mix, "hidden w-24 md:flex"),
					h.span
						.class("w-12 text-right")
						.children(shareText(h, mix?.client ?? null, TONE_TEXT.warn)),
				),
			),
			TableCell(h, cn(numeric, "py-0 pr-0", COLUMN.err)).children(
				shareText(h, serverShare(endpoint), TONE_TEXT.crit),
			),
			latencyCell(h, endpoint.p50DurationMs, "p50", COLUMN.p50),
			latencyCell(h, endpoint.p95DurationMs, "p95", COLUMN.p95),
			latencyCell(h, endpoint.p99DurationMs, "p99", COLUMN.p99),
			TableCell(h, cn(numeric, "py-0 pr-0 text-muted-foreground", COLUMN.body)).children(
				endpoint.requestBodyCount === 0
					? [EmptyValue(h)]
					: Measure(
							h,
							formatBytes(
								Num.divideUnsafe(endpoint.requestBodyBytes, endpoint.requestBodyCount),
							),
							"text-foreground-subtle",
						),
			),
			TableCell(h, cn("py-0 pr-4 align-middle", COLUMN.chevron)).children(
				Icon(h, "ChevronRightIcon", {
					size: 16,
					className: cn("ml-auto", isSelected ? "text-foreground" : "text-muted-foreground"),
				}),
			),
		)
}

/** The group's totals; p95/p99 are the worst in the group. */
const groupHeaderRow = (
	h: H,
	options: Readonly<{
		title: string
		count: string
		group: EndpointGroup<Endpoint>
		seconds: number
		muted: boolean
	}>,
) => {
	const { group } = options
	const sum = (pick: (endpoint: Endpoint) => number) =>
		Arr.reduce(group.endpoints, 0, (acc, endpoint) => Num.sum(acc, pick(endpoint)))
	const mix = knownStatusMix({
		httpClassifiedSpanCount: sum((endpoint) => endpoint.httpClassifiedSpanCount),
		httpStatusCount: sum((endpoint) => endpoint.httpStatusCount),
		http4xxCount: sum((endpoint) => endpoint.http4xxCount),
		http5xxCount: sum((endpoint) => endpoint.http5xxCount),
	})
	const cell = (text: string, width: string, tone?: string) =>
		TableCell(h, cn(numeric, "py-0 pr-0 text-2xs text-muted-foreground", tone, width)).children(
			text === EMPTY_VALUE
				? [EmptyValue(h)]
				: Measure(h, text, tone === undefined ? "text-foreground-subtle" : null),
		)
	return TableRow(
		h,
		"h-10 border-b bg-surface-sunken hover:bg-surface-strong active:bg-surface-strong",
	).children(
		TableCell(h, "max-w-0 py-0 pl-4 align-middle").children(
			HStack(h, { gap: "2", shrink: true }).children(
				Icon(h, "ChevronDownIcon", {
					size: 14,
					className: "hidden shrink-0 text-muted-foreground md:block",
				}),
				h.span
					.class(
						cn("truncate text-ui", options.muted ? "text-muted-foreground" : "text-foreground"),
					)
					.attr("title", options.title)
					.children(options.title),
				h.span
					.class("hidden shrink-0 text-2xs text-muted-foreground md:inline")
					.children(options.count),
			),
		),
		cell(formatRate(callsPerSecond(group.totals.estimatedSpanCount, options.seconds)), COLUMN.rate),
		cell(mix === null ? EMPTY_VALUE : formatErrorRate(mix.client), COLUMN.mix),
		cell(
			formatErrorRate(mix === null ? group.totals.errorRate : mix.server),
			COLUMN.err,
			(mix === null ? group.totals.errorRate : mix.server) > 0 ? TONE_TEXT.crit : undefined,
		),
		cell(EMPTY_VALUE, COLUMN.p50),
		cell(formatLatencyText(group.totals.p95DurationMs), COLUMN.p95),
		cell(formatLatencyText(group.totals.p99DurationMs), COLUMN.p99),
		cell(EMPTY_VALUE, COLUMN.body),
		TableCell(h, COLUMN.chevron),
	)
}

const formatLatencyText = (ms: number) => (ms > 0 ? formatLatency(ms) : EMPTY_VALUE)

/** Whether a sibling in the group serves the same route, so only the method tells them apart. */
const sharesRoute = (endpoints: ReadonlyArray<Endpoint>, endpoint: Endpoint) =>
	Arr.some(endpoints, (other) => other !== endpoint && other.route === endpoint.route)

/** A collapsed bucket with its explainer, or a stem header and its rows. */
export const groupRows = (
	h: H,
	group: EndpointGroup<Endpoint>,
	context: RowContext,
	isExpanded: boolean,
): ReadonlyArray<View.Content<Message>> => {
	if (group.kind === "unrouted" || group.kind === "probes") {
		const copy = COLLAPSED_COPY[group.kind]
		const sample = Arr.map(group.endpoints.slice(0, 2), (endpoint) => endpoint.route)
		const remaining = Num.subtract(group.endpoints.length, sample.length)
		return [
			groupHeaderRow(h, {
				title: copy.label,
				count: countLabel(group.endpoints.length, "path"),
				group,
				seconds: context.seconds,
				muted: true,
			}),
			TableRow(h, "border-b hover:bg-transparent active:bg-transparent").children(
				TableCell(h, "py-2.5 pl-4 pr-4")
					.attr("colspan", String(COLUMN_COUNT))
					.children(
						HStack(h, { gap: "4" }).children(
							VStack(h, { gap: "0.5", shrink: true, grow: true }).children(
								Typography(h, { size: "xs", tone: "muted" }).children(copy.explainer),
								Typography(h, { size: "2xs", tone: "faint", truncate: true }).children(
									Arr.join(sample, "  ·  "),
									remaining > 0 ? `  ·  ${formatNumber(remaining)} more` : "",
								),
							),
							Button(h, { variant: "outline", size: "sm", className: "shrink-0" }, [
								isExpanded ? "Hide" : "Show anyway",
							]).on("click", Message.ClickedToggleEndpointGroup({ kind: group.kind })),
						),
					),
			),
			...(isExpanded
				? Arr.map(group.endpoints, (endpoint) =>
						endpointRow(h, endpoint, "", context, sharesRoute(group.endpoints, endpoint)),
					)
				: []),
		]
	}
	return [
		...(group.kind === "stem"
			? [
					groupHeaderRow(h, {
						title: group.stem,
						count: countLabel(group.endpoints.length, "endpoint"),
						group,
						seconds: context.seconds,
						muted: false,
					}),
				]
			: []),
		...Arr.map(group.endpoints, (endpoint) =>
			endpointRow(h, endpoint, group.stem, context, sharesRoute(group.endpoints, endpoint)),
		),
	]
}

export const groupsOf = (
	endpoints: ReadonlyArray<Endpoint>,
	sort: { key: string | null; dir: "asc" | "desc" },
): ReadonlyArray<EndpointGroup<Endpoint>> => groupEndpoints(endpoints, endpointSortOf(sort.key), sort.dir)

/** The rows in screen order (collapsed buckets only when opened): what the drawer steps through. */
export const visibleEndpoints = (
	groups: ReadonlyArray<EndpointGroup<Endpoint>>,
	expanded: ReadonlyArray<string>,
): ReadonlyArray<Endpoint> =>
	Arr.flatMap(groups, (group) =>
		(group.kind === "unrouted" || group.kind === "probes") && !expanded.includes(group.kind)
			? []
			: group.endpoints,
	)

const ENDPOINT_SORTS: ReadonlyArray<EndpointSort> = ["traffic", "path", "errorRate", "p50", "p95", "p99"]
const endpointSortOf = (key: string | null): EndpointSort =>
	Option.getOrElse(
		Arr.findFirst(ENDPOINT_SORTS, (sort) => sort === key),
		(): EndpointSort => "traffic",
	)
