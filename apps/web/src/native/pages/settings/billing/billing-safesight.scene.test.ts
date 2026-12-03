// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// A Safesight build compares only Safesight Team, a flat plan: no per-GB usage and no retention.
import { HtmlLocator, HtmlScene } from "@effect/ui/html/testing"
import { Locator } from "@effect/ui/testing"
import { SAFESIGHT_TEAM_PLAN_ID } from "@maple/domain/billing"
import { BillingCustomer, CatalogPlan } from "@maple/domain/http"
import * as Policy from "@maple/domain/policy"
import { Effect, Schema, type Scope } from "effect"
import { afterEach, describe, expect, it, vi } from "vitest"
import { MirrorTooltipBody, MountChart } from "@maple/views/kit/charts/ChartMounts"
import { SETTINGS_NOW } from "../page/fixtures"
import * as fx from "./fixture-billing"

const run = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

afterEach(() => {
	vi.unstubAllEnvs()
})

const SAFESIGHT_TEAM = Schema.decodeSync(CatalogPlan)({
	id: SAFESIGHT_TEAM_PLAN_ID,
	name: "Safesight Team",
	price: { amount: 249, interval: "month" },
	items: [{ featureId: "ai_credits", included: 50, price: { amount: 1 } }],
})

/** A Maple add-on, listed in the same catalog. */
const BYOC = Schema.decodeSync(CatalogPlan)({
	id: "byoc",
	name: "Bring Your Own Cloud",
	addOn: true,
	price: { amount: 500, interval: "month" },
	items: [],
})

/** A team on Safesight Team, with only its AI credit granted. */
const SAFESIGHT_CUSTOMER = Schema.decodeSync(BillingCustomer)({
	id: "org_parity",
	subscriptions: [
		{
			planId: SAFESIGHT_TEAM_PLAN_ID,
			status: "active",
			addOn: false,
			currentPeriodStart: Date.UTC(2026, 10, 1),
			currentPeriodEnd: Date.UTC(2026, 11, 1),
		},
	],
	balances: { ai_credits: { granted: 50 } },
})

/** The billing tab as a Safesight build draws it, over a catalog holding both products' plans. */
const safesightTab = async (
	plans: ReadonlyArray<CatalogPlan> = [...fx.billingPlans(), BYOC, SAFESIGHT_TEAM],
) => {
	vi.stubEnv("VITE_BRAND", "safesight")
	vi.resetModules()
	const { BillingTab } = await import("./BillingTab")
	return Effect.gen(function* () {
		const s = yield* HtmlScene.make(BillingTab, {
			orgId: "org_parity",
			grants: Policy.grantsOf(["org:admin"]),
			isKnownMember: true,
			isClerk: true,
			nowMs: SETTINGS_NOW,
			timeZone: "UTC",
			isReturning: false,
		})
		s.loaded("themeColors", {})
		s.loaded("chartRuntime", {})
		s.loaded("customer", SAFESIGHT_CUSTOMER)
		s.loaded("plans", plans)
		s.loaded("usage", fx.billingUsage())
		s.loaded("daily", fx.billingDaily(0))
		s.loaded("aiUsage", fx.billingAiUsage())
		s.loaded("account", fx.standaloneAccount())
		s.loaded("invoices", [])
		s.loaded("profile", fx.billingProfile())
		s.loaded("orgChoices", [])
		s.keepPending("ruleStats")
		s.expectMount(
			MountChart({
				chartId: "billing-spend",
				ariaLabel: "Cumulative spend this cycle",
				renderer: "canvas",
				reportPlot: false,
			}),
		)
		s.expectMount(MirrorTooltipBody({}))
		return s
	})
}

describe("Billing tab in the Safesight build", () => {
	it("a Safesight Team org sees its plan priced flat, with no per-GB usage or retention anywhere", async () => {
		const tab = await safesightTab()
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* tab
					// The plan row, before the dialog opens, offers none of Maple's add-ons either.
					s.expect(Locator.text("Available add-on")).toBeAbsent()
					s.click(HtmlLocator.role("button", { name: "Compare plans" }))
					s.expect(Locator.text("Safesight Team")).toExist()
					s.expect(Locator.text("One flat price for your team", { exact: false })).toExist()
					s.expect(Locator.text("Pay per GB", { exact: false })).toBeAbsent()
					s.expect(Locator.text("/month flat", { exact: false })).toExist()
					s.expect(Locator.text("retention", { exact: false })).toBeAbsent()
					s.expect(Locator.text("Bring Your Own Cloud", { exact: false })).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("says no plan is open, instead of an empty list, before Safesight Team is published", async () => {
		const tab = await safesightTab([...fx.billingPlans(), BYOC])
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* tab
					s.click(HtmlLocator.role("button", { name: "Compare plans" }))
					s.expect(
						Locator.text("No plan is open for sign-up right now", { exact: false }),
					).toExist()
					s.expect(Locator.text("Startup")).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined()
	})
})
