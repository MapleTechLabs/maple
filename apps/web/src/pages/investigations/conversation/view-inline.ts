// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { LaneLink } from "@maple/views/kit/LaneLink"
import { encodeJson } from "@maple/views/data/request-key"
import { Number as Num, Array as Arr, String as Str } from "effect"
import type {
	AnnotationSegment,
	InlineErrorData,
	InlineLogData,
	InlineServiceData,
	InlineTraceData,
} from "@maple/domain/chat-annotations"
import { errorRateClass } from "@maple/ui/lib/error-rate"
import { formatErrorRate, formatNumber } from "@maple/ui/lib/format"
import { getSeverityColor, getSeverityInk } from "@maple/ui/lib/severity"
import { cn } from "@maple/ui/lib/utils"
import { formatTimeInTimezone, normalizeTimestampInput } from "@maple/ui/lib/timezone-format"
import { typographyClass } from "@maple/views/kit/typography.helpers"
import { HStack, VStack } from "@maple/views/kit/Stack"
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { styleText } from "@maple/views/kit/style-text"
import { Badge, BadgeLink } from "@maple/views/kit/Display"
import { Icon } from "@maple/views/kit/Icon"
import { Timestamp } from "@maple/views/kit/Timestamp"
import { TruncatedId } from "@maple/views/kit/TruncatedId"
import { TruncatedText } from "@maple/views/kit/TruncatedText"
import { Typography } from "@maple/views/kit/Typography"
import { LatencyValue } from "@maple/views/kit/Values"

// The inline reference cards: a service, an error
// fingerprint, a trace and a log line the model wrote as `<<maple:…>>`.

const SHELL =
	"@container/inline flex w-full flex-col gap-1 rounded-md border border-border bg-muted px-3 py-2"
const LINK_SHELL =
	"hover:border-border-strong active:border-border-strong hover:bg-surface-sunken active:bg-surface-sunken focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
const META = { shrink: true, wrap: true, gap: "1", className: "ps-6" } as const

const cardClass = (interactive: boolean): string => cn(SHELL, interactive && LINK_SHELL)

const chevron = <M>(h: Html.H<M>) =>
	Icon(h, "ChevronRightIcon", {
		className: "size-3.5 shrink-0 text-foreground-faint group-hover/inline:text-muted-foreground",
	})

const metric = <M>(
	h: Html.H<M>,
	options: Readonly<{ width: string; tone?: string; unit?: string; className?: string }>,
	children: ReadonlyArray<View.Content<M> | string>,
) =>
	h.span
		.class(
			cn(
				"shrink-0 whitespace-nowrap text-right text-xs tabular-nums",
				options.width,
				options.tone,
				options.className,
			),
		)
		.children(
			children,
			options.unit === undefined
				? []
				: [h.span.class("ms-1 font-sans text-muted-foreground").children(options.unit)],
		)

const serviceChips = <M>(h: Html.H<M>, services: ReadonlyArray<string>): ReadonlyArray<View.Content<M>> => {
	const shown = services.slice(0, 4)
	return [
		...Arr.map(shown, (service) =>
			Badge(h, { variant: "meta", size: "dense", className: "min-w-0 px-1.5" })
				.attr("title", service)
				.children(Typography(h, { truncate: true }).children(service)),
		),
		...(services.length > shown.length
			? [
					Typography(h, { size: "2xs", tone: "subtle", className: "shrink-0" }).children(
						"+",
						String(Num.subtract(services.length, shown.length)),
					),
				]
			: []),
	]
}

/** A card that opens its subject in a new tab. */
const linkCard = <M>(h: Html.H<M>, href: string, children: ReadonlyArray<View.Content<M>>) =>
	LaneLink(h, { href: href, isSelected: false, className: cn("group/inline", cardClass(true)) })
		.attrs({ target: "_blank", rel: "noreferrer" })
		.children(children)

const inlineService = <M>(h: Html.H<M>, data: InlineServiceData) =>
	linkCard(h, `/services/${encodeURIComponent(data.name)}`, [
		HStack(h, { gap: "2.5", shrink: true }).children(
			Icon(h, "ServerIcon", {
				className: typographyClass({ tone: "muted", className: "size-3.5 shrink-0" }),
			}),
			TruncatedText(h, { text: data.name, className: "flex-1 text-xs font-medium text-foreground" }, [
				data.name,
			]),
			data.throughputRpm == null
				? []
				: [
						metric(
							h,
							{
								width: "min-w-20",
								unit: "rpm",
								tone: "text-muted-foreground",
								className: "hidden @[26rem]/inline:inline",
							},
							[formatNumber(data.throughputRpm)],
						),
					],
			data.errorRate == null
				? []
				: [
						metric(
							h,
							{
								width: "min-w-14",
								unit: "err",
								tone: errorRateClass(Num.divideUnsafe(data.errorRate, 100)),
							},
							[formatErrorRate(Num.divideUnsafe(data.errorRate, 100))],
						),
					],
			data.p99Ms != null
				? [
						metric(h, { width: "min-w-16", unit: "p99" }, [
							LatencyValue(h, { ms: data.p99Ms, scale: "p99" }),
						]),
					]
				: data.p95Ms != null
					? [
							metric(h, { width: "min-w-16", unit: "p95" }, [
								LatencyValue(h, { ms: data.p95Ms, scale: "p95" }),
							]),
						]
					: [],
			chevron(h),
		),
	])

