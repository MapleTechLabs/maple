import { Component } from "effect/ui"
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing"
import { Locator } from "effect/ui/testing"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Effect } from "effect"
import { expect, it } from "vitest"
import { RefreshCatalogPlans } from "./messages"
import { PricingCards } from "./PricingCards"

const PROPS = {
	orgId: "org_pricing",
	offer: "Trial" as const,
	isCheckoutReturn: false,
	isPlanActive: false,
	clearCheckoutUrl: "/select-plan",
}

it("plans that failed to load read again on Try again", () =>
	expect(
		Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(PricingCards, PROPS)
					s.loadFailed("plans", toLoadFailure(new globalThis.Error("network")))
					s.expect(Locator.text("Unable to load pricing plans")).toExist()
					s.click(HtmlLocator.role("button", { name: "Try again" }))
					s.resolve(RefreshCatalogPlans, Component.noop)
					s.loaded("plans", [])
					s.expect(Locator.text("Unable to load pricing plans")).toBeAbsent()
				}),
			),
		),
	).resolves.toBeUndefined())
