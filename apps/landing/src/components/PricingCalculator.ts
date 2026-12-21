// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Command, Component, UiSchema, type View } from "effect/ui"
import { Html } from "effect/ui/html"
import { DateTime, Number as Num, Array as Arr, Effect, Schema } from "effect"
import { styleText } from "@maple/views/kit/style-text"
import { makeIsland } from "../effect-island/island"
import { APP_SIGN_UP_URL } from "../lib/app-urls"
import { brandMark, markColor, type BrandMarkId } from "../lib/brand-marks"
import { trackLanding } from "../lib/telemetry"
import {
	estimateMaple,
	estimateVendor,
	formatCurrency,
	formatLineAmount,
	formatSliderValue,
	MAPLE_PRICING_NOTE,
	PRICES_VERIFIED,
	vendorCaveat,
	vendorConfigs,
	VENDORS,
	defaultValues,
	type Estimate,
	type SliderConfig,
} from "../lib/vendor-pricing"

/**
 * The interactive half of the price comparison. All arithmetic lives in `lib/vendor-pricing.ts`
 * so the server-rendered receipts on `/compare/*` price the reference workload with the same
 * functions this island prices the visitor's sliders with.
 */

// MODEL

export const Competitor = Schema.Literals(VENDORS)
export type Competitor = typeof Competitor.Type

export const CalculatorProps = Schema.Struct({
	/** The vendor the sliders start from; a switcher (`hasSwitcher`) changes it afterwards. */
	initialCompetitor: Competitor,
	/** The /compare/* shape: one row of totals under the sliders instead of two cards. */
	isCompact: Schema.Boolean,
	/** The /pricing shape: a competitor switcher above the calculator. */
	hasSwitcher: Schema.Boolean,
})
export type CalculatorProps = typeof CalculatorProps.Type

export const CalculatorModel = Schema.Struct({
	competitor: Competitor,
	values: Schema.Record(Schema.String, Schema.Finite),
})
export type CalculatorModel = typeof CalculatorModel.Type

// MESSAGE

export const CalculatorMessage = UiSchema.TaggedEnum({
	ChangedSlider: { key: Schema.String, value: Schema.Finite },
	CompletedWaitForSliderSettle: {
		competitor: Competitor,
		key: Schema.String,
		value: Schema.Finite,
	},
	ClickedCompetitorTab: { competitor: Competitor },
	PressedCompetitorTabKey: { competitor: Competitor },
})
export type CalculatorMessage = typeof CalculatorMessage.Type

// COMMAND

/**
 * A range input fires per tick of the drag, so the event waits for the slider to settle: each tick
 * replaces the running timer (`switch`), and only the last one reports.
 */
export const WaitForSliderSettle = Command.make(
	"WaitForSliderSettle",
	{ args: { competitor: Competitor, key: Schema.String, value: Schema.Finite }, mode: "switch" },
	(args) =>
		Effect.sleep("800 millis").pipe(Effect.as(CalculatorMessage.CompletedWaitForSliderSettle(args))),
)

export const ReportCalculatorChange = Command.make(
	"ReportCalculatorChange",
	{ args: { competitor: Competitor, key: Schema.String, value: Schema.Finite } },
	({ competitor, key, value }) =>
		Effect.sync(() =>
			trackLanding("pricing_calculator_changed", { competitor, slider: key, value }),
		).pipe(Effect.as(Component.noop)),
)

export const FocusCompetitorTab = Command.make(
	"FocusCompetitorTab",
	{ args: { competitor: Competitor } },
	({ competitor }) =>
		Effect.sync(() => {
			document.getElementById(`pricing-tab-${competitor}`)?.focus()
			return Component.noop
		}),
)

// VIEW

type H = Html.H<CalculatorMessage>

/** "August 2026" from the `YYYY-MM` the price sheet carries. */
const PRICES_VERIFIED_LABEL = DateTime.toDateUtc(
	DateTime.makeUnsafe(`${PRICES_VERIFIED}-15T00:00:00Z`),
).toLocaleDateString("en-US", {
	month: "long",
	year: "numeric",
	timeZone: "UTC",
})

