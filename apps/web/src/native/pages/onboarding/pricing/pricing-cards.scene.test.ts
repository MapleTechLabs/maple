// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Component } from "@effect/ui"
import { HtmlLocator, HtmlScene } from "@effect/ui/html/testing"
import { Locator } from "@effect/ui/testing"
import { CatalogPlan, CatalogPlanPrice } from "@maple/domain/http"
import { Effect, type Scope } from "effect"
import { describe, expect, it } from "vitest"
import { ENTERPRISE_CONTACT_URL } from "../../../../page/onboarding/pricing-cards"
import { Navigate, RefreshCustomer, ShowToast } from "../../../app-requests"
import {
	AttachOnboardingPlan,
	OpenCheckout,
	PricingMessage,
	RefreshCatalogPlans,
	TrackCheckout,
	WaitCheckoutPoll,
	WaitCheckoutTimeout,
} from "./messages"
import { PricingCards, type PricingCardsProps } from "./PricingCards"

const scene = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

const startup = new CatalogPlan({
	id: "startup",
	name: "Startup",
	description: null,
	addOn: false,
	autoEnable: false,
	price: new CatalogPlanPrice({ amount: 39, interval: "month" }),
	items: [],
	archived: false,
})

const PROPS: PricingCardsProps = {
	orgId: "org_1",
	offer: "Trial",
	isCheckoutReturn: false,
	isPlanActive: false,
	clearCheckoutUrl: "/select-plan",
}

/** The cards with the catalog read as `[startup]`. */
const loaded = (props: Partial<PricingCardsProps> = {}) =>
	Effect.gen(function* () {
		const s = yield* HtmlScene.make(PricingCards, { ...PROPS, ...props })
		s.loaded("plans", [startup])
		return s
	})

const CHECKOUT = "https://checkout.stripe.com/c/pay/cs_test"

describe("pricing cards", () => {
	it("Talk to founder links to the booking page in a new tab", () =>
		expect(
			scene(
				Effect.gen(function* () {
					const s = yield* loaded()
					const contact = HtmlLocator.role("link", { name: "Talk to founder (opens a new tab)" })
					s.expect(contact)
						.toHaveAttribute("href", ENTERPRISE_CONTACT_URL)
						.expect(contact)
						.toHaveAttribute("target", "_blank")
						.expect(HtmlLocator.role("button", { name: "Talk to founder" }))
						.toBeAbsent()
				}),
			),
		).resolves.toBeUndefined())

	it("the compliance line waits for the catalog, then offers the DPA", () =>
		expect(
			scene(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(PricingCards, PROPS)
					s.expect(HtmlLocator.role("link", { name: "Request the DPA" }))
						.toBeAbsent()
						.loaded("plans", [startup])
						.expect(HtmlLocator.role("link", { name: "Request the DPA" }))
						.toHaveAttribute("href", "mailto:privacy@maple.dev?subject=DPA%20request")
						.expect(Locator.text("DPA available · SOC 2 Type II and ISO 27001 in progress"))
						.toExist()
				}),
			),
		).resolves.toBeUndefined())

	it("a new org starts the no-card trial inline, with no checkout", () =>
		expect(
			scene(
				Effect.gen(function* () {
					const s = yield* loaded()
					s.expect(Locator.text("No credit card needed · 100 GB per signal during the trial"))
						.toExist()
						.click(HtmlLocator.role("button", { name: "Start 14-day free trial" }))
						.expectExact(AttachOnboardingPlan.make({ planId: "trial" }))
						.resolve(AttachOnboardingPlan, PricingMessage.SucceededAttach({ paymentUrl: null }))
						.expectExact(
							RefreshCatalogPlans.make(),
							RefreshCustomer.make({
								toast: {
									type: "success",
									title: "Plan updated successfully",
									description: "",
								},
							}),
						)
						.resolve(RefreshCatalogPlans, Component.noop)
						.resolve(RefreshCustomer, Component.noop)
				}),
			),
		).resolves.toBeUndefined())

	it("a lapsed org subscribes to the plan itself, through checkout, and the button keeps spinning", () =>
		expect(
			scene(
				Effect.gen(function* () {
					const s = yield* loaded({ offer: "Subscribe" })
					s.expect(HtmlLocator.role("button", { name: "Start 14-day free trial" }))
						.toBeAbsent()
						.click(HtmlLocator.role("button", { name: "Subscribe" }))
						.resolve(
							AttachOnboardingPlan,
							PricingMessage.SucceededAttach({ paymentUrl: CHECKOUT }),
						)
						.expectExact(
							RefreshCatalogPlans.make(),
							RefreshCustomer.make({}),
							TrackCheckout.make({
								event: "plan_checkout_started",
								props: { plan_id: "startup" },
							}),
							OpenCheckout.make({ url: CHECKOUT }),
						)
						.expect(HtmlLocator.role("button", { name: "Subscribe" }))
						.toHaveAttribute("data-loading", "")
						.resolve(RefreshCatalogPlans, Component.noop)
						.resolve(RefreshCustomer, Component.noop)
						.resolve(TrackCheckout, Component.noop)
						.resolve(OpenCheckout, Component.noop)
				}),
			),
		).resolves.toBeUndefined())

	it("a refused attach toasts the reason and frees the button", () =>
		expect(
			scene(
				Effect.gen(function* () {
					const s = yield* loaded()
					s.click(HtmlLocator.role("button", { name: "Start 14-day free trial" }))
						.resolve(
							AttachOnboardingPlan,
							PricingMessage.FailedAttach({ message: "Card declined" }),
						)
						.expectExact(
							ShowToast.make({
								type: "error",
								title: "Couldn't update your plan",
								description: "Card declined",
							}),
						)
						.resolve(ShowToast, Component.noop)
						.expect(HtmlLocator.role("button", { name: "Start 14-day free trial" }))
						.toBeDisabled(false)
				}),
			),
		).resolves.toBeUndefined())
})

