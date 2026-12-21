// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Component } from "effect/ui"
import { Story } from "effect/ui/testing"
import { Effect, type Scope } from "effect"
import { assert, describe, expect, it } from "vitest"
import renderer from "../effect-island/server"
import {
	defaultValues,
	estimateMaple,
	estimateVendor,
	formatCurrency,
	vendorConfigs,
	VENDORS,
} from "../lib/vendor-pricing"
import {
	Calculator,
	CalculatorMessage,
	type CalculatorProps,
	FocusCompetitorTab,
	PricingCalculator,
	ReportCalculatorChange,
	WaitForSliderSettle,
} from "./PricingCalculator"
import { PricingComparisonCalculator } from "./PricingComparisonCalculator"

const story = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

const DATADOG: CalculatorProps = { initialCompetitor: "datadog", isCompact: false, hasSwitcher: true }

describe("pricing calculator island", () => {
	it("server-renders the totals for the vendor's reference workload", async () => {
		const values = defaultValues("grafana")
		const { html } = await renderer.renderToStaticMarkup(PricingCalculator, {
			competitor: "grafana",
			compact: true,
		})
		expect(html).toContain(formatCurrency(estimateMaple("grafana", values).total))
		expect(html).toContain(formatCurrency(estimateVendor("grafana", values).total))
		expect(html).not.toContain("Adjust your usage")
	})

	it("every slider starts on a value it can hold, so the browser does not snap it", () => {
		for (const vendor of VENDORS) {
			vendorConfigs[vendor].sliders.forEach((slider) => {
				expect((slider.default - slider.min) % slider.step, slider.key).toBe(0)
			})
		}
	})

	it("rejects props that name no vendor and re-seeds the sliders with the new vendor's defaults on a switch", async () => {
		await expect(
			renderer.renderToStaticMarkup(PricingCalculator, { competitor: "acme" }),
		).rejects.toMatchObject({
			_tag: "SchemaError",
		})

		await story(
			Effect.gen(function* () {
				const s = yield* Story.make(Calculator, DATADOG)
				s.send(CalculatorMessage.ChangedSlider({ key: "hosts", value: 40 })).expectExact(
					WaitForSliderSettle,
				)
				s.send(CalculatorMessage.ClickedCompetitorTab({ competitor: "dash0" }))
				assert.strictEqual(s.model.competitor, "dash0")
				assert.deepStrictEqual(s.model.values, defaultValues("dash0"))
				// The pending report still goes out, for the vendor it was made against.
				s.resolve(
					WaitForSliderSettle,
					CalculatorMessage.CompletedWaitForSliderSettle({
						competitor: "datadog",
						key: "hosts",
						value: 40,
					}),
				).expectExact(ReportCalculatorChange)
				s.resolve(ReportCalculatorChange, Component.noop)
				s.send(CalculatorMessage.PressedCompetitorTabKey({ competitor: "grafana" })).expectExact(
					FocusCompetitorTab,
				)
				assert.strictEqual(s.model.competitor, "grafana")
				s.resolve(FocusCompetitorTab, Component.noop)
				// Navigating to the already-selected tab (e.g. Home/End on first/last) keeps slider edits intact.
				s.send(CalculatorMessage.ChangedSlider({ key: "logsGb", value: 250 })).expectExact(
					WaitForSliderSettle,
				)
				s.resolve(
					WaitForSliderSettle,
					CalculatorMessage.CompletedWaitForSliderSettle({
						competitor: "grafana",
						key: "logsGb",
						value: 250,
					}),
				).expectExact(ReportCalculatorChange)
				s.resolve(ReportCalculatorChange, Component.noop)
				s.send(CalculatorMessage.PressedCompetitorTabKey({ competitor: "grafana" })).expectNone()
				assert.strictEqual(s.model.competitor, "grafana")
				assert.strictEqual(s.model.values["logsGb"], 250)
			}),
		)
	})

	it("renders linked tablist/tabpanel ARIA attributes and roving tabindex on the switcher", async () => {
		const { html } = await renderer.renderToStaticMarkup(PricingComparisonCalculator, {
			competitor: "datadog",
		})
		expect(html).toContain('role="tablist"')
		expect(html).toContain('id="pricing-tab-datadog"')
		expect(html).toContain('aria-controls="pricing-panel"')
		expect(html).toContain('tabindex="0"')
		expect(html).toContain('tabindex="-1"')
		expect(html).toContain('role="tabpanel"')
		expect(html).toContain('aria-labelledby="pricing-tab-datadog"')
	})
})
