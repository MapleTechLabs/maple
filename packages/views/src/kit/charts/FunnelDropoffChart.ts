// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Mount, type View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { EMPTY_VALUE, formatPercent } from "@maple/ui/lib/format"
import { TONE_TEXT } from "@maple/ui/lib/tone"
import { cn } from "@maple/ui/lib/utils"
import { Number as Num, Array as Arr, Option } from "effect"
import { Message } from "../../charts/chart"
import {
	type ColumnContext,
	DROPOFF_LOST_CLASS,
	DROPOFF_STEP_GAP,
	DROPOFF_TIP_W,
	dropoffLayout,
} from "../../charts/funnel-dropoff-chart"
import { fmtSpan, leaverRows, type Step, toSteps } from "../../charts/funnel-dropoff-steps"
import { type FunnelChartInputs, fmtValue } from "../../charts/funnel-chart"
import { pickValueField } from "../../charts/series/breakdown-rows"
import { typographyClass } from "../typography.helpers"
import { ChartNoData } from "../ChartFrame"
import { Separator } from "../Display"
import { Eyebrow } from "../Eyebrow"
import { Icon } from "../Icon"
import { HStack, VStack } from "../Stack"
import { styleText } from "../style-text"
import { Swatch } from "../Swatch"
import { Typography } from "../Typography"
import type { ChartViewOptions } from "./Chart"
import { MeasureChartContainer } from "./ChartMounts"

// `FunnelDropoffChart` (Effect UI), as `../../charts/funnel-dropoff-chart`: one column per step,
// what was lost above each bar, and a hover card. The hovered column is the Model's `activeKey`.

const DOTTED_GRID_IMAGE =
	"repeating-linear-gradient(to right, color-mix(in oklch, var(--foreground) 14%, transparent) 0 2px, transparent 2px 6px)"
const LOST_HATCH_IMAGE =
	"repeating-linear-gradient(-45deg, color-mix(in oklch, var(--foreground) 5%, transparent) 0 4px, transparent 4px 8px)"
const BAR_GAP_PX = 2
const GRID_LEVELS = [25, 50, 75, 100] as const

const TipRow = <M>(
	h: Html.H<M>,
	glyph: View.Content<M>,
	label: string,
	value: string,
	share: string | undefined,
	shareClass: string,
) =>
	HStack(h, { gap: "3", align: "center", justify: "between", className: "py-px tabular-nums" }).children(
		HStack(h, { gap: "1.5", as: "span", className: typographyClass({ tone: "muted" }) }).children(
			glyph,
			label,
		),
		HStack(h, { gap: "1.5", align: "baseline", as: "span", className: "truncate" }).children(
			Typography(h, { tone: "foreground", weight: "semibold" }).children(value),
			share !== undefined && h.span.class(cn("text-3xs", shareClass)).children(share),
		),
	)

const LeaversBlock = <M>(h: Html.H<M>, hovered: Step): ReadonlyArray<View.Content<M>> =>
	hovered.leavers.length > 0 && hovered.dropped > 0
		? [
				Separator(h, "horizontal", "-mx-3 my-1.5 data-[orientation=horizontal]:w-auto"),
				Eyebrow(h, { as: "div", className: "mb-1 flex items-center gap-1.5" }, [
					Icon(h, "ArrowDownIcon", { size: 10, className: TONE_TEXT.crit }),
					"Dropped here went to",
				]),
				...Arr.map(leaverRows(hovered.leavers, hovered.dropped), (entry) =>
					h.div.class("my-0.5").children(
						HStack(h, { gap: "2" }).children(
							h.span
								.class(
									cn(
										typographyClass({ truncate: true, className: "min-w-0 flex-1" }),
										entry.ended ? "text-muted-foreground" : "text-foreground-soft",
									),
								)
								.children(entry.name),
							Typography(h, { tone: "muted", numeric: true }).children(
								formatPercent(entry.share),
							),
						),
						h.div.class("relative mt-0.5 h-1 rounded-sm bg-foreground/[0.06]").children(
							h.div.attrs({
								class: cn(
									"absolute inset-y-0 left-0 rounded-sm",
									entry.ended ? "bg-foreground/25" : "bg-primary",
								),
								style: styleText({ width: `${Num.multiply(entry.share, 100)}%` }),
							}),
						),
					),
				),
			]
		: []