const slider = (h: H, competitor: Competitor, config: SliderConfig, value: number) => {
	const pct = Num.multiply(
		Num.divideUnsafe(Num.subtract(value, config.min), Num.subtract(config.max, config.min)),
		100,
	)
	const inputId = `pricing-${competitor}-${config.key}`
	const readout = formatSliderValue(config, value)
	return h.div
		.class("space-y-2")
		.key(config.key)
		.children(
			h.div
				.class("flex items-center justify-between")
				.children(
					h.label.class("text-xs text-fg-muted").attr("for", inputId).children(config.label),
					h.span.class("text-xs font-mono text-fg").children(readout),
				),
			h.div.class("relative h-8 flex items-center").children(
				h.div.class("absolute inset-x-0 h-[2px] bg-border rounded-full"),
				h.div
					.class("absolute h-[2px] bg-primary rounded-full")
					.attr("style", styleText({ width: `${pct}%` })),
				h.input
					.class(
						"slider-input absolute inset-x-0 w-full h-8 appearance-none bg-transparent cursor-pointer",
					)
					.id(inputId)
					.attrs({
						type: "range",
						min: String(config.min),
						max: String(config.max),
						step: String(config.step),
						"aria-valuetext": readout,
					})
					.value(String(value))
					.on("input", ({ value: raw }) =>
						CalculatorMessage.ChangedSlider({ key: config.key, value: Number(raw) }),
					),
			),
		)
}

const perMonth = (h: H, className: string) => h.span.class(className).children("/mo")

const breakdownCard = (
	h: H,
	card: Readonly<{ name: string; nameClass: string; totalClass: string; estimate: Estimate }>,
) =>
	h.div.class("bg-bg-elevated p-6 md:p-8").children(
		h.div
			.class("mb-4")
			.children(
				h.span.class(`text-[10px] uppercase tracking-caption ${card.nameClass}`).children(card.name),
			),
		h.div
			.class(
				`mb-4 font-mono text-3xl font-medium tabular-nums tracking-tight ${card.totalClass} md:text-4xl`,
			)
			.children(formatCurrency(card.estimate.total), perMonth(h, "text-sm font-normal text-fg-muted")),
		h.div.class("space-y-2").children(
			Arr.map(card.estimate.breakdown, (item) =>
				h.div
					.class("flex items-center justify-between text-xs")
					.key(item.label)
					.children(
						h.span.class("text-fg-muted").children(item.label),
						h.span
							.class("font-mono text-fg")
							.children(item.value === 0 ? "Free" : formatLineAmount(item.value)),
					),
			),
		),
		h.div
			.class("mt-3 space-y-1")
			.children(
				Arr.map(card.estimate.breakdown, (item) =>
					h.div.class("text-[10px] text-fg-muted/80").key(`${item.label}-d`).children(item.detail),
				),
			),
	)

const compactTotal = (h: H, label: string, labelClass: string, totalClass: string, total: number) =>
	h.div
		.class("bg-bg-elevated px-6 py-5 md:px-8")
		.children(
			h.dt
				.class(`font-mono text-[10px] font-medium uppercase tracking-overline ${labelClass}`)
				.children(label),
			h.dd
				.class(
					`mt-2 font-mono text-2xl font-medium tabular-nums tracking-tight ${totalClass} md:text-3xl`,
				)
				.children(formatCurrency(total), perMonth(h, "ml-1 text-xs font-normal text-fg-muted")),
		)

const compactView = (
	h: H,
	model: CalculatorModel,
	sliders: ReadonlyArray<View.Content<CalculatorMessage>>,
	maple: Estimate,
	vendor: Estimate,
) => {
	const savings = Num.subtract(vendor.total, maple.total)
	const savingsPct =
		vendor.total > 0 ? Num.round(Num.multiply(Num.divideUnsafe(savings, vendor.total), 100), 0) : 0
	return h.div
		.class("overflow-hidden rounded-xl border border-border bg-bg-elevated")
		.children(
			h.div.class("space-y-5 p-6 md:p-8").children(sliders),
			h.dl
				.class("grid grid-cols-2 gap-px border-t border-border bg-border sm:grid-cols-3")
				.children(
					compactTotal(h, "Maple", "text-primary", "text-primary", maple.total),
					compactTotal(
						h,
						vendorConfigs[model.competitor].name,
						"text-fg-muted",
						"text-fg",
						vendor.total,
					),
					h.div
						.class("col-span-2 bg-bg-elevated px-6 py-5 sm:col-span-1 md:px-8")
						.children(
							h.dt
								.class(
									"font-mono text-[10px] font-medium uppercase tracking-overline text-fg-muted",
								)
								.children("Difference"),
							h.dd
								.class("mt-2 text-[13px] leading-relaxed text-fg")
								.children(
									savings >= 0
										? `${formatCurrency(savings)} less per month on Maple`
										: `${formatCurrency(-savings)} more per month on Maple`,
									h.span
										.class("block text-fg-muted")
										.children(
											`${formatCurrency(Num.multiply(Math.abs(savings), 12))} a year${savings > 0 ? ` · ${savingsPct}% less` : ""}`,
										),
								),
						),
				),
		)
}

