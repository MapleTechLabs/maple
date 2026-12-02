import { TRIAL_PLAN_ID } from "@maple/domain/billing"
import { formatCurrency } from "@maple/domain/format"
import type { DailySpendResponse } from "@maple/domain/http"
import { TONE_TEXT } from "@maple/ui/lib/tone"
import type { TrialStatus } from "../../kit/billing/plan-gating"
import { sentenceCasePlanName } from "../../kit/billing/plans"
import {
	buildCumulativeSeries,
	costBreakdown,
	FEATURE_COLORS,
	FEATURE_LABELS,
	SPEND_FEATURES,
	type SpendModel,
} from "../../../native/pages/settings/billing/spend"
import { formatDateInTimezone } from "@maple/ui/lib/timezone-format"
import { Option, Array as Arr, Record as Rec } from "effect"
import { AsyncData, Submodel } from "foldkit"
import type { Html, HtmlBuilder } from "foldkit/html"
import * as Chart from "@maple/views/charts/chart"
import type { ChartSpec } from "@maple/views/charts/chart-spec"
import { bucketTooltipBody } from "@maple/views/charts/bucket-tooltip"
import { plotFrame } from "@maple/views/charts/plot-frame"
import { resolveColor, ResolveThemeColors, type ThemeColors } from "@maple/views/charts/theme-colors"
import { chartEmpty, chartLoading } from "@maple/views/ui/chart-state"
import { collapsible } from "@maple/views/ui/collapsible"
import { textLink } from "@maple/views/ui/text-link"
import { badge } from "@maple/views/ui/display"
import { timestamp } from "@maple/views/ui/timestamp"
import { errorState } from "@maple/views/ui/error-state"
import { eyebrow } from "@maple/views/ui/eyebrow"
import { icon } from "@maple/views/ui/icon"
import { panel } from "@maple/views/ui/panel"
import { skeleton } from "@maple/views/ui/skeleton"
import { statFigure } from "@maple/views/ui/stat-figure"
import { seriesLegend } from "../../kit/series-legend"
import { Message, type Model } from "./model"
import { gatedControl } from "../../kit/session-grants"
import { typography } from "@maple/views/ui/typography"
import { hstack, vstack } from "@maple/views/ui/stack"
import { stripClass } from "@maple/views/ui/rule"

type H = HtmlBuilder<Message>

const dollars = (cents: number, currency: string) => formatCurrency(cents / 100, currency)

/** The plot itself; the states around it reserve the legend strip too. */
const CHART_HEIGHT = 150
const SPEND_CHART_HEIGHT = 190

const BASE_COLOR = "#57534a"
const BANDS = ["base", ...SPEND_FEATURES] as const
/** The base band carries every fixed fee, so it names the add-ons when there are any. */
const bandLabel = (band: (typeof BANDS)[number], spend: SpendModel) =>
	band === "base" ? (spend.addOns.length > 0 ? "Plan + add-ons" : "Base plan") : FEATURE_LABELS[band]
const bandColor = (band: (typeof BANDS)[number]) => (band === "base" ? BASE_COLOR : FEATURE_COLORS[band])

/** The custom properties the plot reads: the projection's primary and the chrome. */
export const SPEND_THEME_TOKENS = ["--primary", "--border", "--background"]

const figure = (
	h: H,
	options: Readonly<{
		label: string
		value: string
		note: ReadonlyArray<Html | string>
		valueClassName?: string | undefined
	}>,
): Html =>
	vstack(h, { gap: "2", shrink: true, className: "p-4" }, [
		// The label every KPI tile uses (Overview's usage cards, the Stat widget).
		eyebrow(h, {}, [options.label]),
		statFigure(h, { size: "lg", value: options.value, valueClassName: options.valueClassName }),
		h.span([h.Class("font-prose text-2xs text-muted-foreground")], options.note),
	])

export const cyclePanelSkeleton = (h: H): Html =>
	panel(h, {}, [
		hstack(h, { align: "center", justify: "between", className: stripClass("header") }, [
			skeleton(h, "h-4 w-28"),
			skeleton(h, "h-3.5 w-44"),
		]),
		h.div(
			[h.Class("grid grid-cols-1 border-b sm:grid-cols-3")],
			Arr.map([0, 1, 2], (index) =>
				vstack(h, { gap: "2", className: "p-4", attributes: [h.Key(String(index))] }, [
					skeleton(h, "h-2.5 w-16"),
					skeleton(h, "h-6 w-24"),
					skeleton(h, "h-2.5 w-28"),
				]),
			),
		),
		skeleton(h, "m-4 h-40"),
	])

type PlotInputs = Readonly<{ spec: ChartSpec }>

