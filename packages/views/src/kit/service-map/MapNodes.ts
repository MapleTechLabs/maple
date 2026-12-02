// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import {
	resolveDbNodeStyle,
	resolvePlanetScaleDbStyle,
	withAlpha,
} from "../../service-map/graph/service-map-db-style"
import { getServiceMapNodeColor, type ServiceNodeData } from "../../service-map/graph/service-map-utils"
import { errorRateLevel } from "@maple/ui/lib/error-rate"
import { EMPTY_VALUE, formatRate } from "@maple/ui/lib/format"
import { formatLag } from "../../charts/planetscale-metric-series"
import { latencyToneClass } from "@maple/ui/lib/latency-tone"
import { formatLatency } from "@maple/ui/lib/format"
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
import { typographyClass } from "../../ui/typography.helpers"
import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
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
	return selected ? { ...base, "box-shadow": `0 0 0 3px ${withAlpha(color, 0.16)}` } : base
}

const podsCell = <M>(h: Html.H<M>, data: ServiceNodeData) =>
	VStack(h, { align: "end", className: "ml-auto gap-px" }).children(
		Eyebrow(h, { variant: "mono", className: "text-4xs" }, ["pods"]),
		data.infra
			? CardTooltipTrigger(h, [
					HStack(h, {
						gap: "1",
						align: "center",
						as: "span",
						className: "text-2xs font-medium tabular-nums text-secondary-foreground",
					}).children(
						Icon(h, "CubeIcon", { size: 10, className: "text-foreground-subtle" }),
						String(data.infra.podCount),
					),
				])
			: Typography(h, { size: "2xs", tone: "faint", numeric: true }).children(EMPTY_VALUE),
	)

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