const savingsCallout = (h: H, name: string, savings: number, savingsPct: number) =>
	h.div
		.class("border-t border-border bg-primary/[0.06] p-6 md:p-8")
		.children(
			h.div
				.class("flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4")
				.children(
					h.div(
						h.div
							.class(
								"font-mono text-2xl font-medium tabular-nums tracking-tight text-primary md:text-3xl",
							)
							.children(`Save ${formatCurrency(savings)}/month`),
						h.p
							.class("text-sm text-fg-muted mt-1")
							.children(
								h.span.class("font-semibold text-primary").children(`${savingsPct}% less`),
								` than ${name}, or `,
								h.span
									.class("font-semibold text-primary")
									.children(`${formatCurrency(Num.multiply(savings, 12))}/year`),
								" over twelve months.",
							),
					),
					h.a
						.class(
							"inline-flex h-10 shrink-0 items-center justify-center rounded-lg bg-primary px-4 text-[13px] font-medium text-primary-foreground hover:bg-primary/90",
						)
						.attr("href", APP_SIGN_UP_URL)
						.children("Start free trial"),
				),
		)

const COMPETITORS: ReadonlyArray<Competitor> = [
	"datadog",
	"grafana",
	"new-relic",
	"dash0",
	"openobserve",
	"signoz",
]

const MARKS = {
	datadog: "datadog",
	grafana: "grafana",
	"new-relic": "newrelic",
	dash0: "dash0",
	openobserve: "openobserve",
	signoz: "signoz",
	axiom: "axiom",
	"better-stack": "betterstack",
	honeycomb: "honeycomb",
} satisfies Record<Competitor, BrandMarkId>

/** The vendor's mark in its brand colour; on the active (amber) tab it takes the tab's foreground instead. */
const vendorMark = (h: H, id: BrandMarkId, isActive: boolean) => {
	const mark = brandMark(id)
	const { layers, overlay } = mark
	return h.svg
		.class("h-3.5 w-3.5 shrink-0")
		.attrs({ viewBox: mark.viewBox ?? "0 0 24 24", fill: "currentColor", "aria-hidden": "true" })
		.attr("style", isActive ? undefined : styleText({ color: markColor(mark) }))
		.children(
			layers !== undefined && !isActive
				? Arr.map(layers, (layer) => h.path.attrs({ d: layer.path, fill: layer.fill }))
				: [h.path.attr("d", mark.path)],
			overlay === undefined
				? []
				: [
						h.path.attrs({
							d: overlay.path,
							fill: overlay.fill,
							"fill-rule": !(overlay.fillRule === undefined) ? overlay.fillRule : undefined,
						}),
					],
		)
}

const PRICING_PANEL_ID = "pricing-panel"
const competitorTabId = (competitor: Competitor) => `pricing-tab-${competitor}`

const nextCompetitorTab = (current: Competitor, key: string): Competitor | undefined => {
	const index = COMPETITORS.indexOf(current)
	if (index < 0) return undefined
	const last = Num.decrement(COMPETITORS.length)
	switch (key) {
		case "ArrowRight":
			return COMPETITORS[index === last ? 0 : Num.increment(index)]
		case "ArrowLeft":
			return COMPETITORS[index === 0 ? last : Num.decrement(index)]
		case "Home":
			return COMPETITORS[0]
		case "End":
			return COMPETITORS[last]
		default:
			return undefined
	}
}

const competitorTab = (h: H, competitor: Competitor, isActive: boolean) =>
	h.button
		.class(
			`inline-flex h-8 items-center gap-2 rounded-lg pl-2.5 pr-3 text-xs font-medium ${
				isActive
					? "bg-primary text-primary-foreground"
					: "border border-border bg-bg text-fg-muted hover:bg-bg-elevated hover:text-fg"
			}`,
		)
		.attrs({
			id: competitorTabId(competitor),
			type: "button",
			role: "tab",
			"aria-selected": isActive ? "true" : "false",
			"aria-controls": PRICING_PANEL_ID,
			tabindex: isActive ? "0" : "-1",
		})
		.key(competitor)
		.on("click", CalculatorMessage.ClickedCompetitorTab({ competitor }))
		.on(
			"keydown",
			({ key }) => {
				const next = nextCompetitorTab(competitor, key)
				return next !== undefined
					? CalculatorMessage.PressedCompetitorTabKey({ competitor: next })
					: undefined
			},
			{ preventDefault: true },
		)
		.children(vendorMark(h, MARKS[competitor], isActive), vendorConfigs[competitor].name)

