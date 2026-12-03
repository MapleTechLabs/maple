// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { AppRoute, hrefOf } from "../../../../route"
import { defineNativePage, type NativePageSpec } from "../../../island"
import { AiCreditsPage, AiCreditsProps } from "./AiCreditsPage"

/** The Billing tab the page belongs to. */
export const billingHref = (): string => hrefOf(AppRoute.Settings({ search: { tab: "billing" } }))

/** The island spec, shared with the shell lab, which mounts the page on fixtures under it. */
export const aiCreditsPageSpec: NativePageSpec<"BillingAiCredits", typeof AiCreditsProps.Type> = {
	routes: ["BillingAiCredits"],
	propsSchema: AiCreditsProps,
	props: (_route, envelope) => envelope,
	breadcrumbs: [
		{ label: "Settings", href: "/settings" },
		{ label: "Billing & usage", href: billingHref() },
		{ label: "AI credits" },
	],
}

/** `/settings/billing/ai-credits`: one instance per org. */
export const page = defineNativePage("BillingAiCredits", AiCreditsPage, aiCreditsPageSpec)
