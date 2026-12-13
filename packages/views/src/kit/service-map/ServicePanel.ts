// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { FRAMEWORKS, SERVICE_KINDS, type ServiceIdentity } from "@maple/domain/service-identity"
import { resolveDbNodeStyle } from "../../service-map/graph/service-map-db-style"
import {
	aggregateServiceOverviews,
	type AggregatedOverview,
	CLOUDFLARE_COLOR,
	dbNodeId,
	getServiceMapNodeColor,
} from "../../service-map/graph/service-map-utils"
import type {
	ServiceMapDbEdgeRow,
	ServiceMapEdgeRow,
	ServiceMapOverviewRow,
	ServicePlatform,
} from "../../service-map/graph/service-map-types"
import { EMPTY_VALUE, formatNumber, formatRate } from "@maple/ui/lib/format"
import { textLinkClass } from "../text-link.helpers"
import { vstackClass } from "../stack.helpers"
import * as ServiceMap from "../../service-map/map/service-map"
import { identityText } from "../../service-map/map/node-card"
import { healthTone } from "../../service-map/panel/kit"
import { FrameworkIcon } from "./MapNodeCard"
import { DetailPanelHeader, EdgeRow, MetricTile, MetricValue, sampled } from "./PanelParts"
import { ScrollArea } from "../ScrollArea"
import { SidePanelFrame } from "../SidePanel"
import { TabsView } from "../Tabs"
import { Number as Num, Array as Arr, Option } from "effect"
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { Separator } from "../Display"
import { Eyebrow } from "../Eyebrow"
import { Grid } from "../Grid"
import { Icon } from "../Icon"
import { IconButton } from "../IconButton"
import { KeyValue, KeyValueList } from "../KeyValue"
import { HStack, VStack } from "../Stack"
import { StatusDot } from "../StatusDot"
import { Typography } from "../Typography"
import { ErrorRateValue, LatencyValue } from "../Values"

// A selected service node's side panel (Effect UI), as `service-map/panel/service-panel`. The app hands in the map's rows, its service and traces hrefs
// and, where it can back one, the Infrastructure tab.

type Overview = AggregatedOverview<ServiceMapOverviewRow & { p95LatencyMs?: number }> | undefined

/** The Infrastructure tab: the app's content, and the selected tab it keeps in its Model. */
export type InfrastructureTab<M> = Readonly<{
	selected: string
	onSelect: (value: string) => M
	count: number
	content: () => ReadonlyArray<View.Content<M>>
}>

export type ServicePanelInputs<M> = Readonly<{
	serviceId: string
	map: ServiceMap.Model
	overviews: ReadonlyArray<ServiceMapOverviewRow & { p95LatencyMs?: number }>
	edges: ReadonlyArray<ServiceMapEdgeRow>
	dbEdges: ReadonlyArray<ServiceMapDbEdgeRow>
	platform: ServicePlatform | undefined
	durationSeconds: number
	/** A service's own page: the header link and every peer row. */
	serviceHref: (service: string) => string
	/** The spans this service wrote, in the app's traces list. */
	tracesHref: string
	toMapMessage: (message: ServiceMap.Message) => M
	infrastructure?: InfrastructureTab<M> | undefined
}>

const cloudflareOf = <M>(inputs: ServicePanelInputs<M>) =>
	Option.getOrUndefined(
		Option.map(
			Arr.findFirst(inputs.map.source.rawNodes, (node) => node.id === inputs.serviceId),
			(node) => node.data.cloudflare,
		),
	)

const identityOf = <M>(inputs: ServicePanelInputs<M>) =>
	Option.getOrUndefined(
		Option.flatMapNullishOr(
			Arr.findFirst(inputs.map.source.rawNodes, (node) => node.id === inputs.serviceId),
			(node) => node.data.identity,
		),
	)

/** What kind of service this is, its framework, and the signals each came from. */
const identitySection = <M>(h: Html.H<M>, identity: ServiceIdentity) => {
	const text = identityText(identity) ?? SERVICE_KINDS.unknown
	const inferred = identity.kindSource === "spans"
	return h.div.class("space-y-3").children(
		Separator(h, "horizontal", undefined),
		Eyebrow(h, { as: "h4" }, ["Identity"]),
		HStack(h, { gap: "1.5" }).children(
			FrameworkIcon(h, identity, 14),
			Typography(h, { size: "xs", tone: "foreground", weight: "medium" }).children(text),
			inferred
				? [Typography(h, { size: "3xs", tone: "muted" }).children("kind inferred from spans")]
				: [],
		),
		identity.alsoUses.length === 0
			? []
			: [
					Typography(h, { size: "3xs", tone: "muted" }).children(
						`Also uses ${Arr.join(
							Arr.map(identity.alsoUses, (framework) => FRAMEWORKS[framework].label),
							", ",
						)}`,
					),
				],
		identity.evidence.length === 0
			? Typography(h, { size: "3xs", tone: "muted" }).children(
					"Nothing in its telemetry names a framework. An OpenTelemetry instrumentation library for it, or a Maple SDK, would.",
				)
			: KeyValueList(h, { layout: "stacked" }).children(
					Arr.map(identity.evidence, (evidence) =>
						KeyValue(
							h,
							{
								label: `${evidence.supports === "framework" ? "Framework" : "Kind"} · ${evidence.signal}`,
								mono: true,
								wrap: true,
							},
							[evidence.value],
						),
					),
				),
	)
}

