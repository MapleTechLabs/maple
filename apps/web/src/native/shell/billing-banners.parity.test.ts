// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// The shell's billing banners, held to what the Foldkit shell draws (`shell/billing-banners`):
// `__parity__/billing-<state>.html`, one per branch.
import { effectUiHtml, foldkitHtml } from "@maple/views/parity/render"
import { Array as Arr, Option } from "effect"
import { describe, expect, it } from "vitest"
import { billingBanners } from "../../shell/billing-banners"
import type { Message as ShellMessage } from "../../shell/message"
import { BANNER_STATES, NOW } from "./billing-banners-fixtures"
import { BillingBanners } from "./BillingBanners"

describe("billing banners baselines (Foldkit)", () => {
	Arr.forEach(BANNER_STATES, (state) => {
		it(state.name, async () => {
			const html = await foldkitHtml<ShellMessage>((h) =>
				h.div(
					[],
					billingBanners(
						h,
						Option.fromNullishOr(state.customer),
						state.isQuotaApproachingDismissed,
						NOW,
					),
				),
			)
			await expect(html).toMatchFileSnapshot(`__parity__/billing-${state.name}.html`)
		})
	})
})

describe("BillingBanners (Effect UI) holds the baselines", () => {
	Arr.forEach(BANNER_STATES, (state) => {
		it(state.name, async () => {
			const html = await effectUiHtml((h) =>
				h.div.children(
					BillingBanners(h, {
						customer: state.customer,
						isQuotaApproachingDismissed: state.isQuotaApproachingDismissed,
						nowMs: NOW,
						onDismissQuota: "dismiss",
						onUpdatePaymentMethod: "portal",
					}),
				),
			)
			await expect(html).toMatchFileSnapshot(`__parity__/billing-${state.name}.html`)
		})
	})
})
