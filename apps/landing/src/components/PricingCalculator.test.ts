// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Component } from "@effect/ui"
import { Story } from "@effect/ui/testing"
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

	it("is claimed by the renderer, unlike other components", async () => {
		expect(await renderer.check(PricingComparisonCalculator)).toBe(true)
		expect(await renderer.check(() => null)).toBe(false)
	})

	it.each(VENDORS)(
		"every %s slider starts on a value it can hold, so the browser does not snap it",
		(vendor) => {
			vendorConfigs[vendor].sliders.forEach((slider) => {
				expect((slider.default - slider.min) % slider.step, slider.key).toBe(0)
			})
		},
	)

	it("rejects props that name no vendor", async () => {
		await expect(
			renderer.renderToStaticMarkup(PricingCalculator, { competitor: "acme" }),
		).rejects.toMatchObject({
			_tag: "SchemaError",
		})
	})

	it("reports a slider once it settles, not on every tick", () =>
		story(
			Effect.gen(function* () {
				const s = yield* Story.make(Calculator, DATADOG)
				// Each tick replaces the running settle timer, so only the last value is ever reported.
				s.send(CalculatorMessage.ChangedSlider({ key: "hosts", value: 40 })).expectExact(
					WaitForSliderSettle,
				)
				s.send(CalculatorMessage.ChangedSlider({ key: "hosts", value: 45 })).expectExact(
					WaitForSliderSettle,
				)
				assert.strictEqual(s.model.values["hosts"], 45)
				assert.deepStrictEqual(s.pending.length, 1)
				assert.deepStrictEqual(s.pending[0]?.command.args, {
					competitor: "datadog",
					key: "hosts",
					value: 45,
				})
				s.resolve(
					WaitForSliderSettle,
					CalculatorMessage.CompletedWaitForSliderSettle({
						competitor: "datadog",
						key: "hosts",
						value: 45,
					}),
				).expectExact(ReportCalculatorChange)
				s.resolve(ReportCalculatorChange, Component.noop)
			}),
		))

	it("re-seeds the sliders with the new vendor's defaults on a switch", () =>
		story(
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
			}),
		))
})
