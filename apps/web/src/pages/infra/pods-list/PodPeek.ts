// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * A pod's page in a sheet over the pods list (Effect UI), as `page/infra/kubernetes/peek/view`:
 * the four limit ratios, five charts, and steps through the page on screen.
 */
import { Mount, View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { formatPercent } from "@maple/ui/lib/format"
import { refreshingClass } from "@maple/ui/lib/refreshing"
import type { ChartRuntime } from "@maple/views/charts/chart-runtime"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { LinkButton } from "@maple/views/kit/Button"
import * as Chart from "@maple/views/kit/charts/Chart"
import type { ThemeColors } from "@maple/views/kit/charts/ChartEnv"
import { Dialog } from "@maple/views/kit/Dialog"
import { DialogFooter, DialogPanel, DialogPortal } from "@maple/views/kit/DialogView"
import { Kbd } from "@maple/views/kit/Display"
import { EmptyMessage } from "@maple/views/kit/Empty"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { Icon } from "@maple/views/kit/Icon"
import { IconButton } from "@maple/views/kit/IconButton"
import { Skeleton } from "@maple/views/kit/Skeleton"
import { HStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import { typographyClass } from "@maple/views/kit/typography.helpers"
import { Number as Num, Array as Arr, Effect, Queue, Stream, String as Str } from "effect"
import { AsyncResult } from "effect/reactivity"
import { podAbsolute, podShareFigures, severityLevel } from "../kit/format"
import { peekStepFor } from "../../../kit/peek-keys"
import type { TimeSearch } from "../../../kit/view-tabs"
import { AppRoute, hrefOf } from "../../../route"
import { K8sChart, type SeriesRead } from "../../../kit/InfraCharts"
import { HeroChip } from "../../../kit/InfraDetailParts"
import { HostStatusBadge } from "../../../kit/InfraRowParts"
import { RelativeTime } from "../../../kit/RelativeTime"
import { SheetDetailHeader } from "../../../kit/SheetDetailHeader"
import { StatRail, StatRailItem } from "../../../kit/StatRail"
import { POD_METRIC_LABELS, type PodMetric, type PodRow, type PodSummary } from "../../../queries/kubernetes"
import { failureOf, valueOf } from "../kit/results"
import type { Peek } from "./derive"

export const PEEK_DIALOG_ID = "infra-pods-peek"

/** Limits first (what the list is sorted by), then the raw cores and the requests. */
export const PEEK_METRICS: ReadonlyArray<PodMetric> = [
	"cpu_limit",
	"memory_limit",
	"cpu_usage",
	"cpu_request",
	"memory_request",
]

/** Shorter than the pod page's plot: five of them stack in a 576px sheet. */
const PEEK_CHART_HEIGHT = 150

/** ↓/J step forward, ↑/K back, wherever focus is, except in a text field or with a modifier held. */
export const TrackPeekKeys = Mount.makeStream("TrackPodPeekKeys", {}, () =>
	Stream.callback<1 | -1>((queue) =>
		Effect.acquireRelease(
			Effect.sync(() => {
				const onKeyDown = (event: KeyboardEvent) => {
					const step = peekStepFor(event)
					if (step === undefined) return
					event.preventDefault()
					event.stopPropagation()
					Queue.offerUnsafe(queue, step)
				}
				document.addEventListener("keydown", onKeyDown, true)
				return onKeyDown
			}),
			(onKeyDown) => Effect.sync(() => document.removeEventListener("keydown", onKeyDown, true)),
		).pipe(Effect.flatMap(() => Effect.never)),
	),
)

export type PeekInputs<M> = Readonly<{
	peek: Peek | null
	summary: AsyncResult.AsyncResult<PodSummary, LoadFailure>
	series: (metric: PodMetric) => SeriesRead
	charts: Readonly<Record<string, Chart.Model>>
	theme: ThemeColors | null
	runtime: ChartRuntime
	referenceTime: string
	nowMs: number
	timeZone: string
	timeSearch: TimeSearch
	locale: string
	onStep: (step: 1 | -1) => M
	onClose: M
	onRetrySummary: M
	onChart: (metric: PodMetric, message: Chart.Message) => M
}>

const CompactItem = <M>(h: Html.H<M>, eyebrow: string, value: number, isToned: boolean, figure?: string) =>
	StatRailItem(h, {
		eyebrow,
		value: formatPercent(value),
		tone: isToned ? severityLevel(value) : undefined,
		subline: figure,
		compact: true,
		className: "px-4 py-3",
		valueClassName: "text-xl",
	})

const Summary = <M>(h: Html.H<M>, inputs: PeekInputs<M>) => {
	const summary = valueOf(inputs.summary)
	const failure = failureOf(inputs.summary)
	if (failure !== null)
		return ErrorState(h, { failure, title: "Couldn't load pod metrics", onRetry: inputs.onRetrySummary })
	if (!AsyncResult.isSuccess(inputs.summary))
		return Skeleton(h, { className: "h-[88px] w-full rounded-md" })
	if (summary === null)
		return EmptyMessage(h, { dashed: true }).children("No metrics arrived for this pod in this window")
	const figures = podShareFigures(summary)
	return StatRail(h, { className: refreshingClass(inputs.summary.waiting) }).children(
		CompactItem(h, "CPU vs limit", summary.cpuLimitPct, true, figures.cpuLimit),
		CompactItem(h, "CPU vs request", summary.cpuRequestPct, false, figures.cpuRequest),
		CompactItem(h, "Mem vs limit", summary.memoryLimitPct, true, figures.memoryLimit),
		CompactItem(h, "Mem vs request", summary.memoryRequestPct, false, figures.memoryRequest),
	)
}

const Charts = <M>(h: Html.H<M>, inputs: PeekInputs<M>) =>
	h.div.class("space-y-3").children(
		Arr.map(PEEK_METRICS, (metric) =>
			K8sChart(h, {
				model: inputs.charts[metric] ?? Chart.init(),
				onMessage: (message) => inputs.onChart(metric, message),
				series: inputs.series(metric),
				chartId: `pod-${metric}`,
				seriesLabel: POD_METRIC_LABELS.get(metric) ?? metric,
				absolute: podAbsolute(metric, valueOf(inputs.summary)),
				showThreshold: Str.startsWith("cpu_")(metric) || Str.startsWith("memory_")(metric),
				height: PEEK_CHART_HEIGHT,
				theme: inputs.theme,
				runtime: inputs.runtime,
				timeZone: inputs.timeZone,
			}),
		),
	)

const chip = <M>(h: Html.H<M>, prefix: string, value: string) =>
	value ? HeroChip(h, [`${prefix} `, value]) : null

const Header = <M>(h: Html.H<M>, pod: PodRow, inputs: PeekInputs<M>) =>
	SheetDetailHeader(h, {
		dialogId: PEEK_DIALOG_ID,
		kind: "Pod",
		title: [pod.podName],
		adornment: HostStatusBadge(h, {
			quiet: true,
			lastSeen: pod.lastSeen,
			referenceMs: inputs.referenceTime,
		}),
		description: `Peak utilization and metrics for ${pod.podName}`,
		meta: Arr.filter(
			[
				chip(h, "ns", pod.namespace),
				chip(h, "deploy", pod.deploymentName),
				chip(h, "sts", pod.statefulsetName),
				chip(h, "ds", pod.daemonsetName),
				chip(h, "job", pod.jobName),
				chip(h, "node", pod.nodeName),
				chip(h, "qos", pod.qosClass),
				RelativeTime(h, {
					value: pod.lastSeen,
					nowMs: inputs.nowMs,
					timeZone: inputs.timeZone,
					prefix: "seen",
					mono: true,
					className: typographyClass({ size: "2xs", tone: "muted", className: "ml-auto" }),
				}),
			],
			(item) => item !== null,
		),
	})

const StepButton = <M>(
	h: Html.H<M>,
	label: string,
	icon: "ArrowUpIcon" | "ArrowDownIcon",
	isEnabled: boolean,
	onStep: M,
) => IconButton(h, { variant: "outline", label, isDisabled: !isEnabled }, [Icon(h, icon)]).on("click", onStep)

const Footer = <M>(h: Html.H<M>, peek: Peek, inputs: PeekInputs<M>) =>
	DialogFooter(h, "sheet", "flex-row items-center justify-between gap-3 border-t").children(
		HStack(h, { gap: "1.5" }).children(
			StepButton(h, "Previous pod", "ArrowUpIcon", peek.index > 0, inputs.onStep(-1)),
			StepButton(
				h,
				"Next pod",
				"ArrowDownIcon",
				peek.index < Num.decrement(peek.count),
				inputs.onStep(1),
			),
			Typography(h, { size: "2xs", tone: "muted", numeric: true, className: "ml-1" }).children(
				Num.increment(peek.index).toLocaleString(inputs.locale),
				" of",
				" ",
				peek.count.toLocaleString(inputs.locale),
			),
			h.span
				.class("ml-2 hidden items-center gap-1 text-2xs text-muted-foreground sm:inline-flex")
				.children(Kbd(h).children("↑"), Kbd(h).children("↓"), " walk the list"),
		),
		LinkButton(
			h,
			{
				size: "sm",
				href: hrefOf(
					AppRoute.InfraKubernetesPod({
						podName: peek.pod.podName,
						search: { ...inputs.timeSearch, namespace: peek.pod.namespace || undefined },
					}),
				),
			},
			["Open pod", Icon(h, "ArrowRightIcon")],
		),
	)

/** The sheet; its content renders only while a row is peeked. */
export const PodPeek = <M>(h: Html.H<M>, inputs: PeekInputs<M>) =>
	h.div.class("contents").children(
		Dialog(h, {
			key: `${PEEK_DIALOG_ID}-sheet`,
			props: { id: PEEK_DIALOG_ID, kind: "sheet", open: inputs.peek !== null, hasTrigger: false },
			onEmit: { RequestedClose: () => inputs.onClose, RequestedOpen: () => undefined },
			view: (dialog) =>
				DialogPortal(h, dialog, { className: "p-0", size: "detail", side: "right" })?.children(
					inputs.peek === null
						? null
						: [
								h.span
									.attr("hidden", "")
									.onMount(TrackPeekKeys().pipe(Mount.map(inputs.onStep))),
								Header(h, inputs.peek.pod, inputs),
								DialogPanel(h, "sheet", PEEK_DIALOG_ID, { className: "space-y-5" }).children(
									Summary(h, inputs),
									Charts(h, inputs),
								),
								Footer(h, inputs.peek, inputs),
							],
				) ?? View.text(""),
		}),
	)
