/** This cycle in one panel: plan and period, the three figures, the spend chart and the breakdown. */
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { TRIAL_PLAN_ID } from "@maple/domain/billing"
import { formatCurrency } from "@maple/domain/format"
import type { DailySpendResponse } from "@maple/domain/http"
import { formatDateInTimezone } from "@maple/ui/lib/timezone-format"
import { TONE_TEXT } from "@maple/ui/lib/tone"
import type { ChartSpec } from "@maple/views/charts/chart-spec"
import { resolveColor, type ThemeColors } from "@maple/views/charts/theme-colors"
import { BucketTooltipOf } from "@maple/views/kit/charts/BucketTooltip"
import { PlotFrame } from "@maple/views/kit/charts/PlotFrame"
import { ChartEmpty, ChartLoading } from "@maple/views/kit/ChartState"
import { CollapsibleView } from "@maple/views/kit/Collapsible"
import { DisclosureChevron } from "@maple/views/kit/DisclosureChevron"
import { Badge } from "@maple/views/kit/Display"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { Eyebrow } from "@maple/views/kit/Eyebrow"
import { Panel } from "@maple/views/kit/Panel"
import { Skeleton } from "@maple/views/kit/Skeleton"
import { StatFigure } from "@maple/views/kit/StatFigure"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { TextLinkButton } from "@maple/views/kit/TextLink"
import { Timestamp } from "@maple/views/kit/Timestamp"
import { styleText } from "@maple/views/kit/style-text"
import { Typography } from "@maple/views/kit/Typography"
import { stripClass } from "@maple/views/kit/rule.helpers"
import { Number as Num, DateTime, Array as Arr, Option, Record as Rec } from "effect"
import type { TrialStatus } from "../../../kit/billing/plan-gating"
import { sentenceCasePlanName } from "../../../kit/billing/plans"
import {
	buildCumulativeSeries,
	costBreakdown,
	FEATURE_COLORS,
	FEATURE_LABELS,
	SPEND_FEATURES,
	type SpendModel,
} from "./spend"
import { GatedControl } from "../../../kit/GatedControl"
import { SeriesLegend } from "../../../kit/SeriesLegend"
import { type BillingCtx, BillingTabMessage as Msg, failureOf, valueOf } from "./model"

type H = Html.H<Msg>

const dollars = (cents: number, currency: string) => formatCurrency(Num.divideUnsafe(cents, 100), currency)

/** The plot itself; the states around it reserve the legend strip too. */
const CHART_HEIGHT = 150
const SPEND_CHART_HEIGHT = 190

const BASE_COLOR = "var(--billing-base)"
const BANDS = ["base", ...SPEND_FEATURES] as const
/** The base band carries every fixed fee, so it names what joins the plan in it. */
const baseLabel = (spend: SpendModel): string => {
	const hasMonitors = Arr.some(spend.charges, (charge) => charge.kind === "monitors")
	const extras = [...(spend.addOns.length > 0 ? ["add-ons"] : []), ...(hasMonitors ? ["monitors"] : [])]
	return extras.length === 0 ? "Base plan" : `Plan + ${Arr.join(extras, " + ")}`
}
const bandLabel = (band: (typeof BANDS)[number], spend: SpendModel) =>
	band === "base" ? baseLabel(spend) : FEATURE_LABELS[band]
const bandColor = (band: (typeof BANDS)[number]) => (band === "base" ? BASE_COLOR : FEATURE_COLORS[band])

/** The custom properties the plot reads: the projection's primary and the chrome. */
export const SPEND_THEME_TOKENS = ["--primary", "--border", "--background"]

const Figure = (
	h: H,
	options: Readonly<{
		label: string
		value: string
		note: ReadonlyArray<View.Content<Msg> | string>
		valueClassName?: string | undefined
	}>,
) =>
	VStack(h, { gap: "2", shrink: true, className: "p-4" }).children(
		// The label every KPI tile uses (Overview's usage cards, the Stat widget).
		Eyebrow(h, {}, [options.label]),
		StatFigure(h, { size: "lg", value: options.value, valueClassName: options.valueClassName }),
		h.span.class("font-prose text-2xs text-muted-foreground").children(...options.note),
	)

