// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { defineNativePage, type NativePageSpec } from "../../../island"
import { type AppPreload, preloadQuery } from "../../../queries/define"
import { ListInvestigationsPage, ReadTriageBudget } from "../../../queries/investigations"
import { ReadSessionGrants } from "../../../queries/session-grants"
import { ReadSignalPresence } from "../../../queries/users"
import { InvestigationsListPage, ListProps } from "./ListPage"

/** The island spec, shared with the shell lab, which mounts the page on fixtures under it. */
export const investigationsListPageSpec: NativePageSpec<"Investigations", typeof ListProps.Type> = {
	routes: ["Investigations"],
	propsSchema: ListProps,
	props: (route, envelope) => ({ search: route.search, ...envelope }),
	breadcrumbs: [{ label: "Investigations", isPageHeading: true }],
	// Page one, the triage budget and presence; the grants gate the actions.
	preload: (_route, { context }): ReadonlyArray<AppPreload> => [
		preloadQuery(ListInvestigationsPage, { orgId: context.orgId, cursor: null }),
		preloadQuery(ReadTriageBudget, { orgId: context.orgId }),
		preloadQuery(ReadSignalPresence, { orgId: context.orgId }),
		...(context.requiresSession ? [preloadQuery(ReadSessionGrants, { orgId: context.orgId })] : []),
	],
}

/** `/investigations`: one instance; a search change arrives as props. */
export const page = defineNativePage("InvestigationsList", InvestigationsListPage, investigationsListPageSpec)