const inlineError = <M>(h: Html.H<M>, data: InlineErrorData) => {
	const services = data.affectedServices ?? []
	return VStack(h, { gap: "1", className: cardClass(false) }).children(
		HStack(h, { gap: "2.5", shrink: true }).children(
			Icon(h, "CircleWarningIcon", { className: "size-3.5 shrink-0 text-severity-error" }),
			TruncatedText(h, { text: data.errorType, className: "flex-1 text-xs text-foreground" }, [
				data.errorType,
			]),
			data.count == null
				? []
				: [
						metric(h, { width: "min-w-12", unit: "events", tone: "text-severity-error" }, [
							formatNumber(data.count),
						]),
					],
		),
		services.length === 0 ? [] : [HStack(h, META).children(serviceChips(h, services))],
	)
}

const inlineTrace = <M>(h: Html.H<M>, data: InlineTraceData) =>
	linkCard(h, `/traces/${encodeURIComponent(data.id)}`, [
		HStack(h, { gap: "2.5", shrink: true }).children(
			Icon(h, "PulseIcon", {
				className: cn(
					"size-3.5 shrink-0",
					data.hasError ? "text-severity-error" : "text-muted-foreground",
				),
			}),
			h.span
				.class("min-w-0 flex-1 truncate text-xs font-medium text-foreground")
				.attr("title", data.name)
				.children(data.name),
			data.spanCount == null
				? []
				: [
						metric(
							h,
							{
								width: "min-w-12",
								unit: "spans",
								tone: "text-muted-foreground",
								className: "hidden @[26rem]/inline:inline",
							},
							[String(data.spanCount)],
						),
					],
			metric(h, { width: "min-w-14" }, [LatencyValue(h, { ms: data.durationMs, scale: "p99" })]),
			chevron(h),
		),
		HStack(h, META).children(
			TruncatedId(h, {
				value: data.id,
				kind: "trace",
				length: 12,
				className: typographyClass({ size: "2xs", tone: "subtle", className: "shrink-0" }),
			}),
			serviceChips(h, data.services ?? []),
		),
	])

/** `SeverityBadge`: the severity's own colour on a 10% wash of it. */
const severityBadge = <M>(h: Html.H<M>, severity: string) => {
	const label = Str.trim(severity) === "" ? "UNSET" : severity
	const color = getSeverityColor(label)
	return Badge(h, { variant: "secondary", size: "xs", mono: true, caps: true, className: "shrink-0" })
		.attr(
			"style",
			styleText({
				color: getSeverityInk(label),
				backgroundColor: `color-mix(in oklch, ${color} 10%, transparent)`,
			}),
		)
		.children(label)
}

const inlineLog = <M>(h: Html.H<M>, data: InlineLogData, timeZone: string, nowMs: number) =>
	VStack(h, { gap: "1", className: cardClass(false) }).children(
		HStack(h, { gap: "2.5", shrink: true }).children(
			severityBadge(h, data.severity),
			data.serviceName
				? [
						h.span
							.class("max-w-40 shrink-0 truncate text-xs text-muted-foreground")
							.children(data.serviceName),
					]
				: [],
			TruncatedText(h, { text: data.body, className: "flex-1 text-xs text-foreground" }, [data.body]),
			data.timestamp
				? [
						Timestamp(h, {
							value: normalizeTimestampInput(data.timestamp),
							timeZone,
							nowMs,
							label: formatTimeInTimezone(normalizeTimestampInput(data.timestamp), {
								timeZone,
								withSeconds: true,
							}),
							className: typographyClass({
								size: "2xs",
								tone: "muted",
								mono: true,
								className: "shrink-0",
							}),
						}),
					]
				: [],
			data.traceId
				? [
						BadgeLink(h, {
							variant: "muted",
							size: "dense",
							weight: "normal",
							className: "h-auto shrink-0 px-1.5 py-0.5 sm:h-auto",
							href: `/traces/${encodeURIComponent(data.traceId)}${data.timestamp ? `?t=${encodeURIComponent(encodeJson(data.timestamp))}` : ""}`,
						})
							.attrs({ target: "_blank", rel: "noreferrer", title: data.traceId })
							.children("trace"),
					]
				: [],
		),
	)

export const InlineCard = <M>(
	h: Html.H<M>,
	segment: Exclude<AnnotationSegment, { type: "text" }>,
	timeZone: string,
	nowMs: number,
) => {
	switch (segment.type) {
		case "service":
			return inlineService(h, segment.data)
		case "error":
			return inlineError(h, segment.data)
		case "trace":
			return inlineTrace(h, segment.data)
		case "log":
			return inlineLog(h, segment.data, timeZone, nowMs)
	}
}
