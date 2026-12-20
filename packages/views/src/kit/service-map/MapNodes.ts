import * as Num from "effect/Number"
import {
	resolveDbNodeStyle,
	resolvePlanetScaleDbStyle,
	withAlpha,
} from "../../service-map/graph/service-map-db-style"
import { getServiceMapNodeColor, type ServiceNodeData } from "../../service-map/graph/service-map-utils"
import { errorRateLevel } from "@maple/ui/lib/error-rate"
import { formatRate, formatLatency } from "@maple/ui/lib/format"
import { formatLag } from "../../charts/planetscale-metric-series"
import { latencyToneClass } from "@maple/ui/lib/latency-tone"
import { utilizationLevel } from "@maple/ui/lib/utilization"
import { cn } from "@maple/ui/lib/utils"
import { FlowHandle } from "../flow/FlowCanvas"
import {
	DB_ICON,
	HANDLE_CLASSES,
	HEALTH_TONE,
	identityText,
	PLATFORM_ICON,
	rateText,
	selectedBorderClass,
	UTILIZATION_TEXT,
} from "../../service-map/map/node-card"
import { AvgCell, CardTooltipTrigger, ErrCell, FrameworkIcon, MetricCell } from "./MapNodeCard"
import { formatRuntime } from "../../service-map/map/runtime"
import { typographyClass } from "../typography.helpers"
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { Eyebrow } from "../Eyebrow"
import { Icon } from "../Icon"
import { MiddleTruncate } from "../MiddleTruncate"
import { HStack, VStack } from "../Stack"
import { StatusDot } from "../StatusDot"
import { Typography } from "../Typography"
import { styleText } from "../style-text"

// The service, database and namespace-aggregate node cards, and the wrapper that picks one.

const handles = <M>(h: Html.H<M>, id: string): ReadonlyArray<View.Content<M>> => [
	FlowHandle(h, id, "target", "left", HANDLE_CLASSES),
	FlowHandle(h, id, "source", "right", HANDLE_CLASSES),
]

/** The brand-tinted card of database and collapsed-namespace nodes; the selection adds a halo. */
const tintedCard = (color: string, tint: number, border: number, selected: boolean | undefined) => {
	const base = {
		"background-image": `linear-gradient(${withAlpha(color, tint)}, ${withAlpha(color, tint)})`,
		"border-color": selected ? color : withAlpha(color, border),
	}
	return selected ? { ...base, "--map-selection": withAlpha(color, 0.16) } : base
}

type Throughput = Pick<ServiceNodeData, "kind" | "throughput" | "hasSampling">

const rateUnit = (data: Throughput) => (data.kind === "database" ? "calls/s" : "req/s")

const throughputRow = <M>(h: Html.H<M>, data: ServiceNodeData, peak: Throughput | undefined) => {
	if (!peak || peak.throughput <= 0) {
		return Typography(h, { size: "2xs", tone: "muted" }).children("No traffic in this window")
	}
	const color = getServiceMapNodeColor(data, data.colorMode ?? "service")
	const fraction = Num.divideUnsafe(Num.ReducerMax.combine(0, data.throughput), peak.throughput)
	const value = rateText(data.throughput, data.hasSampling)
	const unit = rateUnit(data)
	const peakText = `${rateText(peak.throughput, peak.hasSampling)} ${rateUnit(peak)}`
	return HStack(h, { gap: "2", justify: "between" })
		.attrs({
			title:
				data.kind === "namespaceAggregate"
					? undefined
					: `${data.hasSampling ? "Estimated throughput" : "Throughput"} · busiest node on this map ${peakText}`,
		})
		.children(
			HStack(h, { align: "baseline", gap: "1", className: "whitespace-nowrap" }).children(
				h.span.class("text-sm font-semibold tabular-nums text-foreground").children(value),
				h.span.class("text-2xs text-muted-foreground").children(unit),
			),
			h.div
				.class("w-24 h-1.5 rounded-full overflow-hidden bg-foreground/10")
				.attrs({
					role: "meter",
					"aria-label": "Throughput relative to the busiest node",
					"aria-valuemin": "0",
					"aria-valuemax": String(peak.throughput),
					"aria-valuenow": String(data.throughput),
					"aria-valuetext": `${value} ${unit}, busiest node ${peakText}`,
				})
				.children(
					h.div
						.class("h-full rounded-full motion-safe:transition-[width] motion-safe:duration-200")
						.attr(
							"style",
							styleText({ width: `${Num.multiply(fraction, 100)}%`, backgroundColor: color }),
						),
				),
		)
}

