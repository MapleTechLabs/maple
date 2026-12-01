// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * The volume strip's plot, hosted for Effect UI until the charts move over (lane CH1): the plot
 * frame's markup as `../../charts/plot-frame` draws it, and a Mount that runs the Foldkit chart
 * host (`MountChart`) on the plot box, which reads the spec from its attribute as before. Its
 * focus and tooltip reports come back as messages. Replace with the charts lane's plot frame.
 */
import { Component, Mount } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import { Array as Arr, Effect, Option, Queue, Record as Rec, Schema, Stream, String as Str } from "effect"
import { liveViewStateChanges } from "foldkit/mount"
import type { BucketTooltip } from "../../charts/bucket-tooltip"
import * as Chart from "../../charts/chart"
import { MountChart, PLOT_BOX_ATTRIBUTE } from "../../charts/chart-mounts"
import {
	CHART_LABEL_ATTRIBUTE,
	CHART_SPEC_ATTRIBUTE,
	type ChartSpec,
	type ChartTooltip,
	encodeChartSpec,
} from "../../charts/chart-spec"
import { type ThemeColors, tokenProperty } from "../../charts/theme-colors"
// The tooltip shell theming, as the frame imports it for every chart.
import "../../charts/plot/plot-tooltip.css"
import { HStack } from "../../kit/Stack"
import { Swatch } from "../../kit/Swatch"
import { Typography } from "../../kit/Typography"
import { styleText } from "../../kit/style-text"

/** What the chart host reports that the strip uses: focus (the brush) and the tooltip. */
export const VolumeChartReport = Schema.Union([
	Chart.Message.ChangedChartFocus,
	Chart.Message.ChangedChartTooltip,
])
export type VolumeChartReport = typeof VolumeChartReport.Type

/** Runs the Foldkit chart host on the plot box; other reports than focus and tooltip are dropped. */
export const HostVolumeChart = Mount.makeStream("HostLogsVolumeChart", {}, (box: HTMLElement) =>
	MountChart({
		chartId: "logs-volume",
		ariaLabel: "Log volume by severity",
		renderer: "canvas",
		reportPlot: false,
	})
		.f(box, liveViewStateChanges)
		.pipe(
			Stream.filter(
				(message): message is VolumeChartReport =>
					message._tag === "ChangedChartFocus" || message._tag === "ChangedChartTooltip",
			),
		),
)

/** Moves the tooltip body into the chart library's tooltip shell, as `PortalTooltipBody` does. */
export const PortalVolumeTooltip = Mount.make("PortalLogsVolumeTooltip", {}, (element: HTMLElement) =>
	Effect.acquireRelease(
		Effect.sync(() =>
			element.parentElement
				?.closest(`[${PLOT_BOX_ATTRIBUTE}]`)
				?.querySelector(".ts-chart-tooltip__body")
				?.appendChild(element),
		),
		() => Effect.sync(() => element.remove()),
	).pipe(Effect.as(Component.noop)),
)

const readTokens = (element: Element, tokens: ReadonlyArray<string>): ThemeColors => {
	const style = getComputedStyle(element)
	return Rec.fromEntries(
		Arr.flatMap(tokens, (token) => {
			const property = tokenProperty(token)
			return property === undefined ? [] : [[property, Str.trim(style.getPropertyValue(property))]]
		}),
	)
}

/** The theme's colours off the element, again on every light/dark flip of `<html>`. */
export const ResolveVolumeTheme = Mount.makeStream(
	"ResolveLogsVolumeTheme",
	{ args: { tokens: Schema.Array(Schema.String) } },
	(element: HTMLElement, { tokens }) =>
		Stream.callback<ThemeColors>((queue) =>
			Effect.acquireRelease(
				Effect.sync(() => {
					const emit = () => Queue.offerUnsafe(queue, readTokens(element, tokens))
					emit()
					const observer = new MutationObserver(emit)
					observer.observe(document.documentElement, {
						attributes: true,
						attributeFilter: ["class"],
					})
					return observer
				}),
				(observer) => Effect.sync(() => observer.disconnect()),
			).pipe(Effect.flatMap(() => Effect.never)),
		),
)

/** The bucket heading, then one swatch, label and value per severity, as `bucketTooltipBody`. */
const TooltipBody = <M>(h: Html.H<M>, tooltip: BucketTooltip) =>
	h.div
		.class("grid min-w-[9rem] max-w-[22rem] items-start gap-1.5")
		.onMount(PortalVolumeTooltip({}))
		.children(
			h.div
				.class("border-border-subtle border-b pb-1.5 text-muted-foreground")
				.children(tooltip.heading),
			h.div.class("grid gap-1.5").children(
				Arr.map(tooltip.rows, (row, index) =>
					h.div
						.key(`${index}:${row.label}`)
						.class(
							row.label === tooltip.highlighted
								? "flex w-full items-center gap-2 [&_*]:font-semibold"
								: "flex items-center gap-2 w-full",
						)
						.children(
							Swatch(h, { color: row.color, dashed: row.dashed }),
							HStack(h, {
								gap: "3",
								align: "center",
								justify: "between",
								grow: true,
								className: "leading-none",
							}).children(
								Typography(h, { tone: "muted", truncate: true, className: "min-w-0" })
									.attr("title", row.label)
									.children(row.label),
								Typography(h, {
									tone: "foreground",
									weight: "medium",
									numeric: true,
									className: "shrink-0",
								}).children(row.value),
							),
						),
				),
			),
			tooltip.total !== undefined &&
				HStack(h, {
					gap: "3",
					align: "center",
					justify: "between",
					className: "border-border-subtle border-t pt-1.5 leading-none",
				}).children(
					Typography(h, { tone: "muted" }).children("Total"),
					Typography(h, { tone: "foreground", weight: "medium", numeric: true }).children(
						tooltip.total,
					),
				),
		)

/** The plot frame: the plot box the chart host draws into, and the tooltip body it moves into place. */
export const VolumePlotFrame = <M>(
	h: Html.H<M>,
	options: Readonly<{
		spec: ChartSpec
		tooltip: Option.Option<ChartTooltip>
		onReport: (report: VolumeChartReport) => M
	}>,
) =>
	h.div
		.attrs({ class: cn("flex flex-col select-none", "h-full w-full"), "data-chart-host": "canvas" })
		.children(
			h.div
				.attrs({
					class: "relative min-h-0 flex-1",
					[PLOT_BOX_ATTRIBUTE]: "",
					[CHART_SPEC_ATTRIBUTE]: encodeChartSpec(options.spec),
					[CHART_LABEL_ATTRIBUTE]: "Log volume by severity",
				})
				.onMount(HostVolumeChart({}).pipe(Mount.map(options.onReport)))
				.children(
					h.div
						.attrs({
							class: "ts-chart-host",
							style: styleText({ position: "relative", width: "100%" }),
						})
						.children(
							h.div.attrs({
								class: "ts-chart-surface",
								style: styleText({ width: "100%", height: "100%" }),
							}),
						),
					h.div.attrs({
						"aria-hidden": "true",
						class: "pointer-events-none absolute top-0 left-0",
						"data-chart-plot": "",
					}),
					h.div.attrs({ hidden: "", "data-chart-tooltip-holder": "" }).children(
						Option.match(options.tooltip, {
							onNone: () => null,
							onSome: (tooltip) => (tooltip._tag === "Bucket" ? TooltipBody(h, tooltip) : null),
						}),
					),
				),
		)