const serviceNode = <M>(h: Html.H<M>, id: string, data: ServiceNodeData): ReadonlyArray<View.Content<M>> => {
	const {
		label,
		throughput,
		hasSampling,
		errorRate,
		avgLatencyMs,
		selected,
		platform,
		runtime,
		colorMode,
	} = data
	const runtimeInfo = formatRuntime(runtime, platform)
	const accentColor = getServiceMapNodeColor(
		{ label, kind: "service", errorRate, platform },
		colorMode ?? "service",
	)
	const platformIcon = PLATFORM_ICON[platform ?? "none"]
	return [
		...handles(h, id),
		h.div
			.class(
				cn(
					"flex w-56 cursor-pointer overflow-hidden rounded-r-lg border bg-card transition-shadow duration-150",
					selected
						? selectedBorderClass(errorRate)
						: "border-border hover:border-border-strong active:border-border-strong",
				),
			)
			.children(
				h.div.class("w-[3px] shrink-0").attr("style", styleText({ backgroundColor: accentColor })),
				VStack(h, { gap: "2", shrink: true, grow: true, className: "px-3 py-2.5" }).children(
					VStack(h, { gap: "0.5" }).children(
						HStack(h, { gap: "1.5" }).children(
							StatusDot(h, { tone: HEALTH_TONE[errorRateLevel(errorRate)] }),
							CardTooltipTrigger(h, [
								Icon(h, platformIcon.icon, {
									size: 12,
									className: cn(
										"shrink-0",
										!platformIcon.branded && "text-foreground-subtle",
									),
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
					),
					HStack(h, { gap: "4", align: "stretch" }).children(
						CardTooltipTrigger(h, [MetricCell(h, "req/s", rateText(throughput, hasSampling))]),
						ErrCell(h, errorRate),
						AvgCell(h, avgLatencyMs),
						data.infra === undefined && data.runsOn !== undefined ? [] : [podsCell(h, data)],
					),
				),
			),
	]
}

const planetscaleRow = <M>(
	h: Html.H<M>,
	stats: NonNullable<NonNullable<ServiceNodeData["planetscale"]>["stats"]>,
) =>
	HStack(h, { gap: "4", align: "stretch" }).children(
		MetricCell(h, "conns", formatRate(stats.connectionsAvg)),
		MetricCell(
			h,
			"cpu",
			`${stats.cpuMaxPercent.toFixed(0)}%`,
			UTILIZATION_TEXT[utilizationLevel(stats.cpuMaxPercent / 100)],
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

const databaseNode = <M>(h: Html.H<M>, id: string, data: ServiceNodeData): ReadonlyArray<View.Content<M>> => {
	const {
		throughput,
		hasSampling,
		errorRate,
		avgLatencyMs,
		maxLatencyMs,
		p95LatencyMs,
		dbSystem,
		dbNamespace,
		selected,
		planetscale,
	} = data
	const style = planetscale
		? resolvePlanetScaleDbStyle(dbSystem, dbNamespace, planetscale.kind)
		: resolveDbNodeStyle(dbSystem, dbNamespace)
	const { title, badge, color, branded } = style
	const tail = p95LatencyMs ?? maxLatencyMs ?? 0
	return [
		...handles(h, id),
		HStack(h, {
			align: "stretch",
			className:
				"w-56 cursor-pointer overflow-hidden rounded-r-lg border bg-card transition-shadow duration-150",
		})
			.attr("style", styleText(tintedCard(color, 0.12, 0.4, selected)))
			.children(
				h.div.class("w-[3px] shrink-0").attr("style", styleText({ backgroundColor: color })),
				VStack(h, { gap: "2", shrink: true, grow: true, className: "px-3 py-2.5" }).children(
					HStack(h, { gap: "1.5" }).children(
						StatusDot(h, { tone: HEALTH_TONE[errorRateLevel(errorRate)] }),
						CardTooltipTrigger(h, [
							Icon(h, DB_ICON[style.icon], {
								size: 12,
								className: "shrink-0",
								style: branded ? undefined : { color },
							}),
						]),
						Typography(h, { size: "xs", tone: "foreground", weight: "medium", truncate: true })
							.attr("title", title)
							.children(title),
						h.span
							.class("ml-auto shrink-0 text-4xs font-semibold uppercase tracking-caption")
							.attr("style", styleText({ color }))
							.children(badge),
					),
					HStack(h, { gap: "4", align: "stretch" }).children(
						MetricCell(h, "calls/s", rateText(throughput, hasSampling)),
						ErrCell(h, errorRate),
						AvgCell(h, avgLatencyMs),
						MetricCell(
							h,
							p95LatencyMs === undefined ? "max" : "p95",
							formatLatency(tail),
							latencyToneClass(tail, "p95"),
						),
					),
					planetscale?.stats ? [planetscaleRow(h, planetscale.stats)] : [],
				),
			),
	]
}

const namespaceAggregateNode = <M>(
	h: Html.H<M>,
	id: string,
	data: ServiceNodeData,
): ReadonlyArray<View.Content<M>> => {
	const { label, throughput, errorRate, avgLatencyMs, selected, nsMemberCount, colorMode } = data
	const color = getServiceMapNodeColor(data, colorMode ?? "service")
	return [
		...handles(h, id),
		HStack(h, {
			align: "stretch",
			className:
				"w-56 cursor-pointer overflow-hidden rounded-r-lg border border-dashed bg-card transition-shadow duration-150",
		})
			.attr("title", "Collapsed namespace. Click to expand")
			.attr("style", styleText(tintedCard(color, 0.1, 0.55, selected)))
			.children(
				h.div.class("w-[3px] shrink-0").attr("style", styleText({ backgroundColor: color })),
				VStack(h, { gap: "2", shrink: true, grow: true, className: "px-3 py-2.5" }).children(
					HStack(h, { gap: "1.5" }).children(
						StatusDot(h, { tone: HEALTH_TONE[errorRateLevel(errorRate)] }),
						Typography(h, {
							size: "xs",
							tone: "foreground",
							weight: "semibold",
							truncate: true,
							className: "uppercase tracking-caption",
						}).children(label),
						h.span
							.class("ml-auto shrink-0 text-4xs font-semibold uppercase tracking-caption")
							.attr("style", styleText({ color }))
							.children(String(nsMemberCount ?? 0), " services"),
					),
					HStack(h, { gap: "4", align: "stretch" }).children(
						MetricCell(h, "req/s", formatRate(throughput)),
						ErrCell(h, errorRate),
						AvgCell(h, avgLatencyMs),
					),
				),
			),
	]
}

/** The card for the node's kind inside the focus-dim wrapper (Effect UI), as `service-map/map/nodes`. */
export const ServiceMapNode = <M>(h: Html.H<M>, id: string, data: ServiceNodeData) =>
	h.div
		.class(cn("transition-opacity duration-200", data.dimmed && "opacity-25"))
		.children(
			data.kind === "database"
				? databaseNode(h, id, data)
				: data.kind === "namespaceAggregate"
					? namespaceAggregateNode(h, id, data)
					: serviceNode(h, id, data),
		)
