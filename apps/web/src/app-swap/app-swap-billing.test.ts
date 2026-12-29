// Runs in the `app-swap` project (`@/app` is `acme-app.ts`): Settings > Billing offers only the app's
// own plans and add-ons, on that product's terms.
import { MirrorTooltipBody, MountChart } from "@maple/views/kit/charts/ChartMounts"
import * as Policy from "@maple/domain/policy"
import { ProductId } from "@maple/domain/product"
import { CatalogPlan, CatalogPlanPrice } from "@maple/domain/http"
import { Effect } from "effect"
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing"
import { Locator } from "effect/ui/testing"
import { expect, test } from "vitest"
import { BillingTab } from "../pages/settings/billing/BillingTab"
import * as fx from "../pages/settings/billing/fixture-billing"
import { SETTINGS_NOW } from "../pages/settings/page/fixtures"

const planOf = (id: string, name: string, addOn: boolean, tag: { readonly product?: ProductId } = {}) =>
	new CatalogPlan({
		id,
		name,
		description: `${name} terms.`,
		addOn,
		autoEnable: false,
		price: new CatalogPlanPrice({ amount: 20, interval: "month" }),
		items: [],
		archived: false,
		...tag,
	})

const ACME = { product: ProductId.make("acme") }

test("billing lists only the app's plans and add-ons, on their own terms", () =>
	expect(
		Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(BillingTab, {
						orgId: "org_parity",
						grants: Policy.grantsOf(["org:admin"]),
						isKnownMember: true,
						isClerk: true,
						nowMs: SETTINGS_NOW,
						timeZone: "UTC",
						isReturning: false,
						returningPlanId: null,
					})
					s.loaded("themeColors", {})
					s.loaded("chartRuntime", {})
					s.loaded("customer", fx.paidCustomer())
					s.loaded("plans", [
						...fx.billingPlans(),
						planOf("byoc", "Maple add-on", true),
						planOf("acme_team", "Acme Team", false, ACME),
						planOf("acme_extra", "Acme extra", true, ACME),
					])
					s.loaded("usage", fx.billingUsage())
					s.loaded("daily", fx.billingDaily(0))
					s.loaded("aiUsage", fx.billingAiUsage())
					s.loaded("account", fx.standaloneAccount())
					s.loaded("invoices", [])
					s.loaded("profile", fx.billingProfile())
					s.loaded("orgChoices", [])
					s.expectMount(
						MountChart({
							chartId: "billing-spend",
							ariaLabel: "Cumulative spend this cycle",
							renderer: "canvas",
							reportPlot: false,
						}),
					)
					s.expectMount(MirrorTooltipBody({}))
					s.keepPending("ruleStats")
					s.expect(Locator.text("Maple add-on")).toBeAbsent()
					s.expect(Locator.text("Acme extra")).toExist()
					s.click(HtmlLocator.role("button", { name: "Add" }))
					s.expect(Locator.text("Acme Team terms.")).toExist()
					s.expect(Locator.text("/month")).toExist()
					s.expect(
						Locator.text(
							"Everything in Maple. Pay per GB past what's included, and per GB-month stored.",
						),
					).toBeAbsent()
				}),
			),
		),
	).resolves.toBeUndefined())
