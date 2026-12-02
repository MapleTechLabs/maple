import { formatNumber, formatPercent, formatValueByUnit } from "@maple/ui/lib/format"
import { cn } from "@maple/ui/lib/utils"
import { Option, Array as Arr } from "effect"
import { Submodel } from "foldkit"
import type { Html, HtmlBuilder } from "foldkit/html"
import { pressable } from "../ui/pressable"
import { Message, type Model } from "./chart"
import { MeasureChartContainer } from "./foldkit/chart-mounts"
import { funnelStages, type Stage } from "./funnel-stages"
import { typography, typographyClass } from "../ui/typography"
import { swatch } from "../ui/swatch"
import { chartNoData } from "../ui/chart-frame"
import { barFillClass } from "../ui/meter"
import { hstack, vstack } from "../ui/stack"

// The funnel bars chart. The hovered stage is `activeKey` (its index), the hovered breakdown group
// `activeGroup`. TODO(funnel-legend): the legend's "+N" chip for chips that wrapped out of its one
// line.

export interface FunnelChartInputs {
	readonly data: ReadonlyArray<Record<string, unknown>>
	readonly className?: string | undefined
	readonly unit?: string | undefined
	readonly showStepPercent?: boolean | undefined
	/** Ordered steps of one funnel draw in one hue; categories drawn as a funnel keep their own. */
	readonly isSingleHue?: boolean | undefined
}

type H = HtmlBuilder<Message>

export const fmtValue = (value: number, unit?: string): string =>
	unit !== undefined && unit !== "" ? formatValueByUnit(value, unit) : formatNumber(value)

export const FUNNEL_ROW_GAP = 6
export const FUNNEL_ROW_MIN_H = 22
const ROW_FULL_H = FUNNEL_ROW_MIN_H + FUNNEL_ROW_GAP
const MORE_ROW_H = 16
const GROUP_BAR_H = 8
const BAR_MIN_H = 10
const BAR_MAX_H = 28
/** A row's label line and the gap under it, above its bar. */
const ROW_LABEL_H = 14
export const PERCENT_FLOOR = { floor: 0.0005 }
export const FUNNEL_LEGEND_H = 18

const sep = (h: H, glyph: string): Html => h.span([h.Class("px-1 text-foreground-faint")], [glyph])

const tooltipSwatch = (h: H, className: string, color: string): Html =>
	h.span([h.Class(className), h.Style({ "background-color": color })])

const legendRow = (
	h: H,
	legend: ReadonlyArray<{ name: string; color: string }>,
	hoverGroup: string | null,
): Html =>
	hstack(h, { align: "start", className: "shrink-0 gap-x-3 text-3xs leading-none text-muted-foreground" }, [
		hstack(
			h,
			{
				align: "center",
				wrap: true,
				shrink: true,
				grow: true,
				className: "relative gap-x-3 gap-y-0.5 overflow-hidden",
				attributes: [
					h.Style({ "max-height": `${FUNNEL_LEGEND_H}px` }),
					h.DataAttribute("slot", "funnel-legend"),
				],
			},
			Arr.map(legend, (entry) =>
				pressable(
					h,
					{
						className: cn(
							"flex min-w-0 cursor-default items-center gap-1 transition-opacity",
							hoverGroup !== null && hoverGroup !== entry.name && "opacity-50",
						),
						attributes: [
							h.OnMouseEnter(
								Message.ChangedActiveGroup({ maybeGroup: Option.some(entry.name) }),
							),
							h.OnMouseLeave(Message.ChangedActiveGroup({ maybeGroup: Option.none() })),
							h.Title(entry.name),
						],
					},
					[swatch(h, { color: entry.color }), typography(h, { truncate: true }, [entry.name])],
				),
			),
		),
	])

export type FunnelFlags = Readonly<{
	unit: string | undefined
	showShareOfFirst: boolean
	showStepConversion: boolean
}>

const stageNumbers = (
	h: H,
	stage: Stage,
	hoverGroup: string | null,
	flags: FunnelFlags,
): ReadonlyArray<Html> => {
	const found =
		hoverGroup === null
			? Option.none()
			: Arr.findFirst(stage.groups, (group) => group.name === hoverGroup)
	if (Option.isSome(found)) {
		const hovered = found.value
		return [
			tooltipSwatch(h, "mr-1 inline-block size-2 rounded-xs align-middle", hovered.color),
			typography(h, { tone: "soft" }, [fmtValue(hovered.value, flags.unit)]),
			...(flags.showShareOfFirst
				? [sep(h, "·"), h.span([], [formatPercent(hovered.pctOfFirst, PERCENT_FLOOR)])]
				: []),
		]
	}
	return [
		typography(h, { tone: "soft" }, [fmtValue(stage.value, flags.unit)]),
		...(flags.showShareOfFirst
			? [sep(h, "·"), h.span([], [formatPercent(stage.pctOfFirst, PERCENT_FLOOR)])]
			: []),
		...(flags.showStepConversion && stage.pctOfPrev !== null
			? [sep(h, "↓"), h.span([], [formatPercent(stage.pctOfPrev, PERCENT_FLOOR)])]
			: []),
	]
}

