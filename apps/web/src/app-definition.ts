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
	/** The sidebar's groups, which the command palette lists too. */
	readonly nav: (flags: NavFlags, audience: NavAudience) => ReadonlyArray<NavGroup>
	/** A signed-in route this app sends elsewhere, checked after the shared redirects. */
	readonly redirect: (route: AppRoute) => Option.Option<Redirect>
	/** Rollout features on for every org in this app, whatever the org's own flags say. */
	readonly enabledFeatures: Partial<OrganizationFeatureFlags>
}
