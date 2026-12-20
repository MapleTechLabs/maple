import { Schema, Array as Arr } from "effect"
import { describe, expect, it } from "vitest"

import {
	BillingControls,
	BillingCustomer,
	BillingSpendLimit,
	UpdateBillingControlsRequest,
} from "@maple/domain/http"

import { maximumInvoiceCents, parseCapInput, uncappedFeatures, updateFeatureControls } from "./controls"
import type { SpendModel } from "./spend"

const customerWithLimits = (spendLimits: ReadonlyArray<BillingSpendLimit>) =>
	new BillingCustomer({
		id: "org_test",
		subscriptions: [],
		billingControls: new BillingControls({ spendLimits }),
	})

const customer = customerWithLimits([
	new BillingSpendLimit({
		featureId: "traces",
		enabled: true,
		limitType: "absolute",
		overageLimit: 75,
	}),
])

it("updateFeatureControls", () => {
	// The endpoint payload is a Schema.Class, so the HttpApi client encoder checks
	// class identity: a plain literal dies with "Expected UpdateBillingControlsRequest"
	// before any request goes out, and tsc can't see it.
	{
		// returns a payload the endpoint encoder accepts
		const next = updateFeatureControls({ featureId: "logs", overageLimit: 250 })

		expect(() => Schema.encodeUnknownSync(UpdateBillingControlsRequest)(next)).not.toThrow()
	}
	{
		// sends only the selected feature; the API merges it over the other caps
		const next = updateFeatureControls({ featureId: "logs", overageLimit: 250 })

		expect.soft(next.spendLimits).toEqual([
			{
				featureId: "logs",
				enabled: true,
				limitType: "absolute",
				overageLimit: 250,
			},
		])
		expect.soft(next.spendLimits[0]).not.toHaveProperty("skipOverageBilling")
		// Omitted, not empty: the provider replaces the list, so [] would wipe existing alerts.
		expect.soft(next).not.toHaveProperty("usageAlerts")
	}
	{
		// explicitly disables the cap when the field is cleared
		const next = updateFeatureControls({ featureId: "logs", overageLimit: null })

		expect.soft(next.spendLimits).toEqual([{ featureId: "logs", enabled: false }])
		expect.soft(next).not.toHaveProperty("usageAlerts")
	}
})

describe("maximumInvoiceCents", () => {
	// SAFETY: maximumInvoiceCents reads only the base and per-feature cap fields supplied by this focused fixture.
	const model = {
		baseCents: 3_900,
		partial: false,
		features: [
			{ featureId: "logs", ratePerUnit: 0.3, unlimited: false, overageAllowed: true },
			{ featureId: "traces", ratePerUnit: 0.3, unlimited: false, overageAllowed: true },
			{ featureId: "metrics", ratePerUnit: 0.3, unlimited: true, overageAllowed: true },
			{ featureId: "browser_sessions", ratePerUnit: 0.002, unlimited: false, overageAllowed: false },
		],
	} as unknown as SpendModel

	it("adds every billable feature cap to the base invoice", () => {
		expect
			.soft(
				maximumInvoiceCents(
					model,
					customerWithLimits([
						new BillingSpendLimit({
							featureId: "logs",
							enabled: true,
							limitType: "absolute",
							overageLimit: 100,
						}),
						new BillingSpendLimit({
							featureId: "traces",
							enabled: true,
							limitType: "absolute",
							overageLimit: 50,
						}),
					]),
				),
			)
			.toBe(8_400)

		// is unbounded when any billable feature is uncapped
		expect.soft(maximumInvoiceCents(model, customer)).toBeNull()

		// counts only billable features without a cap as uncapped
		// Metrics is unlimited and sessions are hard-capped: no cap can bound either.
		expect
			.soft(Arr.map(uncappedFeatures(model, customer), (feature) => feature.featureId))
			.toEqual(["logs"])
	})
})

it("parseCapInput", () => {
	// reads an empty field as removing the cap
	expect.soft(parseCapInput("  ")).toEqual({ valid: true, cap: null })

	// accepts zero and decimals
	expect.soft(parseCapInput("0")).toEqual({ valid: true, cap: 0 })
	expect.soft(parseCapInput("12.5")).toEqual({ valid: true, cap: 12.5 })

	// rejects negative and non-numeric input
	expect.soft(parseCapInput("-1")).toEqual({ valid: false })
	expect.soft(parseCapInput("abc")).toEqual({ valid: false })

	// rejects half-typed and non-decimal numbers instead of reading them as no cap
	expect.soft(parseCapInput("1e")).toEqual({ valid: false })
	expect.soft(parseCapInput("1e3")).toEqual({ valid: false })
	expect.soft(parseCapInput("0x10")).toEqual({ valid: false })
	expect.soft(parseCapInput("Infinity")).toEqual({ valid: false })
	expect.soft(parseCapInput(" 7. ")).toEqual({ valid: true, cap: 7 })
})