const header = <M>(
	h: Html.H<M>,
	inputs: ServicePanelInputs<M>,
	accentColor: string,
	errorRate: number,
	namespace: string,
) =>
	DetailPanelHeader(
		h,
		accentColor,
		[
			StatusDot(h, { tone: healthTone(errorRate) }),
			VStack(h, { shrink: true }).children(
				Typography(h, {
					size: "sm",
					tone: "foreground",
					weight: "semibold",
					truncate: true,
				}).children(inputs.serviceId),
				namespace
					? [Typography(h, { size: "3xs", tone: "muted", truncate: true }).children(namespace)]
					: [],
			),
		],
		[
			IconButton(h, { size: "icon-xs", label: "Focus the map on this service's neighborhood" }, [
				Icon(h, "MagnifierIcon"),
			]).on("click", inputs.toMapMessage(ServiceMap.Message.ClickedFocusSelected())),
			h.a
				.class(textLinkClass("primary", false, "text-3xs"))
				.attr("href", inputs.serviceHref(inputs.serviceId))
				.children("View service"),
			h.a
				.class(textLinkClass("primary", false, "text-3xs"))
				.attr("href", inputs.tracesHref)
				.children("View traces"),
			IconButton(h, { size: "icon-xs", label: "Close" }, [Icon(h, "XmarkIcon")]).on(
				"click",
				inputs.toMapMessage(ServiceMap.Message.ClickedCloseDetail()),
			),
		],
	)

const metrics = <M>(h: Html.H<M>, overview: Overview) => {
	const errorRate = overview?.errorRate ?? 0
	return h.div.class("space-y-3").children(
		Eyebrow(h, { as: "h4" }, ["Metrics"]),
		Grid(h, { cols: 2, gapX: "6", gapY: "4" }).children(
			MetricTile(
				h,
				"Throughput",
				MetricValue(
					h,
					undefined,
					overview === undefined
						? [EMPTY_VALUE]
						: sampled(overview.hasSampling, formatRate(overview.throughput)),
				),
				["req/s"],
			),
			MetricTile(
				h,
				"Error rate",
				MetricValue(h, undefined, [
					overview === undefined ? EMPTY_VALUE : ErrorRateValue(h, { rate: errorRate }),
				]),
			),
			MetricTile(
				h,
				overview?.hasMultipleEnvironments === true
					? "Weighted avg of environment p50s"
					: "P50 latency",
				MetricValue(h, undefined, [
					overview === undefined
						? EMPTY_VALUE
						: LatencyValue(h, { ms: overview.p50LatencyMs, scale: "p50" }),
				]),
			),
			MetricTile(
				h,
				overview?.hasMultipleEnvironments === true ? "Highest environment p95" : "P95 latency",
				MetricValue(h, undefined, [
					overview === undefined
						? EMPTY_VALUE
						: LatencyValue(h, {
								ms: overview.p95LatencyMs ?? 0,
								scale: "p95",
								// A p95 three times its p50 is a long tail, whatever the absolute level.
								className:
									(overview.p95LatencyMs ?? 0) > Num.multiply(overview.p50LatencyMs, 3)
										? "text-severity-warn"
										: undefined,
							}),
				]),
			),
		),
	)
}

const cloudflareSection = <M>(h: Html.H<M>, cloudflare: NonNullable<ReturnType<typeof cloudflareOf>>) =>
	h.div
		.class("space-y-3")
		.children(
			Separator(h, "horizontal", undefined),
			HStack(h, { gap: "1.5" }).children(
				Icon(h, "CloudflareIcon", { size: 12, style: { color: CLOUDFLARE_COLOR } }),
				Eyebrow(h, { as: "h4" }, ["Cloudflare edge"]),
			),
			Grid(h, { cols: 2, gapX: "6", gapY: "4" }).children(
				MetricTile(h, "Requests", MetricValue(h, undefined, [formatNumber(cloudflare.requests)]), [
					"edge-reported (unsampled)",
				]),
				MetricTile(
					h,
					"Error rate",
					MetricValue(h, undefined, [ErrorRateValue(h, { rate: cloudflare.errorRate })]),
				),
				MetricTile(
					h,
					"CPU p99",
					MetricValue(h, undefined, [
						cloudflare.cpuP99Ms === undefined
							? EMPTY_VALUE
							: LatencyValue(h, { ms: cloudflare.cpuP99Ms, scale: "cpu" }),
					]),
				),
				MetricTile(
					h,
					"Duration p99",
					MetricValue(h, undefined, [
						LatencyValue(h, { ms: cloudflare.latencyP99Ms, scale: "p99" }),
					]),
				),
			),
		)

