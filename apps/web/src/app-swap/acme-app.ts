import { ProductId } from "@maple/domain/product"
import { Option, String as Str } from "effect"
import type { DashboardApp } from "../app-definition"
import { AppRoute, hrefOf } from "../route"

const FINDINGS = hrefOf(AppRoute.SecurityFindings({ search: {} }))

/**
 * A second app on these pages, for the `app-swap` test project, which puts it in place of
 * `@/app` the way another app's build does: one sidebar row, every page but Security's sent to findings.
 */
export const APP: DashboardApp = {
	name: "Acme",
	nav: () => [{ id: "acme", items: [{ title: "Findings", href: FINDINGS, icon: "ShieldCheckIcon" }] }],
	redirect: (route) =>
		Str.startsWith("Security")(route._tag)
			? Option.none()
			: Option.some({ url: FINDINGS, isReplace: true }),
	enabledFeatures: { securityPosture: true },
	isSecurityInSidebar: true,
	plans: {
		productId: ProductId.make("acme"),
		hasTrial: false,
		hasEnterprise: false,
		features: [{ icon: "shield", label: "Repositories", value: "Unlimited" }],
	},
}
