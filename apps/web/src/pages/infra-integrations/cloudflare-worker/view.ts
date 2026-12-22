/** The Worker page's parts (Effect UI), as the Foldkit `cloudflare/worker/view`: header, strips, outcomes, rail. */
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import {
	EMPTY_VALUE,
	formatErrorRate,
	formatLatency,
	formatNumber,
	formatPercent,
} from "@maple/ui/lib/format"
import { shortId } from "@maple/ui/lib/ids"
import { formatTimeInTimezone } from "@maple/ui/lib/timezone-format"
import { cn } from "@maple/ui/lib/utils"
import { DetailRailGroup, DetailRailMetaRow } from "@maple/views/kit/DetailRail"
import { SegmentedBar } from "@maple/views/kit/Meter"
import { Panel, PanelHeader } from "@maple/views/kit/Panel"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { StatusDot } from "@maple/views/kit/StatusDot"
import { TextLink } from "@maple/views/kit/TextLink"
import { Timestamp } from "@maple/views/kit/Timestamp"
import { Typography } from "@maple/views/kit/Typography"
import { typographyClass } from "@maple/views/kit/typography.helpers"
import { Number as Num, Array as Arr, String as Str } from "effect"
import type { WorkerDetail } from "../model/cloudflare/data"
import { WORKER_HEALTH_TONE, workerHealth } from "../model/cloudflare/list-model"
import {
	DURABLE_OBJECT_COLORS,
	durableObjectRows,
	FAILURE_COLORS,
	failureRows,
	invocationRows,
	outcomeLabel,
	percentileRows,
	workerOutcomeTotals,
} from "../model/cloudflare/worker-signals"
import { AppRoute, hrefOf } from "../../../route"
import type { TimeSearch } from "../../../kit/view-tabs"
import type { StripSeries } from "../../../kit/CorrelationStrips"
import { HeroChip, PageHeroParts } from "../../../kit/InfraDetailParts"
import type { PageData, Traced } from "./derive"

export const Header = <M>(h: Html.H<M>, scriptName: string, data: PageData, window: TimeSearch) => {
	const { row, accountName, traced, currentVersion } = data
	const tracedService = traced?.service ?? null
	return PageHeroParts(h, {
		kind: "Worker",
		leading:
			row === null
				? undefined
				: StatusDot(h, { tone: WORKER_HEALTH_TONE[workerHealth(row)], size: "lg" }),
		title: scriptName,
		meta: [
			...(accountName === null ? [] : [HeroChip(h, ["account ", accountName])]),
			tracedService === null
				? HeroChip(h, "no traces matched")
				: h.a
						.attr(
							"href",
							hrefOf(AppRoute.Service({ serviceName: tracedService, search: window })),
						)
						.children(HeroChip(h, ["traced as ", tracedService])),
			...(currentVersion === null ? [] : [HeroChip(h, ["version ", shortId(currentVersion, "sha")])]),
		],
	})
}

const Figure = <M>(h: Html.H<M>, value: string, caption: string, className?: string) =>
	VStack(h, { align: "start", className: "@2xl:items-end" }).children(
		h.span
			.class(
				cn(
					typographyClass({ size: "sm", tone: "foreground", weight: "semibold", numeric: true }),
					className,
				),
			)
			.children(value),
		Typography(h, { size: "3xs", tone: "muted", mono: true }).children(caption),
	)

/** Failures Cloudflare saw that the Worker's spans never recorded. */
export const TraceGapCallout = <M>(
	h: Html.H<M>,
	exceptions: number,
	tracedErrors: number,
	tracedService: string,
	window: TimeSearch,
) =>
	h.div.class("@container rounded-md border border-severity-error-a4").children(
		h.div.class("flex flex-col @2xl:flex-row @2xl:items-center").children(
			h.div
				.class("flex-1 space-y-1 px-4 py-3")
				.children(
					Typography(h, { size: "sm", tone: "foreground", weight: "medium", as: "p" }).children(
						formatNumber(exceptions),
						" exceptions in Cloudflare,",
						" ",
						tracedErrors === 0 ? "none" : formatNumber(tracedErrors),
						" in traces",
					),
					h.p
						.class("max-w-prose text-xs text-muted-foreground")
						.children(
							"These invocations most likely threw before ",
							tracedService,
							" exported a span, so tracing never saw them.",
						),
				),
			HStack(h, {
				gap: "6",
				align: "center",
				className: "border-t px-4 py-3 @2xl:self-stretch @2xl:border-t-0 @2xl:border-l @2xl:px-5",
			}).children(
				Figure(h, formatNumber(exceptions), "Cloudflare", "text-severity-error"),
				Figure(h, formatNumber(tracedErrors), "traces"),
				TextLink(h, {
					tone: "primary",
					isMono: true,
					size: "xs",
					className: "ml-auto @2xl:ml-0",
					href: hrefOf(AppRoute.Logs({ search: { ...window, services: [tracedService] } })),
				}).children("Logs in this window"),
			),
		),
	)

