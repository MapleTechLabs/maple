// Runs in the `app-swap` project (`@/app` is `acme-app.ts`): an app sells only its product's plans,
// with no trial or Enterprise card, and draws no second Security menu beside its sidebar.
import { ProductId } from "@maple/domain/product"
import { CatalogPlan, CatalogPlanPrice } from "@maple/domain/http"
import { HtmlScene } from "effect/ui/html/testing"
import { Locator } from "effect/ui/testing"
import { Effect } from "effect"
import { expect, test, vi } from "vitest"

vi.hoisted(() => Object.assign(globalThis, { window: new EventTarget() }))

import { NO_RAILS } from "../outbox"
import { offerOf } from "../pages/onboarding/pricing/messages"
import { PricingCards } from "../pages/onboarding/pricing/PricingCards"
import { SECURITY_RAIL } from "../pages/security/SecurityLayout"

const planOf = (id: string, name: string, tag: { readonly product?: ProductId } = {}) =>
	new CatalogPlan({
		id,
		name,
		description: null,
		addOn: false,
		autoEnable: false,
		price: new CatalogPlanPrice({ amount: 20, interval: "month" }),
		items: [],
		archived: false,
		...tag,
	})

test("a new org is offered a checkout, not Maple's trial; a lapsed one subscribes again", () => {
	expect(offerOf(false)).toBe("Checkout")
	expect(offerOf(true)).toBe("Subscribe")
})

test("the Security pages report no rail when the sidebar lists them", () => {
	expect(SECURITY_RAIL).toEqual(NO_RAILS)
})

test("the plan cards list only the app's own product", () =>
	expect(
		Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(PricingCards, {
						orgId: "org_acme",
						offer: offerOf(false),
						isCheckoutReturn: false,
						isPlanActive: false,
						clearCheckoutUrl: "/select-plan",
					})
					s.loaded("plans", [
						planOf("startup", "Startup"),
						planOf("acme_team", "Acme Team", { product: ProductId.make("acme") }),
					])
					s.expect(Locator.text("Acme Team")).toExist()
					s.expect(Locator.text("Subscribe")).toExist()
					s.expect(Locator.text("Repositories")).toExist()
					s.expect(Locator.text("Startup")).toBeAbsent()
					s.expect(Locator.text("Enterprise")).toBeAbsent()
					s.expect(Locator.text("Data retention")).toBeAbsent()
					s.loaded("plans", [planOf("startup", "Startup")])
					s.expect(
						Locator.text(
							"No plan is open for sign-up right now. Reload in a few minutes, or contact support if it stays this way.",
						),
					).toExist()
				}),
			),
		),
	).resolves.toBeUndefined())
