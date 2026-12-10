// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { defineNativePage, type NativePageSpec } from "../../../island"
import { breadcrumbsOf } from "../sources"
import type { Tab } from "./messages"
import { TabsPage, TabsProps } from "./TabsPage"
import { preloadQuery } from "../../../queries/define"
import { ListSecurityTargets } from "../../../queries/security-code"
import { ListSecurityRuns } from "../../../queries/security-code"
import { GetSecuritySettings } from "../../../queries/security-code"

type TabsRoute = "SecurityCode" | "SecurityCodeFindings" | "SecurityCodeRuns"

const tabOf = (tag: TabsRoute): Tab =>
	tag === "SecurityCode" ? "overview" : tag === "SecurityCodeFindings" ? "findings" : "runs"

/** The island spec, shared with the shell lab, which mounts the page on fixtures under it. */
export const tabsPageSpec: NativePageSpec<TabsRoute, typeof TabsProps.Type> = {
	routes: ["SecurityCode", "SecurityCodeFindings", "SecurityCodeRuns"],
	// One instance per org across the three tabs: a tab change keeps what the last one read.
	key: () => "security",
	propsSchema: TabsProps,
	props: (route, envelope) => ({
		tab: tabOf(route._tag),
		findingsSearch: route._tag === "SecurityCodeFindings" ? route.search : {},
		runsSearch: route._tag === "SecurityCodeRuns" ? route.search : {},
		...envelope,
	}),
	breadcrumbs: breadcrumbsOf("code"),
	// A rail or tab link warms the targets, runs and settings every tab reads first.
	preload: (_route, envelope) =>
		envelope.context.hasSecurityAudit
			? [
					preloadQuery(ListSecurityTargets, { orgId: envelope.context.orgId }),
					preloadQuery(ListSecurityRuns, { orgId: envelope.context.orgId }),
					preloadQuery(GetSecuritySettings, { orgId: envelope.context.orgId }),
				]
			: [],
}

/** `/security/code` and its Findings and Runs tabs, in the Security frame. */
export const page = defineNativePage("Security", TabsPage, tabsPageSpec)