/** What kind of service this is and its framework, under the name; the service panel shows why. */
const identityLine = <M>(h: Html.H<M>, data: ServiceNodeData): ReadonlyArray<View.Content<M>> => {
	const text = identityText(data.identity)
	return text === null
		? []
		: [
				HStack(h, { gap: "1.5", className: "min-w-0" }).children(
					FrameworkIcon(h, data.identity, 12),
					Typography(h, { size: "2xs", tone: "muted", truncate: true }).children(text),
				),
			]
}

const serviceHeader = <M>(h: Html.H<M>, data: ServiceNodeData) => {
	const { label, errorRate, platform, runtime } = data
	const runtimeInfo = formatRuntime(runtime, platform)
	const platformIcon = PLATFORM_ICON[platform ?? "none"]
	return VStack(h, { gap: "0.5" }).children(
		HStack(h, { gap: "1.5" }).children(
			StatusDot(h, { tone: HEALTH_TONE[errorRateLevel(errorRate)] }),
			CardTooltipTrigger(h, [
				Icon(h, platformIcon.icon, {
					size: 12,
					className: cn("shrink-0", !platformIcon.branded && "text-foreground-subtle"),
				}),
			]),
			MiddleTruncate(h, {
				text: label,
				tail: 12,
				className: typographyClass({
					size: "xs",
					tone: "foreground",
					weight: "medium",
				}),
			}),
			runtimeInfo === null
				? []
				: [
						runtimeInfo.icon === null
							? Eyebrow(
									h,
									{
										variant: "mono",
										className: "shrink-0 text-4xs",
									},
									[runtimeInfo.short],
								)
							: CardTooltipTrigger(h, [
									Icon(h, runtimeInfo.icon, {
										size: 12,
										className: "shrink-0 text-foreground-subtle",
									}),
								]),
					],
		),
		identityLine(h, data),
	)
}

const planetscaleRow = <M>(
	h: Html.H<M>,
	stats: NonNullable<NonNullable<ServiceNodeData["planetscale"]>["stats"]>,
) =>
	HStack(h, { gap: "2", wrap: true }).children(
		MetricCell(h, "conns", formatRate(stats.connectionsAvg)),
		MetricCell(
			h,
			"cpu",
			`${stats.cpuMaxPercent.toFixed(0)}%`,
			UTILIZATION_TEXT[utilizationLevel(Num.divideUnsafe(stats.cpuMaxPercent, 100))],
		),
		MetricCell(
			h,
			"lag",
			formatLag(stats.replicaLagMaxSeconds),
			stats.replicaLagMaxSeconds > 10
				? "text-severity-error"
				: stats.replicaLagMaxSeconds > 1
					? "text-severity-warn"
					: undefined,
		),
	)

const cardClass = "w-56 cursor-pointer overflow-hidden rounded-xl border bg-card px-3 py-2.5 shadow-raised"

/** Optional inline action supplied by the host for a service, kept out of the layout graph. */
export type ServiceCardAction<M> = (h: Html.H<M>, service: string) => View.Content<M> | null