export const CyclePanelSkeleton = (h: H) =>
	Panel(h).children(
		HStack(h, { align: "center", justify: "between", className: stripClass("header") }).children(
			Skeleton(h, { className: "h-4 w-28" }),
			Skeleton(h, { className: "h-3.5 w-44" }),
		),
		h.div.class("grid grid-cols-1 border-b sm:grid-cols-3").children(
			Arr.map([0, 1, 2], (index) =>
				VStack(h, { gap: "2", className: "p-4" })
					.key(String(index))
					.children(
						Skeleton(h, { className: "h-2.5 w-16" }),
						Skeleton(h, { className: "h-6 w-24" }),
						Skeleton(h, { className: "h-2.5 w-28" }),
					),
			),
		),
		Skeleton(h, { className: "m-4 h-40" }),
	)

const SpendChart = (h: H, ctx: BillingCtx, spend: SpendModel, daily: DailySpendResponse) => {
	const data = buildCumulativeSeries({
		daily,
		aiDaily: valueOf(ctx.queries.aiUsage) ?? undefined,
		model: spend,
	})
	if (data.length === 0)
		return ChartEmpty(h, { height: SPEND_CHART_HEIGHT }, ["No ingest recorded this cycle yet"])
	const colors: ThemeColors = valueOf(ctx.queries.themeColors) ?? {}
	const primary = resolveColor(colors, "--primary")
	const projected = Num.divideUnsafe(spend.projectedCents, 100)
	const peak = Num.ReducerMax.combineAll([projected, ...Arr.map(data, (point) => point.total ?? 0), 1])
	const yMax = Num.multiply(Math.ceil(Num.divideUnsafe(Num.multiply(peak, 1.1), 10)), 10)
	const latest = Option.getOrUndefined(Arr.findLast(data, (point) => !point.future))
	const lastPoint = data[Num.decrement(data.length)]
	const hasFuture = lastPoint !== undefined && lastPoint.future
	const spec: ChartSpec = {
		_tag: "SpendCumulative",
		points: Arr.map(data, (point) => ({
			date: point.date,
			dayMs: point.dayMs,
			bands: Rec.fromEntries(Arr.map(BANDS, (band) => [band, point[band]])),
			projected: point.projected,
			future: point.future,
		})),
		bands: Arr.map(BANDS, (band) => ({
			key: band,
			label: bandLabel(band, spend),
			color: bandColor(band),
		})),
		primary,
		chrome: {
			border: resolveColor(colors, "--border"),
			background: resolveColor(colors, "--background"),
		},
		projected,
		yMax,
		currency: spend.currency,
	}
	return VStack(h, {}).children(
		HStack(h, {
			align: "center",
			justify: "between",
			wrap: true,
			className: "gap-x-4 gap-y-1 px-4 pt-3",
		}).children(
			Typography(h, { size: "2xs", tone: "muted", weight: "medium" }).children(
				"Cumulative spend by feature",
			),
			// Colors only: the amounts live in the figures and the cost breakdown.
			SeriesLegend(h, {
				className: "gap-x-4",
				items: [
					...Arr.map(
						Arr.filter(BANDS, (band) => (latest?.[band] ?? 0) > 0),
						(band) => ({ key: band, label: bandLabel(band, spend), color: bandColor(band) }),
					),
					...(hasFuture
						? [
								{
									key: "projected",
									label: "Projection",
									color: primary,
									swatch: "dashed" as const,
								},
							]
						: []),
				],
			}),
		),
		h.div.class("px-2 pt-3 pb-2").children(
			h.div.attrs({ class: "w-full", style: styleText({ height: `${CHART_HEIGHT}px` }) }).children(
				PlotFrame(h, {
					chartId: "billing-spend",
					spec,
					ariaLabel: "Cumulative spend this cycle",
					className: "h-full w-full",
					onMessage: (message) => Msg.GotChartMessage({ message }),
					tooltipBody: BucketTooltipOf(h, ctx.model.chart.tooltip),
				}),
			),
		),
	)
}

