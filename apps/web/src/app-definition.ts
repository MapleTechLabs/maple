import type { OrganizationFeatureFlags } from "@maple/domain/organization-feature-flags"
import type { ProductId } from "@maple/domain/product"
import type { Option } from "effect"
import type { PlanFeature } from "./kit/billing/plans"
import type { NavAudience, NavFlags, NavGroup } from "./root/shell/nav"
import type { AppRoute, Redirect } from "./route"

/** What an app sells. Its plan cards and billing settings offer only its own product's plans. */
export interface DashboardPlans {
	/** The product whose plans it lists, as the API tags them (`CatalogPlan.product`, absent for Maple's). */
	readonly productId: ProductId
	/** A new org starts on the no-card trial. Without it, onboarding opens on the plan cards. */
	readonly hasTrial: boolean
	/** Whether the Enterprise card sits beside the plans. */
	readonly hasEnterprise: boolean
	/** The plan cards' feature lines, in place of Maple's own per plan. */
	readonly features?: ReadonlyArray<PlanFeature>
}

/**
 * What makes the dashboard one app: its name, its sidebar, where it sends routes it does not
 * serve and the features every org has in it. `src/app.ts` holds this app's; another app built on
 * these pages replaces that module at build time and passes its own pages to `startNativeRoot`.
 */
export interface DashboardApp {
	/** Ends every tab title ("Traces · Maple"). */
	readonly name: string
	/**
	 * The sidebar's groups. The palette lists the operator's rows, titled per audience, so every page
	 * a narrower audience sees must also be in the operator's groups.
	 */
	readonly nav: (flags: NavFlags, audience: NavAudience) => ReadonlyArray<NavGroup>
	/** A signed-in shell route this app sends elsewhere, after the shared redirects; never onboarding. */
	readonly redirect: (route: AppRoute) => Option.Option<Redirect>
	/**
	 * Rollout features this dashboard shows for every org, whatever the org's own flags say. Client
	 * side only: the API still checks each org's own access (its flags, or a plan carrying the feature).
	 */
	readonly enabledFeatures: Partial<OrganizationFeatureFlags>
	/** The sidebar lists the Security pages itself, so they draw no menu of their own. */
	readonly isSecurityInSidebar: boolean
	readonly plans: DashboardPlans
}