const Tooltip = <M>(h: Html.H<M>, hovered: Step, prev: Step, left: number, unit: string | undefined) =>
	h.div
		.attrs({
			class: "pointer-events-none absolute top-5 z-10 rounded-lg border bg-popover px-3 py-2.5 text-2xs shadow-popup",
			style: styleText({ left: `${left}px`, width: `${DROPOFF_TIP_W}px` }),
			"data-slot": "funnel-dropoff-tooltip",
		})
		.children(
			HStack(h, {
				gap: "1.5",
				align: "center",
				shrink: true,
				className: "mb-1.5 font-medium text-foreground",
			}).children(
				Typography(h, { truncate: true }).children(prev.name),
				Icon(h, "ArrowRightIcon", { size: 12, className: "shrink-0 text-muted-foreground" }),
				Typography(h, { truncate: true }).children(hovered.name),
			),
			HStack(h, {
				align: "stretch",
				className: "mb-1.5 h-1.5 gap-px overflow-hidden rounded-sm",
			}).children(
				h.div.attrs({
					class: "bg-severity-info",
					style: styleText({ width: `${Num.multiply(hovered.ofPrev ?? 0, 100)}%` }),
				}),
				h.div.class("flex-1 bg-severity-error/70"),
			),
			TipRow(
				h,
				Icon(h, "ArrowRightIcon", { size: 12, className: "text-severity-info" }),
				"converted",
				fmtValue(hovered.value, unit),
				formatPercent(hovered.ofPrev ?? 0),
				"text-severity-info",
			),
			TipRow(
				h,
				Icon(h, "ArrowDownIcon", { size: 12, className: TONE_TEXT.crit }),
				"dropped",
				fmtValue(hovered.dropped, unit),
				prev.value > 0 ? formatPercent(Num.divideUnsafe(hovered.dropped, prev.value)) : EMPTY_VALUE,
				TONE_TEXT.crit,
			),
			hovered.p50Ms !== undefined &&
				TipRow(
					h,
					Icon(h, "ClockIcon", { size: 12, className: "text-muted-foreground" }),
					"time between",
					`p50 ${fmtSpan(hovered.p50Ms)}`,
					Option.getOrUndefined(
						Option.map(Option.fromUndefinedOr(hovered.p90Ms), (p90Ms) => `p90 ${fmtSpan(p90Ms)}`),
					),
					"text-muted-foreground",
				),
			LeaversBlock(h, hovered),
		)

const GroupBars = <M>(h: Html.H<M>, ctx: ColumnContext, step: Step, index: number) =>
	HStack(h, { gap: "0.5", align: "end", className: "h-full" }).children(
		Arr.map(step.groups, (group) => {
			const max = ctx.steps[0]?.value ?? 1
			const height = Num.divideUnsafe(group.value, max)
			const capH = Num.ReducerMax.combine(
				0,
				Num.divideUnsafe(Num.subtract(group.prev, group.value), max),
			)
			return h.div
				.attrs({
					class: "relative h-full flex-1",
					title: `${group.name} · ${fmtValue(group.value, ctx.unit)}`,
				})
				.children(
					index > 0 &&
						capH > 0 &&
						h.div.attrs({
							class: cn("absolute inset-x-0 rounded-sm", DROPOFF_LOST_CLASS),
							style: styleText({
								bottom: `calc(${Num.multiply(height, 100)}% + ${BAR_GAP_PX}px)`,
								height: `max(0px, calc(${Num.multiply(capH, 100)}% - ${BAR_GAP_PX}px))`,
								"background-image": LOST_HATCH_IMAGE,
							}),
						}),
					h.div.attrs({
						class: "absolute inset-x-0 bottom-0 rounded-sm rounded-b-2xs",
						style: styleText({
							height: `${Num.multiply(height, 100)}%`,
							"background-color": group.color,
						}),
					}),
				)
		}),
	)

const barPctOf = (step: Step) =>
	Num.ReducerMax.combine(Num.multiply(step.ofFirst, 100), step.value > 0 ? 1.5 : 0)

const PlainBars = <M>(h: Html.H<M>, step: Step, prev: Step | undefined): ReadonlyArray<View.Content<M>> => {
	const barPct = barPctOf(step)
	const capPct = prev !== undefined ? Num.ReducerMax.combine(0, Num.subtract(barPctOf(prev), barPct)) : 0
	return [
		...(prev !== undefined && capPct > 0
			? [
					h.div.attrs({
						class: cn("absolute inset-x-0 rounded-sm", DROPOFF_LOST_CLASS),
						style: styleText({
							bottom: `calc(${barPct}% + ${BAR_GAP_PX}px)`,
							height: `max(0px, calc(${capPct}% - ${BAR_GAP_PX}px))`,
							"background-image": LOST_HATCH_IMAGE,
						}),
						"data-slot": "funnel-dropoff-lost",
					}),
				]
			: []),
		h.div.attrs({
			class: "absolute inset-x-0 bottom-0 rounded-sm rounded-b-2xs bg-primary",
			style: styleText({
				height: `${barPct}%`,
				transition: "height 220ms ease",
			}),
			"data-slot": "funnel-dropoff-bar",
		}),
	]
}