const summary = <M>(
	h: Html.H<M>,
	value: string,
	caption?: string,
	valueClassName?: string,
	captionClassName?: string,
): ReadonlyArray<View.Content<M>> => [
	h.span
		.class(
			cn(
				typographyClass({ size: "sm", tone: "foreground", weight: "semibold", numeric: true }),
				valueClassName,
			),
		)
		.children(value),
	...(caption === undefined
		? []
		: [
				h.span
					.class(cn(typographyClass({ size: "3xs", tone: "muted", mono: true }), captionClassName))
					.children(caption),
			]),
]

/** Invocations, failures, CPU and duration, then Durable Objects when bound. */
export const buildStrips = <M>(
	h: Html.H<M>,
	detail: WorkerDetail,
	data: PageData,
): ReadonlyArray<StripSeries<M>> => {
	const { row } = data
	const totals = workerOutcomeTotals(detail.outcomeBuckets)
	const failureRate = totals.invocations > 0 ? Num.divideUnsafe(totals.failures, totals.invocations) : 0
	const strips: ReadonlyArray<StripSeries<M>> = [
		{
			id: "cf-invocations",
			label: "Invocations",
			source: "all outcomes",
			rows: invocationRows(detail.outcomeBuckets),
			unit: "count",
			summary: summary(
				h,
				formatNumber(totals.invocations),
				`${formatPercent(totals.invocations > 0 ? Num.subtract(1, failureRate) : 0)} success`,
			),
		},
		{
			id: "cf-failures",
			label: "Failures",
			source: "by how they ended",
			rows: failureRows(detail.outcomeBuckets),
			unit: "count",
			colors: FAILURE_COLORS,
			summary: summary(
				h,
				formatNumber(totals.failures),
				formatErrorRate(failureRate),
				totals.failures > 0 ? "text-severity-error" : undefined,
			),
		},
		{
			id: "cf-cpu",
			label: "CPU time",
			source: "p99 and p50",
			rows: percentileRows(detail.latencyBuckets, (b) => [b.cpuP50Ms, b.cpuP99Ms]),
			unit: "milliseconds",
			summary: summary(
				h,
				row !== null && row.cpuP99Ms > 0 ? formatLatency(row.cpuP99Ms) : EMPTY_VALUE,
				"p99",
			),
		},
		{
			id: "cf-duration",
			label: "Duration",
			source: "wall time, p99 and p50",
			rows: percentileRows(detail.latencyBuckets, (b) => [b.durationP50Ms, b.durationP99Ms]),
			unit: "milliseconds",
			summary: summary(
				h,
				row !== null && row.durationP99Ms > 0 ? formatLatency(row.durationP99Ms) : EMPTY_VALUE,
				"p99",
			),
		},
	]
	if (!Arr.some(detail.durableObjectBuckets, (b) => b.requests > 0)) return strips
	const calls = Arr.reduce(detail.durableObjectBuckets, 0, (acc, b) => Num.sum(acc, b.requests))
	const errors = Arr.reduce(detail.durableObjectBuckets, 0, (acc, b) => Num.sum(acc, b.errors))
	return [
		...strips,
		{
			id: "cf-do-calls",
			label: "Durable Objects",
			source: "calls and errors",
			rows: durableObjectRows(detail.durableObjectBuckets),
			unit: "count",
			colors: DURABLE_OBJECT_COLORS,
			summary: summary(
				h,
				formatNumber(calls),
				`${formatErrorRate(calls > 0 ? Num.divideUnsafe(errors, calls) : 0)} failed`,
				undefined,
				Num.divideUnsafe(errors, Num.ReducerMax.combine(calls, 1)) >= 0.01
					? "text-severity-error"
					: undefined,
			),
		},
		{
			id: "cf-do-wall",
			label: "DO wall time",
			source: "p99 and p50",
			rows: percentileRows(detail.latencyBuckets, (b) => [b.doWallP50Ms, b.doWallP99Ms]),
			unit: "milliseconds",
		},
	]
}

