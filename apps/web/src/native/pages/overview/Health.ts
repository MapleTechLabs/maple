// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The service health overview: the alert strip and the health rail, and the worst-first service list. */
import type { V2AnomalyServiceCount } from "@maple/domain/http/v2"
import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import { formatErrorRate, formatLatency, formatThroughput } from "@maple/ui/lib/format"
import { latencyToneClass } from "@maple/ui/lib/latency-tone"
import { refreshingClass } from "@maple/ui/lib/refreshing"
import { TONE_TEXT } from "@maple/ui/lib/tone"
import { cn } from "@maple/ui/lib/utils"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { Card } from "@maple/views/kit/Card"
import { Badge } from "@maple/views/kit/Display"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { Eyebrow } from "@maple/views/kit/Eyebrow"
import { Icon } from "@maple/views/kit/Icon"
import { ListRow } from "@maple/views/kit/ListRow"
import { DividedList } from "@maple/views/kit/Rule"
import { ServiceLabel } from "@maple/views/kit/ServiceLabel"
import { SkeletonList } from "@maple/views/kit/Skeleton"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { StatusDot } from "@maple/views/kit/StatusDot"
import { TextLink } from "@maple/views/kit/TextLink"
import { typographyClass } from "@maple/views/ui/typography.helpers"
import { Array as Arr, Option } from "effect"
import * as AsyncData from "@maple/views/data/async-data"
import { emptyOnFailure } from "../../../data/enrichment"
import type { HealthIncident } from "../../../page/kit/service-health"
import { HEALTH_TONE, primaryServiceHealthCause } from "../../../page/kit/service-health-rollup"
import { AppRoute, hrefOf } from "../../../route"
import { type HealthGap, HealthGapNotice } from "../../kit/HealthGapNotice"
import { StatRail, StatRailItem, StatRailItemSkeleton } from "../../kit/StatRail"
import { healthGapText } from "../../../page/kit/health-gap-notice"
import type { HealthSnapshot } from "./data"
import {
	countByHealth,
	type EnrichedService,
	enrichServices,
	type ServiceHealth,
	type ServiceHealthCause,
} from "./derive"
import { AlertFiringHero, heroSummaryOf } from "./Hero"

export type HealthData = readonly [
	ReadonlyArray<HealthSnapshot>,
	ReadonlyArray<V2AnomalyServiceCount>,
	ReadonlyArray<HealthIncident>,
]

/** What the health sections read, each slot as the Foldkit page held it. */
export type HealthInputs = Readonly<{
	snapshot: AsyncData.AsyncData<ReadonlyArray<HealthSnapshot>, LoadFailure>
	anomalies: AsyncData.AsyncData<ReadonlyArray<V2AnomalyServiceCount>, LoadFailure>
	/** `Failure`: the live sync failed or stalled. */
	incidents: AsyncData.AsyncData<ReadonlyArray<HealthIncident>, "Unavailable">
	rules: AsyncData.AsyncData<ReadonlyArray<string>, "Unavailable">
}>

/** The snapshot with the anomalies and alert incidents; those two read as empty when they failed. */
export const healthData = (inputs: HealthInputs): AsyncData.AsyncData<HealthData, LoadFailure> =>
	AsyncData.all([inputs.snapshot, emptyOnFailure(inputs.anomalies), emptyOnFailure(inputs.incidents)])

/** Which of health's two inputs failed with nothing to show; `null` while both are known or loading. */
export const healthGapOf = (inputs: HealthInputs): HealthGap | null => {
	const noAlerts = AsyncData.isFailure(inputs.incidents)
	const noAnomalies = AsyncData.isFailure(inputs.anomalies)
	return noAlerts && noAnomalies ? "both" : noAlerts ? "alerts" : noAnomalies ? "anomalies" : null
}

export type SliceSearch = Readonly<{
	startTime: string | undefined
	endTime: string | undefined
	timePreset: string
	environments: ReadonlyArray<string> | undefined
}>

/** The dashboard's slice carried over to `/services`. */
export const servicesHref = (slice: SliceSearch, health?: ServiceHealth): string =>
	hrefOf(
		AppRoute.Services({
			search: {
				startTime: slice.startTime,
				endTime: slice.endTime,
				timePreset: slice.timePreset,
				environments: slice.environments,
				health,
			},
		}),
	)

const RailAction = <M>(h: Html.H<M>, slice: SliceSearch, health?: ServiceHealth) =>
	TextLink(h, { href: servicesHref(slice, health), tone: "faint" })
		.attr("aria-label", health === undefined ? "View all services" : `View ${health} services`)
		.children(Icon(h, "ArrowRightIcon", { className: "size-3" }))