const ChartSlot = (h: H, ctx: BillingCtx, spend: SpendModel) => {
	const daily = ctx.queries.daily
	// Without the credits' days the line would end short of a bill that charges for them.
	const isBilledForAi = Arr.some(
		spend.features,
		(feature) => feature.featureId === "ai_credits" && feature.overageCents > 0,
	)
	const dailyFailure = failureOf(daily)
	const failure = dailyFailure ?? (isBilledForAi ? failureOf(ctx.queries.aiUsage) : null)
	if (failure !== null)
		// A section of the cycle panel: the compact row, so the breakdown stays above the fold.
		return ErrorState(h, {
			failure,
			title: dailyFailure === null ? "Couldn't load AI credits" : "Couldn't load daily spend",
			variant: "row",
			onRetry: Msg.ClickedRetryDaily(),
			className: "rounded-none border-0 px-4 py-3",
		})
	const data = valueOf(daily)
	return data === null
		? ChartLoading(h, { variant: "area", height: SPEND_CHART_HEIGHT })
		: SpendChart(h, ctx, spend, data)
}

/** What makes up "Spent so far": the plan, each add-on and one usage overage line. */
const CostBreakdown = (h: H, ctx: BillingCtx, spend: SpendModel) =>
	CollapsibleView(
		h,
		{
			isOpen: ctx.model.isBreakdownOpen,
			onToggle: Msg.ToggledBreakdown(),
			panelId: "billing-cost-breakdown",
			panelClassName: "px-4 pb-2",
			triggerClassName:
				"flex w-full items-center gap-2 px-4 py-2.5 text-left outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring",
			trigger: [
				DisclosureChevron(h, {
					isOpen: ctx.model.isBreakdownOpen,
					size: 14,
					className: "text-muted-foreground",
				}).attr("aria-hidden", "true"),
				Typography(h, { size: "xs", weight: "medium" }).children("Cost breakdown"),
				h.span
					.class("truncate font-prose text-2xs text-muted-foreground")
					.children("What makes up the amount spent so far"),
			],
		},
		[
			h.div.class("divide-y divide-border-subtle").children(
				Arr.map(costBreakdown(spend), (line) =>
					HStack(h, { gap: "4", align: "baseline", justify: "between", className: "py-2" })
						.key(line.key)
						.children(
							h.div
								.class("min-w-0")
								.children(
									Typography(h, { size: "sm", as: "p" }).children(line.label),
									h.p
										.class("font-prose text-2xs text-muted-foreground")
										.children(line.detail),
								),
							Typography(h, { size: "sm", numeric: true, className: "shrink-0" }).children(
								line.cents === null ? "Not itemized" : dollars(line.cents, spend.currency),
							),
						),
				),
			),
			spend.partial &&
				h.p
					.class("pt-1 text-2xs text-muted-foreground")
					.children(
						"Some items are on pricing we can't itemize; your invoice has the exact amount.",
					),
		],
	)

export type CyclePanelInputs = Readonly<{
	spend: SpendModel
	trial: TrialStatus
	isLegacy: boolean
	maximumInvoiceCents: number | null
	uncappedCount: number
	/** Storage past its allowance bills with no cap, so no ceiling exists even with every cap set. */
	billsStorage: boolean
	timeZone: string
}>

const maximumNote = (
	h: H,
	ctx: BillingCtx,
	inputs: CyclePanelInputs,
): ReadonlyArray<View.Content<Msg> | string> =>
	inputs.maximumInvoiceCents !== null
		? [`${baseLabel(inputs.spend)} plus every overage cap`]
		: inputs.uncappedCount === 0
			? [
					inputs.billsStorage
						? "Storage past what is included has no cap"
						: "Some items can't be priced",
				]
			: [
					HStack(h, { align: "center", wrap: true, as: "span", className: "gap-x-1.5" }).children(
						inputs.uncappedCount === 1
							? "1 feature has no cap"
							: `${inputs.uncappedCount} features have no cap`,
						GatedControl(h, ctx.props, "billing:manage", (isLocked) => {
							const link = TextLinkButton(h, {
								isDisabled: isLocked || ctx.model.isSavingCap,
							}).children("Set caps")
							return isLocked ? link : link.on("click", Msg.ClickedSetCaps())
						}),
					),
				]