/** How each invocation ended, per Cloudflare. */
export const Outcomes = <M>(h: Html.H<M>, detail: WorkerDetail) => {
	const totals = workerOutcomeTotals(detail.outcomeBuckets)
	return Panel(h).children(
		PanelHeader(h, { title: "Outcomes" }),
		h.div.class("divide-y divide-border-subtle").children(
			...Arr.map(totals.byStatus, ({ status, count }) => {
				const success = status === "success"
				const share = totals.invocations > 0 ? Num.divideUnsafe(count, totals.invocations) : 0
				const label = outcomeLabel(status)
				return HStack(h, { gap: "4", align: "center", className: "px-4 py-2.5" })
					.key(status)
					.children(
						h.span.attrs({
							"aria-hidden": "true",
							class: cn(
								"size-2 shrink-0 rounded-sm",
								success ? "bg-severity-info" : "bg-severity-error",
							),
						}),
						HStack(h, { gap: "2", align: "baseline", shrink: true, grow: true }).children(
							Typography(h, { size: "xs", tone: "foreground", truncate: true }).children(label),
							Str.toLowerCase(label) === Str.toLowerCase(status)
								? null
								: Typography(h, {
										size: "3xs",
										tone: "muted",
										mono: true,
										truncate: true,
									}).children(status),
						),
						SegmentedBar(h, {
							className: "w-48 shrink-0",
							minVisible: 1,
							total: totals.invocations,
							segments: [
								{
									key: status,
									value: count,
									className: success ? "bg-foreground-subtle" : "bg-severity-error",
								},
							],
						}),
						h.span
							.class("w-20 text-right text-xs tabular-nums text-foreground-soft")
							.children(formatNumber(count)),
						h.span
							.class(
								cn(
									"w-16 text-right text-xs tabular-nums",
									success ? "text-muted-foreground" : "text-severity-error",
								),
							)
							.children(formatErrorRate(share)),
					)
			}),
		),
	)
}

const TracesRail = <M>(h: Html.H<M>, traced: Traced | null, window: TimeSearch) =>
	traced === null
		? [
				Typography(h, { size: "2xs", tone: "muted", as: "p", className: "leading-relaxed" }).children(
					"No service with this name sends spans, so Cloudflare's counts are all there is.",
				),
			]
		: [
				DetailRailMetaRow(h, {
					icon: "PulseIcon",
					label: "spans",
					value: formatNumber(traced.spans),
				}),
				DetailRailMetaRow(h, {
					icon: "PulseIcon",
					label: "error spans",
					value: formatNumber(traced.errors),
				}),
				TextLink(h, {
					tone: "primary",
					isMono: true,
					size: "xs",
					className: "pt-1",
					href: hrefOf(AppRoute.Service({ serviceName: traced.service, search: window })),
				}).children("Open ", traced.service),
			]

export const Rail = <M>(h: Html.H<M>, data: PageData, timeZone: string, window: TimeSearch) => {
	const { row, traced } = data
	const deploys = Arr.map(data.markers, (marker) => ({ commitSha: marker.id, firstSeen: marker.at }))
	return VStack(h).children(
		DetailRailGroup(h, "Worker").children(
			DetailRailMetaRow(h, { icon: "UserIcon", label: "account", value: data.accountName }),
			DetailRailMetaRow(h, {
				icon: "ServerIcon",
				label: "durable objects",
				value:
					row === null
						? null
						: row.doRequests > 0
							? `${formatNumber(row.doRequests)} calls`
							: "none bound",
			}),
			DetailRailMetaRow(h, {
				icon: "StopwatchIcon",
				label: "cpu p50",
				value: row !== null && row.cpuP50Ms > 0 ? formatLatency(row.cpuP50Ms) : null,
			}),
		),
		DetailRailGroup(h, "Deploys in this window").children(
			...(deploys.length === 0
				? [
						Typography(h, { size: "2xs", tone: "muted", as: "p" }).children(
							"No new version in this window",
						),
					]
				: Arr.map(deploys, (deploy) =>
						DetailRailMetaRow(h, {
							icon: "CodeIcon",
							label: shortId(deploy.commitSha, "sha"),
							value: formatTimeInTimezone(deploy.firstSeen, { timeZone }),
							display: Timestamp(h, {
								value: deploy.firstSeen,
								timeZone,
								label: formatTimeInTimezone(deploy.firstSeen, { timeZone }),
							}),
						}),
					)),
		),
		DetailRailGroup(h, "Traces").children(...TracesRail(h, traced, window)),
	)
}