const Pill = <M>(h: Html.H<M>, ctx: ColumnContext, step: Step, prev: Step, isLast: boolean) => {
	const lostShare = prev.value > 0 ? Num.divideUnsafe(step.dropped, prev.value) : 0
	return HStack(h, {
		gap: "2",
		align: "center",
		as: "span",
		className:
			"absolute bottom-1.5 left-1.5 rounded-md bg-surface-float backdrop-blur-sm px-1.5 py-1 text-2xs leading-none tabular-nums whitespace-nowrap shadow-raised ring-1 ring-border-subtle",
	})
		.attr("data-slot", "funnel-dropoff-pill")
		.children(
			HStack(h, {
				gap: "1",
				align: "center",
				as: "span",
				className: "font-semibold text-foreground",
			}).children(
				Icon(h, isLast ? "CircleCheckIcon" : "ArrowRightIcon", {
					size: 12,
					className: "text-severity-info",
				}),
				formatPercent(step.ofPrev ?? 0),
			),
			ctx.pillLoss &&
				lostShare > 0 &&
				HStack(h, {
					gap: "1",
					align: "center",
					as: "span",
					className: "text-foreground-soft",
				}).children(
					Icon(h, "ArrowDownIcon", { size: 12, className: TONE_TEXT.crit }),
					formatPercent(lostShare),
				),
			ctx.pillTime &&
				step.p50Ms !== undefined &&
				Typography(h, { tone: "muted" })
					.attr("title", "Median time from the previous step")
					.children(fmtSpan(step.p50Ms)),
		)
}

const StepHeader = <M>(
	h: Html.H<M>,
	ctx: ColumnContext,
	step: Step,
	index: number,
	onMessage: (m: Message) => M,
) => {
	const isHovered = ctx.hover === index
	return VStack(h, {
		gap: "1",
		shrink: true,
		className: cn("-mx-1 rounded-sm px-1 py-1 leading-none", isHovered && "bg-foreground/[0.035]"),
	})
		.on("pointerenter", onMessage(Message.EnteredLegendItem({ key: String(index) })))
		.children(
			HStack(h, { gap: "1.5", align: "center", shrink: true }).children(
				Typography(h, {
					size: "3xs",
					tone: "muted",
					numeric: true,
					className:
						"flex size-4 shrink-0 items-center justify-center rounded-sm bg-foreground/[0.06]",
				}).children(String(Num.increment(index))),
				h.span
					.attrs({
						class: cn(
							"truncate text-2xs font-medium",
							step.unnamed
								? typographyClass({ tone: "muted", className: "italic" })
								: isHovered
									? "text-foreground"
									: "text-foreground-soft",
						),
						title: step.name,
					})
					.children(step.name),
			),
			HStack(h, { gap: "2", align: "baseline", className: "pt-0.5" }).children(
				Typography(h, {
					size: "lg",
					tone: "foreground",
					weight: "medium",
					numeric: true,
					truncate: true,
				}).children(ctx.showPercent ? formatPercent(step.ofFirst) : fmtValue(step.value, ctx.unit)),
				Typography(h, { size: "2xs", tone: "muted", numeric: true, truncate: true }).children(
					ctx.showPercent ? fmtValue(step.value, ctx.unit) : index === 0 ? "entered" : "reached",
				),
			),
		)
}

const StepBarColumn = <M>(
	h: Html.H<M>,
	ctx: ColumnContext,
	step: Step,
	index: number,
	onMessage: (m: Message) => M,
) => {
	const prev = ctx.visible[Num.decrement(index)]
	const isHovered = ctx.hover === index
	const fade = ctx.hover !== null && !isHovered ? 0.42 : 1
	const isLast = index === Num.decrement(ctx.steps.length)
	return h.div
		.attrs({
			class: cn("relative h-full min-w-0", isHovered && "rounded-sm bg-foreground/[0.035]"),
			style: styleText({ opacity: String(fade), transition: "opacity 150ms ease" }),
			"data-slot": "funnel-dropoff-step",
		})
		.on("pointerenter", onMessage(Message.EnteredLegendItem({ key: String(index) })))
		.children(
			ctx.isGrouped ? GroupBars(h, ctx, step, index) : PlainBars(h, step, prev),
			prev !== undefined && ctx.showPercent && step.ofPrev !== null && Pill(h, ctx, step, prev, isLast),
		)
}

