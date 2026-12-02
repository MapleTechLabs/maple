// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// The shell's billing banners, held to what the Foldkit shell draws (`shell/billing-banners`):
// `__parity__/billing-<state>.html`, one per branch.
import { foldkitHtml } from "@maple/views/parity/render"
import { Array as Arr, Option } from "effect"
import { describe, expect, it } from "vitest"
import { billingBanners } from "../../shell/billing-banners"
import { BANNER_STATES, NOW } from "./billing-banners-fixtures"

describe("billing banners baselines (Foldkit)", () => {
	Arr.forEach(BANNER_STATES, (state) => {
		it(state.name, async () => {
			const html = await foldkitHtml((h) =>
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
