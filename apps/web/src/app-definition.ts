import type { OrganizationFeatureFlags } from "@maple/domain/organization-feature-flags"
import type { Option } from "effect"
import type { NavAudience, NavFlags, NavGroup } from "./native/root/shell/nav"
import type { AppRoute, Redirect } from "./route"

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
}