const CalculatorView = (h: H, model: CalculatorModel, isCompact: boolean) => {
	const { competitor } = model
	const config = vendorConfigs[competitor]
	const vendor = estimateVendor(competitor, model.values)
	const maple = estimateMaple(competitor, model.values)
	const sliders = Arr.map(config.sliders, (s) => slider(h, competitor, s, model.values[s.key] ?? s.default))
	if (isCompact) return compactView(h, model, sliders, maple, vendor)
	const savings = Num.subtract(vendor.total, maple.total)
	const savingsPct =
		vendor.total > 0 ? Num.round(Num.multiply(Num.divideUnsafe(savings, vendor.total), 100), 0) : 0
	return h.div.class("overflow-hidden rounded-xl border border-border bg-bg-elevated").children(
		h.div
			.class("space-y-5 p-6 md:p-8")
			.children(
				h.div
					.class("text-[10px] uppercase tracking-caption text-fg-muted")
					.children("Adjust your usage"),
				sliders,
			),
		h.div.class("grid grid-cols-1 gap-px border-t border-border bg-border md:grid-cols-2").children(
			breakdownCard(h, {
				name: "Maple",
				nameClass: "text-primary",
				totalClass: "text-primary",
				estimate: maple,
			}),
			breakdownCard(h, {
				name: config.name,
				nameClass: "text-fg-muted",
				totalClass: "text-fg",
				estimate: vendor,
			}),
		),
		savings > 0 ? [savingsCallout(h, config.name, savings, savingsPct)] : [],
		h.p
			.class("px-6 pb-6 pt-4 text-[10px] leading-relaxed text-fg-muted/80 md:px-8")
			.children(
				`Estimates based on published pricing as of ${PRICES_VERIFIED_LABEL}. Actual costs may vary based on contract terms, volume discounts, and additional features. ${MAPLE_PRICING_NOTE} ${vendorCaveat[competitor]}`,
			),
	)
}

/** The calculator under a competitor switcher, so /pricing compares Maple against any vendor. */
const SwitcherView = (h: H, model: CalculatorModel) =>
	h.div(
		h.div.class("mb-3 flex flex-wrap items-center gap-x-4 gap-y-2").children(
			h.span.class("text-[10px] uppercase tracking-caption text-fg-muted").children("Compare against"),
			h.div
				.class("inline-flex flex-wrap gap-1")
				.attrs({ role: "tablist", "aria-label": "Compare against" })
				.children(Arr.map(COMPETITORS, (c) => competitorTab(h, c, c === model.competitor))),
		),
		h.div
			.attrs({
				id: PRICING_PANEL_ID,
				role: "tabpanel",
				"aria-labelledby": competitorTabId(model.competitor),
			})
			.children(CalculatorView(h, model, false)),
	)

const seeded = (competitor: Competitor): CalculatorModel => ({
	competitor,
	values: defaultValues(competitor),
})

export const Calculator = Html.component({
	name: "Calculator",
	props: CalculatorProps,
	model: CalculatorModel,
	message: CalculatorMessage,
}).make({
	init: ({ props }) => seeded(props.initialCompetitor),
	update: {
		ChangedSlider: ($, { key, value }) =>
			$.evolve({ values: (values) => ({ ...values, [key]: value }) }).run(
				WaitForSliderSettle.make({ competitor: $.model.competitor, key, value }),
			),
		CompletedWaitForSliderSettle: ($, args) => $.run(ReportCalculatorChange.make(args)),
		// Re-seeds the sliders with the new vendor's defaults; a pending report still goes out.
		ClickedCompetitorTab: ($, { competitor }) => $.set(seeded(competitor)),
		PressedCompetitorTabKey: ($, { competitor }) =>
			competitor === $.model.competitor
				? $.model
				: $.set(seeded(competitor)).run(FocusCompetitorTab.make({ competitor })),
	},
	view: (h, model) =>
		h.props.hasSwitcher ? SwitcherView(h, model) : CalculatorView(h, model, h.props.isCompact),
})

const PricingCalculatorProps = Schema.Struct({
	competitor: Competitor,
	compact: Schema.optionalKey(Schema.Boolean),
})

const PricingCalculatorRoot = Html.component({
	name: "PricingCalculator",
	props: PricingCalculatorProps,
	model: Schema.Struct({}),
	message: Schema.Never,
}).make({
	init: () => ({}),
	update: ($) => $.model,
	view: (h) =>
		Calculator(h, {
			props: {
				initialCompetitor: h.props.competitor,
				isCompact: h.props.compact ?? false,
				hasSwitcher: false,
			},
		}),
})

export const PricingCalculator = makeIsland({
	component: PricingCalculatorRoot,
	Props: PricingCalculatorProps,
})
