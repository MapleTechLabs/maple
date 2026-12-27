// The billing banners' behaviour, ported from `shell/clerk-shell.test.ts` ("billing banners",
// "no-card trial banners"): what each banner says, where its links go, and what its buttons ask for.
import { Html } from "effect/ui/html"
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing"
import { Locator } from "effect/ui/testing"
import { BillingCustomer } from "@maple/domain/http"
import { Array as Arr, Effect, Option, Schema } from "effect"
import { expect, it } from "vitest"
import { BANNER_STATES, type BannerState, NOW } from "./billing-banners-fixtures"
import { BillingBanners } from "./BillingBanners"

const HostMessage = Schema.Literals(["DismissQuota", "DismissTrialOffer", "UpdatePaymentMethod"])
type HostMessage = typeof HostMessage.Type
const DISMISS_QUOTA: HostMessage = "DismissQuota"
const DISMISS_TRIAL_OFFER: HostMessage = "DismissTrialOffer"
const UPDATE_PAYMENT_METHOD: HostMessage = "UpdatePaymentMethod"

const Host = Html.component({
	name: "BillingBannersHost",
	props: Schema.Struct({
		customer: Schema.NullOr(BillingCustomer),
		isQuotaApproachingDismissed: Schema.Boolean,
		isTrialOfferDismissed: Schema.Boolean,
		canManageBilling: Schema.Boolean,
	}),
	model: Schema.Struct({ asked: Schema.Array(Schema.String) }),
	message: HostMessage,
}).make({
	init: () => ({ asked: [] }),
	update: ($, message) => $.evolve({ asked: (asked) => [...asked, message] }),
	view: (h, model) =>
		h.main.children(
			...BillingBanners(h, {
				customer: h.props.customer,
				isQuotaApproachingDismissed: h.props.isQuotaApproachingDismissed,
				isTrialOfferDismissed: h.props.isTrialOfferDismissed,
				canManageBilling: h.props.canManageBilling,
				nowMs: NOW,
				onDismissQuota: DISMISS_QUOTA,
				onDismissTrialOffer: DISMISS_TRIAL_OFFER,
				onUpdatePaymentMethod: UPDATE_PAYMENT_METHOD,
			}),
			h.output.children(Arr.join(model.asked, ",")),
		),
})

const stateOf = (name: string): BannerState =>
	Option.getOrThrow(Arr.findFirst(BANNER_STATES, (state) => state.name === name))

/** Runs a scene on the named fixture; its `expect` steps throw on a failed check. */
const run = (
	name: string,
	steps: (s: HtmlScene.Steps<typeof Host>) => void,
	canManageBilling?: boolean,
): Promise<void> =>
	Effect.runPromise(
		Effect.scoped(
			Effect.gen(function* () {
				const state = stateOf(name)
				const s = yield* HtmlScene.make(Host, {
					customer: state.customer,
					isQuotaApproachingDismissed: state.isQuotaApproachingDismissed,
					isTrialOfferDismissed: state.isTrialOfferDismissed ?? false,
					canManageBilling: canManageBilling ?? state.canManageBilling ?? true,
				})
				steps(s)
			}),
		),
	)

/** A resolved run is a passed one. */
const expectScene = (name: string, steps: (s: HtmlScene.Steps<typeof Host>) => void) =>
	expect(run(name, steps)).resolves.toBeUndefined()

const asked = Locator.tag("output")
const addCard = HtmlLocator.role("link", { name: "Add card" })
const dismiss = HtmlLocator.role("button", { name: "Dismiss" })

it("billing banners", async () => {
	// a lapsed plan asks to choose a plan again
	await expectScene("lapsed", (s) =>
		s
			.expect(Locator.text("Subscription ended"))
			.toExist()
			.expect(HtmlLocator.role("link", { name: "Choose a plan" }))
			.toHaveAttribute("href", "/select-plan"),
	)

	// a failed payment asks the parent to open the portal
	await expectScene("past-due", (s) =>
		s
			.click(HtmlLocator.role("button", { name: "Update payment method" }))
			.expect(asked)
			.toHaveText("UpdatePaymentMethod"),
	)

	// a quota coming up can be dismissed; once dismissed it is gone
	await expectScene("quota-approaching", (s) => s.click(dismiss).expect(asked).toHaveText("DismissQuota"))
	await expectScene("quota-approaching-dismissed", (s) =>
		s.expect(Locator.text("usage limit")).toBeAbsent(),
	)

	// a quota reached has no dismiss and links to upgrading
	await expectScene("quota-over", (s) =>
		s
			.expect(HtmlLocator.role("link", { name: "Upgrade plan" }))
			.toHaveAttribute("href", "/settings/billing")
			.expect(dismiss)
			.toBeAbsent(),
	)

	// nothing is drawn before the customer is known
	await expectScene("unknown", (s) => s.expect(HtmlLocator.role("alert")).toBeAbsent())
})

it("locks the banners' actions for a member who cannot manage billing", async () => {
	const locked: ReadonlyArray<readonly [state: string, action: string]> = [
		["lapsed", "Choose a plan"],
		["past-due", "Update payment method"],
		["quota-over", "Upgrade plan"],
		["trial-capped", "Add card"],
	]
	for (const [state, action] of locked)
		await expect(
			run(
				state,
				(s) =>
					s
						.expect(HtmlLocator.role("button", { name: action }))
						.toBeDisabled()
						.expect(HtmlLocator.role("link", { name: action }))
						.toBeAbsent(),
				false,
			),
		).resolves.toBeUndefined()
})

it("no-card trial banners", async () => {
	// a signal at its cap says its ingest is paused and links to adding a card
	await expectScene("trial-capped", (s) =>
		s
			.expect(Locator.text("Logs and traces ingest is paused"))
			.toExist()
			.expect(addCard)
			.toHaveAttribute("href", "/settings/billing")
			// The trial's caps replace the paid plan's quota banner.
			.expect(Locator.text("usage limit"))
			.toBeAbsent(),
	)

	// the last days ask for a card before ingest stops
	await expectScene("trial-last-days", (s) =>
		s.expect(Locator.text("Your free trial ends in 2 days")).toExist().expect(addCard).toExist(),
	)

	// a cap coming up warns and dismisses, and a quiet trial shows nothing
	await expectScene("trial-approaching", (s) =>
		s
			.expect(Locator.text("nearing the trial's 100 GB of logs"))
			.toExist()
			.click(dismiss)
			.expect(asked)
			.toHaveText("DismissQuota"),
	)
	await expectScene("trial-quiet", (s) => s.expect(addCard).toBeAbsent())

	// once the org's own data flows it offers the card, until dismissed
	await expectScene("trial-flowing", (s) =>
		s
			.expect(Locator.text("Your data is flowing"))
			.toExist()
			.expect(addCard)
			.toHaveAttribute("href", "/settings/billing")
			.click(dismiss)
			.expect(asked)
			.toHaveText("DismissTrialOffer"),
	)
	await expectScene("trial-flowing-dismissed", (s) => s.expect(addCard).toBeAbsent())
	await expectScene("trial-flowing-member", (s) => s.expect(addCard).toBeAbsent())

	// an ended trial asks to subscribe, not to pick a plan again
	await expectScene("trial-ended", (s) =>
		s
			.expect(Locator.text("Your free trial has ended"))
			.toExist()
			.expect(HtmlLocator.role("link", { name: "Subscribe" }))
			.toHaveAttribute("href", "/select-plan"),
	)
})