const spendPlot = Submodel.defineView<Chart.Model, Chart.Message, PlotInputs>((model, inputs, h) =>
	plotFrame(h, {
		chartId: "billing-spend",
		spec: inputs.spec,
		ariaLabel: "Cumulative spend this cycle",
		className: "h-full w-full",
		tooltipBody: (portal) =>
			Option.flatMap(model.tooltip, (tooltip) =>
				tooltip._tag === "Bucket"
					? Option.some(bucketTooltipBody(h, tooltip, portal))
					: Option.none(),
			),
	}),
)

const spendChart = (h: H, model: Model, spend: SpendModel, daily: DailySpendResponse): Html => {
	const data = buildCumulativeSeries({
		daily,
		aiDaily: AsyncData.getOrElse(model.aiUsage, () => undefined),
		model: spend,
	})
	if (data.length === 0)
		return chartEmpty(h, { height: SPEND_CHART_HEIGHT }, ["No ingest recorded this cycle yet"])
	const colors: ThemeColors = model.themeColors ?? {}
	const primary = resolveColor(colors, "--primary")
	const projected = spend.projectedCents / 100
	const peak = Math.max(projected, ...Arr.map(data, (point) => point.total ?? 0), 1)
	const yMax = Math.ceil((peak * 1.1) / 10) * 10
	const latest = Option.getOrUndefined(Arr.findLast(data, (point) => !point.future))
	const lastPoint = data[data.length - 1]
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
	return vstack(h, {}, [
		hstack(
			h,
			{ align: "center", justify: "between", wrap: true, className: "gap-x-4 gap-y-1 px-4 pt-3" },
			[
				typography(h, { size: "2xs", tone: "muted", weight: "medium" }, [
					"Cumulative spend by feature",
				]),
				// Colors only: the amounts live in the figures and the cost breakdown.
				seriesLegend(h, {
					className: "gap-x-4",
					items: [
						...Arr.map(
							Arr.filter(BANDS, (band) => (latest?.[band] ?? 0) > 0),
							(band) => ({
								key: band,
								label: bandLabel(band, spend),
								color: bandColor(band),
							}),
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
			],
		),
		h.div(
			[h.Class("px-2 pt-3 pb-2"), h.OnMount(ResolveThemeColors({ tokens: SPEND_THEME_TOKENS }))],
			[
				h.div(
					[h.Class("w-full"), h.Style({ height: `${CHART_HEIGHT}px` })],
					[
						h.submodel({
							slotId: "billing-spend-plot",
							model: model.chart,
							view: spendPlot,
							toParentMessage: (message) => Message.GotChartMessage({ message }),
							viewInputs: { spec },
						}),
					],
				),
			],
		),
	])
}

const chartSlot = (h: H, model: Model, spend: SpendModel): Html => {
	const daily = model.daily
	switch (daily._tag) {
		case "Idle":
		case "Loading":
			return chartLoading(h, { variant: "area", height: SPEND_CHART_HEIGHT })
		case "Failure":
			// A section of the cycle panel: the compact row, so the breakdown stays above the fold.
			return errorState(h, {
				failure: daily.error,
				title: "Couldn't load daily spend",
				variant: "row",
				onRetry: Message.ClickedRetryDaily(),
				className: "rounded-none border-0 px-4 py-3",
			})
		case "Success":
		case "Refreshing":
		case "Stale":
			return spendChart(h, model, spend, daily.data)
	}
}

/** What makes up "Spent so far": the plan, each add-on and one usage overage line. */
const costBreakdownView = (h: H, model: Model, spend: SpendModel): Html =>
	collapsible(
		h,
		{
			isOpen: model.isBreakdownOpen,
			onToggle: Message.ToggledBreakdown(),
			panelId: "billing-cost-breakdown",
			panelClassName: "px-4 pb-2",
			triggerClassName:
				"group flex w-full items-center gap-2 px-4 py-2.5 text-left outline-none focus-visible:bg-surface-sunken",
			trigger: [
				icon(h, "ChevronRightIcon", {
					className:
						"size-3.5 shrink-0 text-muted-foreground transition-transform group-data-panel-open:rotate-90 motion-reduce:transition-none",
					attributes: [h.AriaHidden(true)],
				}),
				typography(h, { size: "xs", weight: "medium" }, ["Cost breakdown"]),
				h.span(
					[h.Class("truncate font-prose text-2xs text-muted-foreground")],
					["What makes up the amount spent so far"],
				),
			],
		},
		[
			h.div(
				[h.Class("divide-y divide-border-subtle")],
				Arr.map(costBreakdown(spend), (line) =>
					hstack(
						h,
						{
							gap: "4",
							align: "baseline",
							justify: "between",
							className: "py-2",
							attributes: [h.Key(line.key)],
						},
						[
							h.div(
								[h.Class("min-w-0")],
								[
									typography(h, { size: "sm", as: "p" }, [line.label]),
									h.p(
										[h.Class("font-prose text-2xs text-muted-foreground")],
										[line.detail],
									),
								],
							),
							typography(h, { size: "sm", numeric: true, className: "shrink-0" }, [
								line.cents === null ? "Not itemized" : dollars(line.cents, spend.currency),
							]),
						],
					),
				),
			),
			...(spend.partial
				? [
						h.p(
							[h.Class("pt-1 text-2xs text-muted-foreground")],
							[
								"Some items are on pricing we can't itemize; your invoice has the exact amount.",
							],
						),
					]
				: []),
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

/** This cycle in one panel: plan and period, the three figures, the chart and the breakdown. */
export const cyclePanel = (h: H, model: Model, inputs: CyclePanelInputs): Html => {
	const { spend, trial, timeZone } = inputs
	const period = [
		timestamp(h, {
			value: spend.cycle.startMs,
			timeZone,
			label: formatDateInTimezone(new Date(spend.cycle.startMs), { timeZone, withYear: false }),
		}),
		" – ",
		timestamp(h, {
			value: spend.cycle.endMs,
			timeZone,
			label: formatDateInTimezone(new Date(spend.cycle.endMs), { timeZone }),
		}),
	]
	const isTrialing = trial.isTrialing && trial.daysRemaining !== null
	const maximum = inputs.maximumInvoiceCents
	return panel(h, { className: "overflow-hidden" }, [
		hstack(
			h,
			{ gap: "3", align: "center", justify: "between", wrap: true, className: stripClass("header") },
			[
				hstack(h, { gap: "2" }, [
					typography(h, { size: "sm", weight: "medium" }, [
						spend.planName === null ? "No plan" : sentenceCasePlanName(spend.planName),
					]),
					...(trial.planStatus === null
						? []
						: [
								badge(h, { size: "sm", variant: isTrialing ? "warn" : "ok" }, [
									isTrialing ? `Trial, ${trial.daysRemaining}d left` : "Active",
								]),
							]),
					...(inputs.isLegacy ? [badge(h, { size: "sm", variant: "warn" }, ["Legacy"])] : []),
				]),
				hstack(h, { gap: "2", align: "center", className: "text-xs tabular-nums" }, [
					h.span([], period),
					typography(h, { tone: "muted" }, ["·"]),
					typography(h, { tone: "muted" }, [
						"Day ",
						String(spend.dayOfCycle),
						" of ",
						String(spend.cycleDays),
					]),
				]),
			],
		),
		h.div(
			[h.Class("grid grid-cols-1 divide-y border-b sm:grid-cols-3 sm:divide-x sm:divide-y-0")],
			[
				figure(h, {
					label: "Spent so far",
					value: dollars(spend.spendCents, spend.currency),
					note: [
						spend.partial ? "At least; some items aren't itemized" : "Excludes taxes and credits",
					],
				}),
				figure(h, {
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
				figure(h, {
					label: "Maximum invoice",
					value: maximum === null ? "Uncapped" : dollars(maximum, spend.currency),
					note:
						maximum !== null
							? ["Base plan plus every overage cap"]
							: inputs.uncappedCount === 0
								? [
										inputs.billsStorage
											? "Storage past what is included has no cap"
											: "Some items can't be priced",
									]
								: [
										hstack(
											h,
											{
												align: "center",
												wrap: true,
												as: "span",
												className: "gap-x-1.5",
											},
											[
												inputs.uncappedCount === 1
													? "1 feature has no cap"
													: `${inputs.uncappedCount} features have no cap`,
												gatedControl(h, model, "billing:manage", (isLocked) =>
													textLink(
														h,
														{
															onClick: Message.ClickedSetCaps(),
															isDisabled: isLocked || model.isSavingCap,
														},
														["Set caps"],
													),
												),
											],
										),
									],
				}),
			],
		),
		h.div([h.Class("border-b")], [chartSlot(h, model, spend)]),
		costBreakdownView(h, model, spend),
		...(isTrialing && trial.trialEndsAt !== null
			? [
					h.p(
						[h.Class("border-t px-4 py-2.5 text-2xs text-muted-foreground")],
						[
							trial.planId === TRIAL_PLAN_ID
								? "Your free trial ends on "
								: "Your card is charged when the trial ends on ",
							timestamp(h, {
								value: trial.trialEndsAt,
								timeZone,
								label: formatDateInTimezone(trial.trialEndsAt, { timeZone, withYear: false }),
							}),
							trial.planId === TRIAL_PLAN_ID
								? ". Add a card to keep ingesting after it."
								: ". Cancel before then to avoid charges.",
						],
					),
				]
			: []),
	])
}
