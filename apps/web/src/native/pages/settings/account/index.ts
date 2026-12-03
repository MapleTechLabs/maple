// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { defineNativePage, type NativePageSpec } from "../../../island"
import { accountBreadcrumbs, AccountPage, AccountPageProps } from "./AccountPage"
import { resolveActiveAccountTab } from "./nav"

/** The island spec, shared with the shell lab, which mounts the page on fixtures under it. */
export const accountPageSpec: NativePageSpec<"Account", AccountPageProps> = {
	routes: ["Account"],
	propsSchema: AccountPageProps,
	props: (route, envelope) => ({ search: route.search, ...envelope }),
	// The page reports the active tab's trail.
	breadcrumbs: accountBreadcrumbs(resolveActiveAccountTab(undefined)),
}

/** `/account`: one instance; a tab switch is a search change. */
export const page = defineNativePage("Account", AccountPage, accountPageSpec)
