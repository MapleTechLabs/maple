import { MAPLE_PRODUCT_ID } from "@maple/domain/product"
import { Option } from "effect"
import type { DashboardApp } from "./app-definition"
import { navGroups } from "./root/shell/nav"

/** Maple's dashboard: every page, Maple's sidebar, no extra redirects or forced features. */
export const APP: DashboardApp = {
	name: "Maple",
	nav: navGroups,
	redirect: () => Option.none(),
	enabledFeatures: {},
	isSecurityInSidebar: false,
	plans: { productId: MAPLE_PRODUCT_ID, hasTrial: true, hasEnterprise: true },
}
