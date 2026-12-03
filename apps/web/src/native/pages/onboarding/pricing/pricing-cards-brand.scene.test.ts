// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// One catalog holds both products' plans: each build's cards offer only its own, and Safesight's
// plan is a checkout with no trial and no Enterprise card beside it.
import { HtmlLocator, HtmlScene } from "@effect/ui/html/testing"
import { Locator } from "@effect/ui/testing"
import { SAFESIGHT_TEAM_PLAN_ID } from "@maple/domain/billing"
import { CatalogPlan, CatalogPlanPrice } from "@maple/domain/http"
import { Effect, type Scope } from "effect"
import { afterEach, describe, expect, it, vi } from "vitest"

const scene = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

afterEach(() => {
	vi.unstubAllEnvs()
})

const planOf = (id: string, name: string, amount: number) =>
	new CatalogPlan({
		id,
		name,
		description: null,
		addOn: false,
		autoEnable: false,
		price: new CatalogPlanPrice({ amount, interval: "month" }),
		items: [],
		archived: false,
	})

const CATALOG = [planOf("startup", "Startup", 39), planOf(SAFESIGHT_TEAM_PLAN_ID, "Safesight Team", 249)]

/** The cards as a build of `brand` draws them over the shared catalog, offered the trial. */
const cardsFor = async (brand: string, catalog: ReadonlyArray<CatalogPlan> = CATALOG) => {
	vi.stubEnv("VITE_BRAND", brand)
	vi.resetModules()
	const { PricingCards } = await import("./PricingCards")
	return Effect.gen(function* () {
		const s = yield* HtmlScene.make(PricingCards, {
			orgId: "org_1",
			offer: "Trial",
			isCheckoutReturn: false,
			isPlanActive: false,
			clearCheckoutUrl: "/select-plan",
		})
		s.loaded("plans", catalog)
		return s
	})
}

describe("pricing cards per brand", () => {
	it("Safesight offers only Safesight Team, as a checkout with no trial and no Enterprise", async () => {
		const cards = await cardsFor("safesight")
		await expect(
			scene(
				Effect.gen(function* () {
					const s = yield* cards
					s.expect(Locator.text("Safesight Team")).toExist()
					s.expect(Locator.text("Startup")).toBeAbsent()
					s.expect(HtmlLocator.role("button", { name: "Subscribe" })).toExist()
					s.expect(HtmlLocator.role("button", { name: /free trial/ })).toBeAbsent()
					s.expect(HtmlLocator.role("link", { name: /Talk to founder/ })).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("Safesight says no plan is open yet, instead of an empty grid, before its plan is published", async () => {
		const cards = await cardsFor("safesight", [planOf("startup", "Startup", 39)])
		await expect(
			scene(
				Effect.gen(function* () {
					const s = yield* cards
					s.expect(
						Locator.text("No plan is open for sign-up right now", { exact: false }),
					).toExist()
					s.expect(HtmlLocator.role("button", { name: "Subscribe" })).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("Maple never shows Safesight Team, and keeps its trial and Enterprise", async () => {
		const cards = await cardsFor("")
		await expect(
			scene(
				Effect.gen(function* () {
					const s = yield* cards
					s.expect(Locator.text("Startup")).toExist()
					s.expect(Locator.text("Safesight Team")).toBeAbsent()
					s.expect(HtmlLocator.role("button", { name: /free trial/ })).toExist()
					s.expect(HtmlLocator.role("link", { name: /Talk to founder/ })).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})
})