const edgeSection = <M>(h: Html.H<M>, title: string, rows: ReadonlyArray<ReturnType<typeof EdgeRow<M>>>) =>
	rows.length === 0
		? []
		: [
				h.div
					.class("space-y-3")
					.children(
						Separator(h, "horizontal", undefined),
						Eyebrow(h, { as: "h4" }, [title]),
						h.div.class("space-y-1.5").children(rows),
					),
			]

const serviceTab = <M>(
	h: Html.H<M>,
	inputs: ServicePanelInputs<M>,
	overview: Overview,
): ReadonlyArray<View.Content<M>> => {
	const { serviceId, edges, durationSeconds, serviceHref } = inputs
	const cloudflare = cloudflareOf(inputs)
	const identity = identityOf(inputs)
	const dependencies = Arr.filter(edges, (edge) => edge.sourceService === serviceId)
	const calledBy = Arr.filter(edges, (edge) => edge.targetService === serviceId)
	const databases = Arr.filter(inputs.dbEdges, (edge) => edge.sourceService === serviceId)
	return [
		ScrollArea(h, { idPrefix: "service-map-service-scroll", className: "h-full" }).children(
			h.div.class("p-4 space-y-5").children(
				metrics(h, overview),
				identity === undefined ? [] : [identitySection(h, identity)],
				cloudflare === undefined ? [] : [cloudflareSection(h, cloudflare)],
				edgeSection(
					h,
					"Dependencies",
					Arr.map(dependencies, (edge) =>
						EdgeRow(h, {
							service: edge.targetService,
							href: serviceHref(edge.targetService),
							edge,
							durationSeconds,
							unit: "req/s",
							highlightError: true,
							explainSampling: true,
						}),
					),
				),
				edgeSection(
					h,
					"Databases",
					Arr.map(databases, (edge) => {
						const db = resolveDbNodeStyle(edge.dbSystem, edge.dbNamespace)
						return EdgeRow(h, {
							service: dbNodeId(edge.dbSystem, edge.dbNamespace),
							label: db.title,
							color: db.color,
							edge,
							durationSeconds,
							unit: "req/s",
							highlightError: true,
							explainSampling: true,
						})
					}),
				),
				edgeSection(
					h,
					"Called by",
					Arr.map(calledBy, (edge) =>
						EdgeRow(h, {
							service: edge.sourceService,
							href: serviceHref(edge.sourceService),
							edge,
							durationSeconds,
							unit: "req/s",
							explainSampling: true,
						}),
					),
				),
			),
		),
	]
}

const tabLabel = <M>(
	h: Html.H<M>,
	value: string,
	label: string,
	count: number,
): ReadonlyArray<View.Content<M> | string> =>
	value === "service"
		? [Icon(h, "NetworkNodesIcon", { size: 12 }), label]
		: [
				Icon(h, "CubeIcon", { size: 12 }),
				label,
				...(count > 0
					? [
							h.span
								.class("ml-1 text-4xs tabular-nums text-foreground-subtle")
								.children(String(count)),
						]
					: []),
			]

/** The service's panel: header, then its metrics and peers, beside an Infrastructure tab when the app has one. */
export const ServicePanel = <M>(h: Html.H<M>, inputs: ServicePanelInputs<M>) => {
	// Same per-service aggregate the map node renders, so panel and node agree.
	const overview = aggregateServiceOverviews(inputs.overviews).get(inputs.serviceId)
	const errorRate = overview?.errorRate ?? 0
	const accentColor = getServiceMapNodeColor(
		{ label: inputs.serviceId, kind: "service", errorRate, platform: inputs.platform },
		inputs.map.colorMode,
	)
	const infrastructure = inputs.infrastructure
	return SidePanelFrame(h).children(
		header(h, inputs, accentColor, errorRate, overview?.serviceNamespace ?? ""),
		infrastructure === undefined
			? h.div.class("flex-1 min-h-0").children(serviceTab(h, inputs, overview))
			: TabsView(h, {
					key: "service-map-service-tabs",
					idBase: 60,
					values: ["service", "infrastructure"],
					selected: infrastructure.selected,
					onSelect: infrastructure.onSelect,
					variant: "underline",
					labels: ["Service", "Infrastructure"],
					className: vstackClass({ grow: true, className: "min-h-0" }),
					listClassName: "shrink-0 px-4 pt-2",
					panelClassName: "flex-1 min-h-0 mt-0",
					tabContent: (value, label) => tabLabel(h, value, label, infrastructure.count),
					panel: (value) =>
						value === "service" ? serviceTab(h, inputs, overview) : infrastructure.content(),
				}),
	)
}
