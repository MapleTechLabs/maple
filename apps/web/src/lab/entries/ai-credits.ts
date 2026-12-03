// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Effect } from "effect"
import { defineNativePage } from "../../native/island"
import { aiCreditsPageSpec } from "../../native/pages/settings/ai-credits"
import { aiCreditsFixturePage } from "../../native/pages/settings/ai-credits/fixtures"
import { AppRoute } from "../../route"
import { aiCreditUsageFixture } from "../ai-credits-fixture"
import { nativeShellLab } from "../native-shell-lab"

// `/lab/ai-credits?item=<state>`: the AI credits page (Effect UI) inside the real shell, over fixtures.

const ITEMS = ["code-review", "chat", "empty", "loading", "error"] as const
type Item = (typeof ITEMS)[number]

/** What each state's usage query answers; `null` never answers (the page still loading). */
const usageOf = (item: Item) => {
	switch (item) {
		case "code-review":
		case "chat":
		case "empty":
			return Effect.succeed(aiCreditUsageFixture(item))
		case "loading":
			return null
		case "error":
			return Effect.fail(toLoadFailure(new Error("The API is down")))
	}
}

export const lab = nativeShellLab("BillingAiCredits", {
	path: "/lab/ai-credits",
	items: ITEMS,
	route: AppRoute.BillingAiCredits(),
	orgId: "org_lab_ai_credits",
	page: (item) =>
		defineNativePage("BillingAiCredits", aiCreditsFixturePage(usageOf(item)), aiCreditsPageSpec),
})