/** This cycle in one panel: plan and period, the three figures, the chart and the breakdown. */
export const CyclePanel = (h: H, ctx: BillingCtx, inputs: CyclePanelInputs) => {
	const { spend, trial, timeZone } = inputs
	const isTrialing = trial.isTrialing && trial.daysRemaining !== null
	const maximum = inputs.maximumInvoiceCents
	return Panel(h, { className: "overflow-hidden" }).children(
		HStack(h, {
			gap: "3",
			align: "center",
			justify: "between",
			wrap: true,
			className: stripClass("header"),
		}).children(
			HStack(h, { gap: "2" }).children(
				Typography(h, { size: "sm", weight: "medium" }).children(
					spend.planName === null ? "No plan" : sentenceCasePlanName(spend.planName),
				),
				spend.endsAtMs !== null &&
					Badge(h, { size: "sm", variant: "warn" }).children(
						`Ends ${formatDateInTimezone(
							DateTime.toDateUtc(DateTime.makeUnsafe(spend.endsAtMs)),
							{
								timeZone,
								withYear: false,
							},
						)}`,
					),
				spend.endsAtMs === null &&
					trial.planStatus !== null &&
					Badge(h, { size: "sm", variant: isTrialing ? "warn" : "ok" }).children(
						isTrialing ? `Trial, ${trial.daysRemaining}d left` : "Active",
					),
				inputs.isLegacy && Badge(h, { size: "sm", variant: "warn" }).children("Legacy"),
			),
			HStack(h, { gap: "2", align: "center", className: "text-xs tabular-nums" }).children(
				h.span.children(
					Timestamp(h, {
						value: spend.cycle.startMs,
						timeZone,
						label: formatDateInTimezone(
							DateTime.toDateUtc(DateTime.makeUnsafe(spend.cycle.startMs)),
							{
								timeZone,
								withYear: false,
							},
						),
					}),
					" – ",
					Timestamp(h, {
						value: spend.cycle.endMs,
						timeZone,
						label: formatDateInTimezone(
							DateTime.toDateUtc(DateTime.makeUnsafe(spend.cycle.endMs)),
							{ timeZone },
						),
					}),
				),
				Typography(h, { tone: "muted" }).children("·"),
				Typography(h, { tone: "muted" }).children(
					"Day ",
					String(spend.dayOfCycle),
					" of ",
					String(spend.cycleDays),
				),
			),
		),
		h.div.class("grid grid-cols-1 divide-y border-b sm:grid-cols-3 sm:divide-x sm:divide-y-0").children(
			Figure(h, {
				label: "Spent so far",
				value: dollars(spend.spendCents, spend.currency),
				note: [spend.partial ? "At least; some items aren't itemized" : "Excludes taxes and credits"],
			}),
			Figure(h, {
				label: "Projected",
				value: dollars(spend.projectedCents, spend.currency),
				// Neutral unless the cycle is heading past the plan's fixed fees or the overage caps.
				valueClassName:
					(spend.baseCents > 0 && spend.projectedCents > spend.baseCents) ||
					(maximum !== null && spend.projectedCents > maximum)
						? TONE_TEXT.warn
						: undefined,
				note: ["At this cycle's daily rate"],
			}),
			Figure(h, {
				label: "Maximum invoice",
				value: maximum === null ? "Uncapped" : dollars(maximum, spend.currency),
				note: maximumNote(h, ctx, inputs),
			}),
		),
		h.div.class("border-b").children(ChartSlot(h, ctx, spend)),
		CostBreakdown(h, ctx, spend),
		isTrialing &&
			trial.trialEndsAt !== null &&
			h.p.class("border-t px-4 py-2.5 text-2xs text-muted-foreground").children(
				trial.planId === TRIAL_PLAN_ID
					? "Your free trial ends on "
					: "Your card is charged when the trial ends on ",
				Timestamp(h, {
					value: trial.trialEndsAt,
					timeZone,
					label: formatDateInTimezone(trial.trialEndsAt, { timeZone, withYear: false }),
				}),
				trial.planId === TRIAL_PLAN_ID
					? ". Add a card to keep ingesting after it."
					: ". Cancel before then to avoid charges.",
			),
	)
}
