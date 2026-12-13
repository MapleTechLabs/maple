// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Mount, type View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { formatPercent } from "@maple/ui/lib/format"
import { cn } from "@maple/ui/lib/utils"
import { Number as Num, Array as Arr, Option } from "effect"
import { Message } from "../../charts/chart"
import {
	FUNNEL_LEGEND_H,
	FUNNEL_ROW_GAP,
	FUNNEL_ROW_MIN_H,
	type FunnelChartInputs,
	type FunnelFlags,
	fmtValue,
	funnelLayout,
	PERCENT_FLOOR,
} from "../../charts/funnel-chart"
import { funnelStages, type Stage } from "../../charts/funnel-stages"
import { barFillClass } from "../meter.helpers"
import { typographyClass } from "../typography.helpers"
import { ChartNoData } from "../ChartFrame"
import { Pressable } from "../Pressable"
import { HStack, VStack } from "../Stack"
import { styleText } from "../style-text"
import { Swatch } from "../Swatch"
import { Typography } from "../Typography"
import type { ChartViewOptions } from "./Chart"
import { MeasureChartContainer } from "./ChartMounts"

// The funnel bars chart (Effect UI), as `../../charts/funnel-chart`. The hovered stage is the chart
// Model's `activeKey` (its index), the hovered breakdown group `activeGroup`.

export { type FunnelChartInputs, fmtValue } from "../../charts/funnel-chart"

type Emit<M> = (message: Message) => M

const Sep = <M>(h: Html.H<M>, glyph: string) => h.span.class("px-1 text-foreground-faint").children(glyph)

const enterGroup = (name: string) => Message.ChangedActiveGroup({ maybeGroup: Option.some(name) })
const leaveGroup = () => Message.ChangedActiveGroup({ maybeGroup: Option.none() })

const LegendRow = <M>(
	h: Html.H<M>,
	legend: ReadonlyArray<{ name: string; color: string }>,
	hoverGroup: string | null,
	onMessage: Emit<M>,
) =>
	HStack(h, {
		align: "start",
		className: "shrink-0 gap-x-3 text-3xs leading-none text-muted-foreground",
	}).children(
		HStack(h, {
			align: "center",
			wrap: true,
			shrink: true,
			grow: true,
			className: "relative gap-x-3 gap-y-0.5 overflow-hidden",
		})
			.attrs({
				style: styleText({ "max-height": `${FUNNEL_LEGEND_H}px` }),
				"data-slot": "funnel-legend",
			})
			.children(
				Arr.map(legend, (entry) =>
					Pressable(h, {
						className: cn(
							"flex min-w-0 cursor-default items-center gap-1 transition-opacity",
							hoverGroup !== null && hoverGroup !== entry.name && "opacity-50",
						),
					})
						.attr("title", entry.name)
						.on("pointerenter", onMessage(enterGroup(entry.name)))
						.on("pointerleave", onMessage(leaveGroup()))
						.children(
							Swatch(h, { color: entry.color, round: true, className: "size-1.5" }),
							Typography(h, { truncate: true }).children(entry.name),
						),
				),
			),
	)

const StageNumbers = <M>(
	h: Html.H<M>,
	stage: Stage,
	hoverGroup: string | null,
	flags: FunnelFlags,
): ReadonlyArray<View.Content<M>> => {
	const found =
		hoverGroup === null
			? Option.none()
			: Arr.findFirst(stage.groups, (group) => group.name === hoverGroup)
	if (Option.isSome(found)) {
		const hovered = found.value
		return [
			h.span.attrs({
				class: "mr-1 inline-block size-1.5 rounded-full align-middle",
				style: styleText({ "background-color": hovered.color }),
			}),
			Typography(h, { tone: "soft" }).children(fmtValue(hovered.value, flags.unit)),
			...(flags.showShareOfFirst
				? [Sep(h, "·"), h.span.children(formatPercent(hovered.pctOfFirst, PERCENT_FLOOR))]
				: []),
		]
	}
	return [
		Typography(h, { tone: "soft" }).children(fmtValue(stage.value, flags.unit)),
		...(flags.showShareOfFirst
			? [Sep(h, "·"), h.span.children(formatPercent(stage.pctOfFirst, PERCENT_FLOOR))]
			: []),
		...(flags.showStepConversion && stage.pctOfPrev !== null
			? [Sep(h, "↓"), h.span.children(formatPercent(stage.pctOfPrev, PERCENT_FLOOR))]
			: []),
	]
}