describe("pricing cards, back from Stripe", () => {
	const returning = { isCheckoutReturn: true }

	it("a live subscription ends the wait as confirmed and clears the marker; late timers change nothing", () =>
		expect(
			scene(
				Effect.gen(function* () {
					const s = yield* loaded(returning)
					s.expectExact(WaitCheckoutPoll.make({}), WaitCheckoutTimeout.make({}))
						.expect(HtmlLocator.role("status"))
						.toHaveText(
							"Confirming your subscription…Stripe is letting us know your checkout finished. This usually takes a few seconds; there's nothing else to click.",
						)
						.keepPending(WaitCheckoutPoll)
						.keepPending(WaitCheckoutTimeout)
						.props({ ...PROPS, ...returning, isPlanActive: true })
						.subscription("checkout-confirmed:true", PricingMessage.ConfirmedCheckout())
						.expectHas(
							TrackCheckout.make({
								event: "plan_checkout_returned",
								props: { confirmed: true },
							}),
						)
						.expectHas(Navigate.make({ url: "/select-plan", isReplace: true }))
						.resolve(TrackCheckout, Component.noop)
						.resolve(Navigate, Component.noop)
						.expect(HtmlLocator.role("button", { name: "Start 14-day free trial" }))
						.toExist()
						.resolve(WaitCheckoutTimeout, PricingMessage.ElapsedTimeout())
						.resolve(WaitCheckoutPoll, PricingMessage.ElapsedPoll())
						.expectNone()
				}),
			),
		).resolves.toBeUndefined())

	it("without a live subscription each poll re-reads the customer and waits again", () =>
		expect(
			scene(
				Effect.gen(function* () {
					const s = yield* loaded(returning)
					s.resolve(WaitCheckoutPoll, PricingMessage.ElapsedPoll())
						.expectHas(RefreshCustomer.make({}))
						.expectHas(WaitCheckoutPoll.make({}))
						.resolve(RefreshCustomer, Component.noop)
						.expect(HtmlLocator.role("status"))
						.toExist()
						.resolve(WaitCheckoutTimeout, PricingMessage.ElapsedTimeout())
						.resolve(TrackCheckout, Component.noop)
						.resolve(Navigate, Component.noop)
						.resolve(WaitCheckoutPoll, PricingMessage.ElapsedPoll())
						.expectNone()
				}),
			),
		).resolves.toBeUndefined())

	it("the wait gives up with the timed-out notice and clears the marker; a late poll reads nothing", () =>
		expect(
			scene(
				Effect.gen(function* () {
					const s = yield* loaded(returning)
					s.resolve(WaitCheckoutTimeout, PricingMessage.ElapsedTimeout())
						.expectHas(
							TrackCheckout.make({
								event: "plan_checkout_returned",
								props: { confirmed: false },
							}),
						)
						.expectHas(Navigate.make({ url: "/select-plan", isReplace: true }))
						.resolve(TrackCheckout, Component.noop)
						.resolve(Navigate, Component.noop)
						.expect(Locator.text("pick a plan below"))
						.toExist()
						.resolve(WaitCheckoutPoll, PricingMessage.ElapsedPoll())
						.expectNone()
				}),
			),
		).resolves.toBeUndefined())

	it("a visit that did not come back from Stripe records no return", () =>
		expect(
			scene(
				Effect.gen(function* () {
					const s = yield* loaded({ isPlanActive: true })
					s.expectNone()
				}),
			),
		).resolves.toBeUndefined())
})
