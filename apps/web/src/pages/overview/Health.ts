// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The service health overview: a layout-independent alert strip and a worst-first service summary. */
import type { V2AnomalyServiceCount } from "@maple/domain/http/v2"
import type { View } from "effect/ui"
import { Array as Arr, Number as Num, Order } from "effect"
import { HStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import { SelectableRow } from "@maple/views/kit/SelectableRow"
import type { Html } from "effect/ui/html"
import { formatErrorRate, formatLatency, formatThroughput } from "@maple/ui/lib/format"
import { refreshingClass } from "@maple/ui/lib/refreshing"
import { TONE_TEXT } from "@maple/ui/lib/tone"
import { cn } from "@maple/ui/lib/utils"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { Badge } from "@maple/views/kit/Display"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { Icon } from "@maple/views/kit/Icon"
import { DividedList } from "@maple/views/kit/Rule"
import { SkeletonList } from "@maple/views/kit/Skeleton"

import { StatusDot } from "@maple/views/kit/StatusDot"
import { TextLink } from "@maple/views/kit/TextLink"

import * as AsyncData from "@maple/views/data/async-data"
import { emptyOnFailure } from "../../data/enrichment"
import type { HealthIncident } from "../../kit/service-health"
import { HEALTH_TONE, primaryServiceHealthCause } from "../../kit/service-health-rollup"
import { AppRoute, hrefOf } from "../../route"
import { type HealthGap, HealthGapNotice } from "../../kit/HealthGapNotice"
import type { HealthSnapshot } from "./data"
import {
	countByHealth,
	type EnrichedService,
	enrichServices,
	type ServiceHealth,
	type ServiceHealthCause,
} from "./derive"
import { AlertFiringHero, heroSummaryOf } from "./Hero"
import { Alert, AlertDescription, AlertTitle } from "@maple/views/kit/Alert"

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

/** A failed alert read, said at page level when the Services card that carries the notice is hidden. */
export const AlertsUnavailable = <M>(h: Html.H<M>, inputs: HealthInputs) =>
	AsyncData.isFailure(inputs.incidents)
		? Alert(h, { variant: "warn", size: "sm", role: "status" }).children(
				AlertTitle(h).children("Couldn't load alert status"),
				AlertDescription(h).children("Firing alerts are not shown."),
			)
		: null

/** Independent of the layout, even when Services is hidden. */
export const LiveAlerts = <M>(h: Html.H<M>, inputs: HealthInputs) => {
	if (!AsyncData.isSuccess(inputs.incidents)) return []
	return AlertFiringHero(
		h,
		heroSummaryOf(inputs.incidents.data, AsyncData.isSuccess(inputs.rules) ? inputs.rules.data : []),
	)
}

export type HealthListInputs<M> = Readonly<{
	inputs: HealthInputs
	slice: SliceSearch
	nowMs: number
	emptyState: View.Content<M>
	isNeverReceived: boolean
	trend: View.Content<M> | null
	/** `attention` keeps the worst-first order; the others rank by one measure. */
	sort: string
	rows: number
}>

export const HealthList = <M>(
	h: Html.H<M>,
	{ inputs, slice, nowMs, emptyState, isNeverReceived, trend, sort, rows: limit }: HealthListInputs<M>,
) => {
	const data = healthData(inputs)
	const gap = healthGapOf(inputs)
	return h.div
		.attrs({
			class: cn("space-y-3", refreshingClass(AsyncData.isRefreshing(data))),
			"aria-busy": AsyncData.isRefreshing(data) ? "true" : undefined,
		})
		.children(
			AsyncData.matchData(data, {
				onEmpty: () =>
					isNeverReceived
						? emptyState
						: SkeletonList(h, { rows: 4, rowClassName: "h-6", gap: "2" }),
				onFailure: (failure) => ErrorState(h, { failure }),
				onData: ([snapshot, anomalies, alerts]) => {
					const rows = enrichServices(
						snapshot,
						Arr.filter(alerts, (a) => a.status === "open"),
						anomalies,
						nowMs,
					)
					const counts = countByHealth(rows)
					const measure = ({ service }: EnrichedService) =>
						sort === "slowest" ? service.p95LatencyMs : service.throughput
					const ranked =
						sort === "slowest" || sort === "busiest"
							? Arr.sort(rows, Order.mapInput(Order.flip(Num.Order), measure))
							: rows
					const count = (label: string, value: number, health?: ServiceHealth) =>
						HStack(h, { as: "span", inline: true, align: "center", gap: "1" }).children(
							label,
							" ",
							h.strong.class("font-medium text-foreground").children(String(value)),
							RailAction(h, slice, health),
						)
					return h.div.class("space-y-2").children(
						gap ? HealthGapNotice(h, gap) : null,
						HStack(h, {
							wrap: true,
							className: "gap-x-3 gap-y-1 text-xs text-muted-foreground tabular-nums",
						}).children(
							count("Services", rows.length),
							count("Healthy", counts.healthy, "healthy"),
							count("Degraded", counts.degraded, "degraded"),
							count("Unhealthy", counts.unhealthy, "unhealthy"),
						),
						rows.length === 0
							? emptyState
							: h.div.children(
									trend,
									DividedList(h, { as: "ul", bordered: false }).children(
										Arr.map(ranked.slice(0, limit), (row) =>
											ServiceRow(h, row, slice, gap === null),
										),
									),
								),
						// With a gap, the notice above already says what health leaves out.
						gap === null
							? Typography(h, { as: "p", size: "xs", tone: "muted" }).children(
									"Status reflects active alerts and baseline anomalies.",
								)
							: null,
					)
				},
			}),
		)
}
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
	return h.li.key(`${service.serviceName}:${service.environment}`).children(
		SelectableRow(h, {
			href: serviceHref(slice, service),
			isSelected: false,
			className: "flex items-center justify-between gap-3 py-2",
		}).children(
			h.div.class("min-w-0 space-y-0.5").children(
				HStack(h, { shrink: true, align: "center", gap: "1.5" }).children(
					StatusDot(h, {
						tone: health === "healthy" && !isVouched ? "neutral" : HEALTH_TONE[health],
					}),
					Typography(h, { size: "xs", mono: true, truncate: true, weight: "medium" })
						.attr("title", service.serviceName)
						.children(service.serviceName),
				),
				Typography(h, {
					as: "div",
					size: "xs",
					tone: "muted",
					truncate: true,
					numeric: true,
				}).children(
					service.environment,
					" · ",
					formatThroughput(service.throughput, "/s"),
					" · p95 ",
					formatLatency(service.p95LatencyMs),
				),
			),
			Typography(h, {
				as: "div",
				size: "xs",
				numeric: true,
				align: "right",
				className: "shrink-0",
			}).children(
				h.div
					.class(health === "unhealthy" ? TONE_TEXT.crit : "")
					.children(formatErrorRate(service.errorRate), " errors"),
				primary === undefined ? null : CauseBadge(h, primary),
			),
		),
	)
}
