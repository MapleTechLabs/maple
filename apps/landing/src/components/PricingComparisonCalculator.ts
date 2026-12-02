// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Html } from "@effect/ui/html"
import { Schema } from "effect"
import { makeIsland } from "../effect-island/island"
import { Calculator } from "./PricingCalculator"

const PricingComparisonCalculatorProps = Schema.Struct({})

/** The calculator under a competitor switcher, so /pricing compares Maple against any vendor. */
const PricingComparisonCalculatorRoot = Html.component({
	name: "PricingComparisonCalculator",
	props: PricingComparisonCalculatorProps,
	model: Schema.Struct({}),
	message: Schema.Never,
}).make({
	init: () => ({}),
	update: ($) => $.model,
	view: (h) =>
		Calculator(h, { props: { initialCompetitor: "datadog", isCompact: false, hasSwitcher: true } }),
})

export const PricingComparisonCalculator = makeIsland({
	component: PricingComparisonCalculatorRoot,
	Props: PricingComparisonCalculatorProps,
})