const Section = <M>(
	h: Html.H<M>,
	className: string,
	isWaiting: boolean,
	children: ReadonlyArray<View.Content<M>>,
) =>
	h.section
		.attrs({
			class: cn(className, refreshingClass(isWaiting)),
			"aria-busy": isWaiting ? "true" : undefined,
		})
		.children(children)

export type HealthOverviewInputs = Readonly<{ inputs: HealthInputs; slice: SliceSearch; nowMs: number }>

/** The banner once alerts are known; the rail loading, absent on error, counted on success. */
export const HealthOverview = <M>(h: Html.H<M>, { inputs, slice, nowMs }: HealthOverviewInputs) => {
	const incidents = AsyncData.getOrElse(inputs.incidents, () => [])
	const rules = AsyncData.getOrElse(inputs.rules, () => [])
	// Without live alerts (loading or sync down) the strip stays out.
	const isAlertsKnown = AsyncData.isSuccess(inputs.incidents) && AsyncData.isSuccess(inputs.rules)
	const banner = !isAlertsKnown ? [] : AlertFiringHero(h, heroSummaryOf(incidents, rules))
	const data = healthData(inputs)
	return AsyncData.matchData(data, {
		onEmpty: () =>
			Section(h, "mb-4 space-y-3", false, [
				...banner,
				StatRail(h, { isBusy: true }).children(
					Arr.map(Arr.range(1, 4), () => StatRailItemSkeleton(h)),
				),
			]),
		// An empty section keeps no margin, or the page strip's gap above the usage rail doubles.
		onFailure: () => Section(h, banner.length > 0 ? "mb-4 space-y-3" : "space-y-3", false, banner),
		onData: ([snapshot, anomalies, alerts]) => {
			const counts = countByHealth(
				enrichServices(
					snapshot,
					Arr.filter(alerts, (incident) => incident.status === "open"),
					anomalies,
					nowMs,
				),
			)
			const tone = (health: ServiceHealth, active: "ok" | "warn" | "crit") =>
				counts[health] > 0 ? active : "neutral"
			const gap = healthGapOf(inputs)
			return Section(h, "mb-4 space-y-3", AsyncData.isRefreshing(data), [
				...banner,
				...(gap === null ? [] : [HealthGapNotice(h, gap)]),
				StatRail(h, {}).children(
					StatRailItem(h, {
						eyebrow: "Services",
						value: String(snapshot.length),
						action: RailAction(h, slice),
					}),
					StatRailItem(h, {
						eyebrow: "Healthy",
						value: String(counts.healthy),
						// Not vouched for while an input is missing, so not green.
						tone: gap === null ? tone("healthy", "ok") : "neutral",
						action: RailAction(h, slice, "healthy"),
					}),
					StatRailItem(h, {
						eyebrow: "Degraded",
						value: String(counts.degraded),
						tone: tone("degraded", "warn"),
						action: RailAction(h, slice, "degraded"),
					}),
					StatRailItem(h, {
						eyebrow: "Unhealthy",
						value: String(counts.unhealthy),
						tone: tone("unhealthy", "crit"),
						action: RailAction(h, slice, "unhealthy"),
					}),
				),
			])
		},
	})
}

/** The caption says what status reflects, or what it leaves out while an input is missing. */
const ListHeader = <M>(h: Html.H<M>, slice: SliceSearch, inputs: HealthInputs) => {
	const gap = healthGapOf(inputs)
	const caption =
		gap === null ? "Status reflects active alerts and baseline anomalies." : healthGapText(gap)
	return HStack(h, { justify: "between" }).children(
		h.div.children(
			Eyebrow(h, { variant: "label", as: "h2" }, ["Services"]),
			h.p.class("mt-0.5 font-prose text-2xs text-foreground-subtle").children(caption),
		),
		TextLink(h, {
			href: servicesHref(slice),
			tone: "muted",
			className: typographyClass({ size: "xs", weight: "medium" }),
		}).children("View all services →"),
	)
}

const MAX_ROWS = 7

export type HealthListInputs<M> = HealthOverviewInputs &
	Readonly<{
		/** The services empty state, with its presence-driven copy. */
		emptyState: View.Content<M>
		/** The org never sent traces: the empty state shows without waiting on the snapshot. */
		isNeverReceived: boolean
	}>