const Header = <M>(
	h: Html.H<M>,
	steps: ReadonlyArray<Step>,
	legend: ReadonlyArray<{ name: string; color: string }>,
	showPercent: boolean,
	unit: string | undefined,
) => {
	const first = steps[0]
	const last = steps[Num.decrement(steps.length)]
	return HStack(h, {
		gap: "3",
		align: "baseline",
		justify: "between",
		className: "shrink-0 pb-2 text-3xs leading-none",
	}).children(
		legend.length > 0
			? HStack(h, {
					align: "center",
					wrap: true,
					shrink: true,
					className: "gap-x-3 gap-y-0.5 text-muted-foreground",
				}).children(
					Arr.map(legend, (entry) =>
						HStack(h, { gap: "1", align: "center", shrink: true, as: "span" })
							.attr("title", entry.name)
							.children(
								Swatch(h, { color: entry.color, round: true, className: "size-1.5" }),
								Typography(h, { truncate: true }).children(entry.name),
							),
					),
				)
			: h.span,
		first !== undefined &&
			last !== undefined &&
			steps.length > 1 &&
			HStack(h, {
				gap: "1.5",
				align: "baseline",
				as: "span",
				className: "shrink-0 tabular-nums whitespace-nowrap",
			})
				.attr("data-slot", "funnel-dropoff-summary")
				.children(
					Typography(h, { tone: "muted" }).children(showPercent ? "Conversion rate" : "Converted"),
					Typography(h, { size: "2xs", tone: "foreground", weight: "semibold" }).children(
						showPercent
							? formatPercent(last.ofFirst)
							: `${fmtValue(last.value, unit)} of ${fmtValue(first.value, unit)}`,
					),
				),
	)
}

export const FunnelDropoffChart = <M>(h: Html.H<M>, options: ChartViewOptions<M> & FunnelChartInputs) => {
	const { model, onMessage } = options
	const { steps, legend } = toSteps(options.data, pickValueField(options.data))
	if (steps.length === 0 || (steps[0]?.value ?? 0) <= 0)
		return ChartNoData(h, { className: options.className })
	const hover = Option.match(model.activeKey, { onNone: () => null, onSome: Number })
	const { visible, hidden, hovered, hoveredPrev, tipLeft, ctx } = dropoffLayout(
		steps,
		legend.length > 0,
		model.containerWidth,
		hover,
		options,
	)
	return h.div
		.attrs({
			class: cn(
				"relative flex h-full w-full flex-col overflow-hidden px-1 select-none",
				options.className,
			),
			"data-slot": "funnel-dropoff",
		})
		.onMount(MeasureChartContainer().pipe(Mount.map(onMessage)))
		.on("pointerleave", onMessage(Message.LeftChart()))
		.children(
			Header(h, steps, legend, ctx.showPercent, options.unit),
			h.div
				.attrs({
					class: "grid shrink-0 border-b border-border-subtle pb-3",
					style: styleText({
						"grid-template-columns": `repeat(${visible.length}, minmax(0, 1fr))`,
						"column-gap": `${DROPOFF_STEP_GAP}px`,
					}),
				})
				.children(Arr.map(visible, (step, index) => StepHeader(h, ctx, step, index, onMessage))),
			h.div.attrs({ class: "relative mt-3 min-h-0 flex-1" }).children(
				h.div
					.attrs({ "aria-hidden": "true", class: "pointer-events-none absolute inset-0" })
					.children(
						...Arr.map(GRID_LEVELS, (pct) =>
							h.div.key(`grid-${pct}`).attrs({
								class: "absolute inset-x-0 h-px",
								style: styleText({
									bottom: `${pct}%`,
									"background-image": DOTTED_GRID_IMAGE,
								}),
							}),
						),
						h.div.class("absolute inset-x-0 bottom-0 h-px bg-foreground/25"),
					),
				h.div
					.attrs({
						class: "relative grid h-full",
						style: styleText({
							"grid-template-columns": `repeat(${visible.length}, minmax(0, 1fr))`,
							"column-gap": `${DROPOFF_STEP_GAP}px`,
						}),
					})
					.children(
						Arr.map(visible, (step, index) => StepBarColumn(h, ctx, step, index, onMessage)),
					),
			),
			hidden > 0 &&
				h.div
					.class("shrink-0 pt-1 text-3xs leading-none text-muted-foreground")
					.children(`+${hidden} more`),
			hovered !== undefined &&
				hoveredPrev !== undefined &&
				!ctx.isGrouped &&
				Tooltip(h, hovered, hoveredPrev, tipLeft, options.unit),
		)
}