const card = <M>(
	h: Html.H<M>,
	data: ServiceNodeData,
	peak: Throughput | undefined,
	serviceAction?: ServiceCardAction<M>,
) => {
	const {
		errorRate,
		avgLatencyMs,
		selected,
		dbSystem,
		dbNamespace,
		planetscale,
		p95LatencyMs,
		maxLatencyMs,
	} = data
	if (data.declaredOnly) {
		return VStack(h, {
			gap: "1.5",
			className: cn(cardClass, "border-dashed", selected ? "border-primary" : "border-border-strong"),
		}).children(
			HStack(h, { gap: "1.5", className: "text-xs font-medium" }).children(
				Icon(h, "ConnectionIcon", { size: 12, className: "shrink-0 text-muted-foreground" }),
				MiddleTruncate(h, { text: data.label, tail: 12 }),
			),
			HStack(h, { gap: "2", className: "text-2xs text-muted-foreground" }).children(
				"No spans in this window",
				serviceAction?.(h, data.label) ?? null,
			),
		)
	}
	const health = StatusDot(h, { tone: HEALTH_TONE[errorRateLevel(errorRate)] })
	const rate = throughputRow(h, data, peak)
	const metrics = (...extra: ReadonlyArray<View.Content<M> | null>) =>
		HStack(h, { gap: "2.5", wrap: true, className: "whitespace-nowrap" }).children(
			ErrCell(h, errorRate),
			data.kind !== "service"
				? AvgCell(h, avgLatencyMs)
				: data.hasMultipleEnvironments === true
					? MetricCell(
							h,
							"wtd avg p50",
							formatLatency(avgLatencyMs),
							latencyToneClass(avgLatencyMs, "p50"),
						).attr("title", "Throughput-weighted average of environment medians")
					: MetricCell(
							h,
							"p50",
							formatLatency(avgLatencyMs),
							latencyToneClass(avgLatencyMs, "p50"),
						),
			extra,
		)
	if (data.kind === "database") {
		const style = planetscale
			? resolvePlanetScaleDbStyle(dbSystem, dbNamespace, planetscale.kind)
			: resolveDbNodeStyle(dbSystem, dbNamespace)
		const { title, badge, color, branded } = style
		const tail = p95LatencyMs ?? maxLatencyMs ?? 0
		return VStack(h, { gap: "2", className: cn(cardClass, selected && "shadow-map-selected") })
			.attr("style", styleText(tintedCard(color, 0.06, 0.35, selected)))
			.children(
				HStack(h, { gap: "1.5" }).children(
					health,
					Icon(h, DB_ICON[style.icon], {
						size: 14,
						className: "shrink-0",
						style: branded ? undefined : { color },
					}),
					Typography(h, { size: "xs", tone: "foreground", weight: "medium", truncate: true })
						.attr("title", title)
						.children(title),
					h.span
						.class(
							"ml-auto shrink-0 text-4xs font-semibold uppercase tracking-caption text-muted-foreground",
						)
						.children(badge),
				),
				rate,
				metrics(
					MetricCell(
						h,
						p95LatencyMs === undefined ? "max" : "p95",
						formatLatency(tail),
						latencyToneClass(tail, "p95"),
					),
				),
				planetscale?.stats ? [planetscaleRow(h, planetscale.stats)] : [],
			)
	}
	if (data.kind === "namespaceAggregate") {
		const color = getServiceMapNodeColor(data, data.colorMode ?? "service")
		return VStack(h, {
			gap: "2",
			className: cn(cardClass, "border-dashed", selected && "shadow-map-selected"),
		})
			.attr("title", "Collapsed namespace. Click to expand")
			.attr("style", styleText(tintedCard(color, 0.1, 0.55, selected)))
			.children(
				HStack(h, { gap: "1.5" }).children(
					health,
					Typography(h, {
						size: "xs",
						tone: "foreground",
						weight: "semibold",
						truncate: true,
						className: "uppercase tracking-caption",
					}).children(data.label),
					h.span
						.class("ml-auto shrink-0 text-4xs font-semibold uppercase tracking-caption")
						.attr("style", styleText({ color }))
						.children(String(data.nsMemberCount ?? 0), " services"),
				),
				rate,
				metrics(),
			)
	}
	return VStack(h, {
		gap: "2",
		className: cn(
			cardClass,
			selected
				? selectedBorderClass(errorRate)
				: "border-border hover:border-border-strong active:border-border-strong",
		),
	}).children(
		serviceHeader(h, data),
		rate,
		metrics(
			data.infra
				? HStack(h, { gap: "1", className: "ml-auto text-2xs tabular-nums text-muted-foreground" })
						.attr("title", "Pods")
						.children(Icon(h, "CubeIcon", { size: 11 }), String(data.infra.podCount))
				: null,
			serviceAction?.(h, data.label) ?? null,
		),
	)
}

/** The card for the node's kind inside the focus-dim wrapper. */
export const ServiceMapNode = <M>(
	h: Html.H<M>,
	id: string,
	data: ServiceNodeData,
	peak: Throughput | undefined,
	serviceAction?: ServiceCardAction<M>,
) =>
	h.div
		.class(cn("transition-opacity duration-200", data.dimmed && "opacity-25"))
		.children(...handles(h, id), card(h, data, peak, serviceAction))