const BarFill = <M>(h: Html.H<M>, widthPct: number, color: string, opacity: number) =>
	h.div.attrs({
		class: cn(barFillClass(), "rounded-sm"),
		style: styleText({
			width: `${Num.multiply(widthPct, 100)}%`,
			"background-color": color,
			opacity: String(opacity),
			transition: "opacity 150ms ease, width 220ms ease",
		}),
	})

const GroupBars = <M>(
	h: Html.H<M>,
	stage: Stage,
	hoverGroup: string | null,
	fade: number,
	unit: string | undefined,
	onMessage: Emit<M>,
) =>
	VStack(h, { gap: "0.5", className: "w-full" })
		.attr("data-slot", "funnel-group-bars")
		.children(
			Arr.map(stage.groups, (group) =>
				h.div
					.attrs({
						class: "relative h-1.5 w-full overflow-hidden rounded-sm bg-foreground/[0.06]",
						title: `${group.name} · ${fmtValue(group.value, unit)}`,
					})
					.on("pointerenter", onMessage(enterGroup(group.name)))
					.on("pointerleave", onMessage(leaveGroup()))
					.children(
						BarFill(
							h,
							group.widthPct,
							group.color,
							Num.multiply(hoverGroup !== null && hoverGroup !== group.name ? 0.35 : 1, fade),
						),
					),
			),
		)

const StageBar = <M>(h: Html.H<M>, stage: Stage, fade: number, height: number, isSingleHue: boolean) =>
	h.div
		.attrs({
			class: "relative w-full shrink-0 overflow-hidden rounded-sm bg-foreground/[0.06]",
			style: styleText({ height: `${height}px` }),
		})
		.children(BarFill(h, stage.widthPct, isSingleHue ? "var(--primary)" : stage.color, fade))

export const FunnelChart = <M>(h: Html.H<M>, options: ChartViewOptions<M> & FunnelChartInputs) => {
	const { model, onMessage } = options
	const { stages, legend } = funnelStages(options.data)
	if (stages.length === 0) return ChartNoData(h, { className: options.className })
	const { isGrouped, truncated, visibleCount, barH, hiddenCount } = funnelLayout(
		stages.length,
		legend.length,
		model.containerHeight,
	)
	const visible = stages.slice(0, visibleCount)
	const hover = Option.getOrNull(model.activeKey)
	const hoverGroup = Option.getOrNull(model.activeGroup)
	const flags: FunnelFlags = {
		unit: options.unit,
		showShareOfFirst: options.showStepPercent !== false,
		showStepConversion: options.showStepPercent === true,
	}
	return h.div
		.attrs({
			class: cn(
				"flex h-full w-full flex-col overflow-hidden px-1 select-none",
				truncated ? "justify-start" : "justify-center",
				options.className,
			),
			style: styleText({ "row-gap": `${FUNNEL_ROW_GAP}px` }),
		})
		.onMount(MeasureChartContainer().pipe(Mount.map(onMessage)))
		.on("pointerleave", onMessage(Message.LeftChart()))
		.children(
			isGrouped && LegendRow(h, legend, hoverGroup, onMessage),
			Arr.map(visible, (stage, i) => {
				const key = String(i)
				const isHovered = hover === key
				const fade = hover !== null && !isHovered ? 0.55 : 1
				return VStack(h, {
					gap: "1",
					justify: "center",
					className: cn(
						"-mx-1.5 shrink-0 rounded-sm px-1.5 py-0.5",
						isHovered && "bg-foreground/[0.04]",
					),
				})
					.attr("style", styleText({ "min-height": `${FUNNEL_ROW_MIN_H}px` }))
					.on("pointerenter", onMessage(Message.EnteredLegendItem({ key })))
					.children(
						HStack(h, {
							gap: "2",
							align: "baseline",
							justify: "between",
							className: "text-2xs leading-none",
						}).children(
							h.span
								.attrs({
									class: cn(
										"truncate",
										stage.unnamed
											? typographyClass({ tone: "muted", className: "italic" })
											: isHovered
												? "text-foreground"
												: "text-foreground-soft",
									),
									title: stage.name,
								})
								.children(stage.name),
							Typography(h, { tone: "muted", numeric: true, className: "shrink-0" }).children(
								StageNumbers(h, stage, hoverGroup, flags),
							),
						),
						isGrouped
							? GroupBars(h, stage, hoverGroup, fade, options.unit, onMessage)
							: StageBar(h, stage, fade, barH, options.isSingleHue === true),
					)
			}),
			hiddenCount > 0 &&
				Typography(h, {
					size: "3xs",
					tone: "muted",
					as: "div",
					className: "shrink-0 leading-none",
				}).children(`+${hiddenCount} more`),
		)
}