/** Up to seven rows, worst first, under the section header. */
export const HealthList = <M>(
	h: Html.H<M>,
	{ inputs, slice, nowMs, emptyState, isNeverReceived }: HealthListInputs<M>,
) => {
	const data = healthData(inputs)
	const header = ListHeader(h, slice, inputs)
	return AsyncData.matchData(data, {
		onEmpty: () =>
			Section(h, "mt-4 space-y-3", false, [
				header,
				Card(h, "overflow-hidden p-0").children(
					isNeverReceived
						? emptyState
						: SkeletonList(h, { rows: 4, rowClassName: "h-6", gap: "2", className: "p-4" }),
				),
			]),
		onFailure: (failure) => Section(h, "mt-4 space-y-3", false, [header, ErrorState(h, { failure })]),
		onData: ([snapshot, anomalies, alerts]) => {
			const rows = Arr.take(
				enrichServices(
					snapshot,
					Arr.filter(alerts, (incident) => incident.status === "open"),
					anomalies,
					nowMs,
				),
				MAX_ROWS,
			)
			const isVouched = healthGapOf(inputs) === null
			return Section(h, "mt-4 space-y-3", AsyncData.isRefreshing(data), [
				header,
				Card(h, "overflow-hidden p-0").children(
					rows.length === 0
						? emptyState
						: DividedList(h, { as: "ul", bordered: false }).children(
								Arr.map(rows, (row) => ServiceRow(h, row, slice, isVouched)),
							),
				),
			])
		},
	})
}

type MetricTone = "ok" | "warn" | "crit"

const metricTone = (cause: ServiceHealthCause | undefined): MetricTone =>
	cause === undefined ? "ok" : cause.severity === "critical" ? "crit" : "warn"

/** A right-aligned value over its eyebrow; `valueClassName` wins over the tone. */
const Metric = <M>(h: Html.H<M>, label: string, value: string, tone: MetricTone, valueClassName?: string) =>
	VStack(h, { gap: "0.5", align: "end", className: "w-16" }).children(
		h.span.class(cn("leading-none", TONE_TEXT[tone], valueClassName)).children(value),
		Eyebrow(h, {}, [label]),
	)

const CauseBadge = <M>(h: Html.H<M>, cause: ServiceHealthCause) => {
	const direction = cause.direction
	const description =
		direction === "up"
			? `${cause.label}: increased above baseline`
			: direction === "down"
				? `${cause.label}: decreased below baseline`
				: cause.label
	return Badge(h, {
		variant: cause.severity === "critical" ? "crit" : "warn",
		size: "sm",
		className: cn("shrink-0", direction !== undefined && "pr-1 pl-0.5"),
	})
		.attrs({ title: description, "aria-label": description })
		.children(
			direction === undefined
				? null
				: Icon(h, direction === "up" ? "ArrowTrendUpIcon" : "ArrowTrendDownIcon", { size: 12 }),
			cause.label,
		)
}

/** The service page, scoped to the row's environment. */
const serviceHref = (slice: SliceSearch, service: HealthSnapshot): string =>
	hrefOf(
		AppRoute.Service({
			serviceName: service.serviceName,
			search: {
				startTime: slice.startTime,
				endTime: slice.endTime,
				timePreset: slice.timePreset,
				environments: [service.environment],
			},
		}),
	)

const ServiceRow = <M>(
	h: Html.H<M>,
	{ service, health, causes }: EnrichedService,
	slice: SliceSearch,
	isVouched: boolean,
) => {
	const primary = primaryServiceHealthCause(causes)
	const causeOf = (kind: ServiceHealthCause["metric"]) =>
		Option.getOrUndefined(Arr.findFirst(causes, (cause) => cause.metric === kind))
	const latencyCause = causeOf("latency")
	return h.li.key(`${service.serviceName}:${service.environment}`).children(
		ListRow(h, {
			href: serviceHref(slice, service),
			// "Healthy" is not vouched for while an input is missing, so its dot is not green.
			leading: StatusDot(h, {
				tone: health === "healthy" && !isVouched ? "neutral" : HEALTH_TONE[health],
				size: "lg",
			}),
			title: ServiceLabel(
				h,
				{
					serviceName: service.serviceName,
					dot: "sm",
					size: "sm",
					tone: "foreground",
					weight: "medium",
				},
				[
					Badge(h, { variant: "muted", size: "xs", className: "shrink-0" }).children(
						service.environment,
					),
					primary === undefined ? null : CauseBadge(h, primary),
				],
			),
			trailing: HStack(h, {
				gap: "5",
				align: "center",
				className: "shrink-0 text-xs tabular-nums",
			}).children(
				Metric(h, "Errors", formatErrorRate(service.errorRate), metricTone(causeOf("error"))),
				Metric(
					h,
					"p95",
					formatLatency(service.p95LatencyMs),
					metricTone(latencyCause),
					latencyCause === undefined ? latencyToneClass(service.p95LatencyMs, "p95") : undefined,
				),
				Metric(h, "rps", formatThroughput(service.throughput, "/s"), metricTone(causeOf("traffic"))),
			),
		}),
	)
}
