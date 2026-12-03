// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// The billing banners' behaviour, ported from `shell/clerk-shell.test.ts` ("billing banners",
// "no-card trial banners"): what each banner says, where its links go, and what its buttons ask for.
import { Html } from "@effect/ui/html"
import { HtmlLocator, HtmlScene } from "@effect/ui/html/testing"
import { Locator } from "@effect/ui/testing"
import { BillingCustomer } from "@maple/domain/http"
import { Array as Arr, Effect, Option, Schema } from "effect"
import { describe, expect, it } from "vitest"
import { BANNER_STATES, type BannerState, NOW } from "./billing-banners-fixtures"
import { BillingBanners } from "./BillingBanners"

const HostMessage = Schema.Literals(["DismissQuota", "UpdatePaymentMethod"])
type HostMessage = typeof HostMessage.Type
const DISMISS_QUOTA: HostMessage = "DismissQuota"
const UPDATE_PAYMENT_METHOD: HostMessage = "UpdatePaymentMethod"

const Host = Html.component({
	name: "BillingBannersHost",
	props: Schema.Struct({
		customer: Schema.NullOr(BillingCustomer),
		isQuotaApproachingDismissed: Schema.Boolean,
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
				nowMs: NOW,
				onDismissQuota: DISMISS_QUOTA,
				onUpdatePaymentMethod: UPDATE_PAYMENT_METHOD,
			}),
			h.output.children(Arr.join(model.asked, ",")),
		),
})

const stateOf = (name: string): BannerState =>
	Option.getOrThrow(Arr.findFirst(BANNER_STATES, (state) => state.name === name))

/** Runs a scene on the named fixture; its `expect` steps throw on a failed check. */
const run = (name: string, steps: (s: HtmlScene.Steps<typeof Host>) => void): Promise<void> =>
	Effect.runPromise(
		Effect.scoped(
			Effect.gen(function* () {
				const state = stateOf(name)
				const s = yield* HtmlScene.make(Host, {
					customer: state.customer,
					isQuotaApproachingDismissed: state.isQuotaApproachingDismissed,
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

describe("billing banners", () => {
	it("a lapsed plan asks to choose a plan again", async () => {
		await expectScene("lapsed", (s) =>
			s
				.expect(Locator.text("Subscription ended"))
				.toExist()
				.expect(HtmlLocator.role("link", { name: "Choose a plan" }))
				.toHaveAttribute("href", "/select-plan"),
		)
	})

	it("a failed payment asks the parent to open the portal", async () => {
		await expectScene("past-due", (s) =>
			s
				.click(HtmlLocator.role("button", { name: "Update payment method" }))
				.expect(asked)
				.toHaveText("UpdatePaymentMethod"),
		)
	})

	it("a quota coming up can be dismissed; once dismissed it is gone", async () => {
		await expectScene("quota-approaching", (s) =>
			s.click(dismiss).expect(asked).toHaveText("DismissQuota"),
		)
		await expectScene("quota-approaching-dismissed", (s) =>
			s.expect(Locator.text("usage limit")).toBeAbsent(),
		)
	})

	it("a quota reached has no dismiss and links to upgrading", async () => {
		await expectScene("quota-over", (s) =>
			s
				.expect(HtmlLocator.role("link", { name: "Upgrade plan" }))
				.toHaveAttribute("href", "/settings/billing")
				.expect(dismiss)
				.toBeAbsent(),
		)
	})

	it("nothing is drawn before the customer is known", async () => {
		await expectScene("unknown", (s) => s.expect(HtmlLocator.role("alert")).toBeAbsent())
	})
})

describe("no-card trial banners", () => {
	it("a signal at its cap says its ingest is paused and links to adding a card", async () => {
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
	})

	it("the last days ask for a card before ingest stops", async () => {
		await expectScene("trial-last-days", (s) =>
			s.expect(Locator.text("Your free trial ends in 2 days")).toExist().expect(addCard).toExist(),
		)
	})

	it("a cap coming up warns and dismisses, and a quiet trial shows nothing", async () => {
		await expectScene("trial-approaching", (s) =>
			s
				.expect(Locator.text("nearing the trial's 100 GB of logs"))
				.toExist()
				.click(dismiss)
				.expect(asked)
				.toHaveText("DismissQuota"),
		)
		await expectScene("trial-quiet", (s) => s.expect(addCard).toBeAbsent())
	})

	it("an ended trial asks to subscribe, not to pick a plan again", async () => {
		await expectScene("trial-ended", (s) =>
			s
				.expect(Locator.text("Your free trial has ended"))
				.toExist()
				.expect(HtmlLocator.role("link", { name: "Subscribe" }))
				.toHaveAttribute("href", "/select-plan"),
		)
	})
})