const groupBars = (
	h: H,
	stage: Stage,
	hoverGroup: string | null,
	fade: number,
	unit: string | undefined,
): Html =>
	vstack(
		h,
		{ gap: "0.5", className: "w-full", attributes: [h.DataAttribute("slot", "funnel-group-bars")] },
		Arr.map(stage.groups, (group) =>
			h.div(
				[
					h.Class("relative h-1.5 w-full overflow-hidden rounded-xs bg-foreground/5"),
					h.OnMouseEnter(Message.ChangedActiveGroup({ maybeGroup: Option.some(group.name) })),
					h.OnMouseLeave(Message.ChangedActiveGroup({ maybeGroup: Option.none() })),
					h.Title(`${group.name} · ${fmtValue(group.value, unit)}`),
				],
				[
					h.div([
						h.Class(barFillClass()),
						h.Style({
							width: `${group.widthPct * 100}%`,
							"background-color": group.color,
							opacity: String(
								(hoverGroup !== null && hoverGroup !== group.name ? 0.35 : 1) * fade,
							),
							transition: "opacity 140ms ease, width 220ms ease",
						}),
					]),
				],
			),
		),
	)

/** How many stages fit the measured height, and how thick their bars are. */
export const funnelLayout = (stageCount: number, legendCount: number, height: number) => {
	const isGrouped = legendCount > 0
	const rowFullH = isGrouped ? FUNNEL_ROW_MIN_H + legendCount * GROUP_BAR_H + FUNNEL_ROW_GAP : ROW_FULL_H
	const chromeH = MORE_ROW_H + (isGrouped ? FUNNEL_LEGEND_H : 0)
	const maxRows = height > 0 ? Math.max(1, Math.floor((height - chromeH) / rowFullH)) : stageCount
	const truncated = stageCount > maxRows
	const visibleCount = truncated ? maxRows : stageCount
	// With room to spare the bars thicken, so a few steps fill a tall panel instead of floating in it.
	const barH =
		height > 0
			? Math.round(
					Math.min(
						BAR_MAX_H,
						Math.max(
							BAR_MIN_H,
							(height - chromeH) / visibleCount - FUNNEL_ROW_GAP - ROW_LABEL_H - 4,
						),
					),
				)
			: BAR_MIN_H
	return { isGrouped, truncated, visibleCount, barH, hiddenCount: stageCount - visibleCount }
}

export const view = /* @__PURE__ */ Submodel.defineView<Model, Message, FunnelChartInputs>(
	(model, inputs, h) => {
		const { stages, legend } = funnelStages(inputs.data)
		if (stages.length === 0) return chartNoData(h, { className: inputs.className })
		const { isGrouped, truncated, visibleCount, barH, hiddenCount } = funnelLayout(
			stages.length,
			legend.length,
			model.containerHeight,
		)
		const visible = stages.slice(0, visibleCount)
		const hover = Option.getOrNull(model.activeKey)
		const hoverGroup = Option.getOrNull(model.activeGroup)
		const flags: FunnelFlags = {
			unit: inputs.unit,
			showShareOfFirst: inputs.showStepPercent !== false,
			showStepConversion: inputs.showStepPercent === true,
		}
		return h.div(
			[
				h.Class(
					cn(
						"flex h-full w-full flex-col gap-1.5 overflow-hidden px-1 select-none",
						truncated ? "justify-start" : "justify-center",
						inputs.className,
					),
				),
				h.Style({ "row-gap": `${FUNNEL_ROW_GAP}px` }),
				h.OnMount(MeasureChartContainer()),
				h.OnMouseLeave(Message.LeftChart()),
			],
			[
				...(isGrouped ? [legendRow(h, legend, hoverGroup)] : []),
				...Arr.map(visible, (stage, i) => {
					const key = String(i)
					const fade = hover !== null && hover !== key ? 0.55 : 1
					return vstack(
						h,
						{
							gap: "0.5",
							justify: "center",
							className: "min-h-0",
							attributes: [
								h.Style({ "min-height": `${FUNNEL_ROW_MIN_H}px` }),
								h.OnMouseEnter(Message.EnteredLegendItem({ key })),
							],
						},
						[
							hstack(
								h,
								{
									gap: "2",
									align: "baseline",
									justify: "between",
									className: "text-2xs leading-none",
								},
								[
									h.span(
										[
											h.Class(
												cn(
													"truncate",
													stage.unnamed
														? typographyClass({
																tone: "muted",
																className: "italic",
															})
														: "text-foreground-soft",
												),
											),
											h.Title(stage.name),
										],
										[stage.name],
									),
									typography(
										h,
										{ tone: "muted", numeric: true, className: "shrink-0" },
										stageNumbers(h, stage, hoverGroup, flags),
									),
								],
							),
							isGrouped
								? groupBars(h, stage, hoverGroup, fade, inputs.unit)
								: stageBar(h, stage, fade, barH, inputs.isSingleHue === true),
						],
					)
				}),
				...(hiddenCount > 0
					? [
							typography(
								h,
								{ size: "3xs", tone: "muted", as: "div", className: "shrink-0 leading-none" },
								[`+${hiddenCount} more`],
							),
						]
					: []),
			],
		)
	},
)

const stageBar = (h: H, stage: Stage, fade: number, height: number, isSingleHue: boolean): Html =>
	h.div(
		[
			h.Class("relative w-full overflow-hidden rounded-xs bg-foreground/5"),
			h.Style({ height: `${height}px` }),
		],
		[
			h.div([
				h.Class(barFillClass()),
				h.Style({
					width: `${stage.widthPct * 100}%`,
					"background-color": isSingleHue ? "var(--chart-2)" : stage.color,
					opacity: String(fade),
					transition: "opacity 140ms ease, width 220ms ease",
				}),
			]),
		],
	)
