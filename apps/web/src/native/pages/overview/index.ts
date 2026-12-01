// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { defineNativePage, type NativePageSpec } from "../../island"
import type { OverviewProps } from "./OperatorOverview"
import { OverviewPage } from "./OverviewPage"
import { OverviewProps as OverviewPropsSchema } from "./OperatorOverview"

/** The island spec, shared with the shell labs, which mount the page on fixtures under it. */
export const overviewPageSpec: NativePageSpec<"Home", OverviewProps> = {
	routes: ["Home"],
	propsSchema: OverviewPropsSchema,
	props: (route, envelope) => ({ search: route.search, ...envelope }),
	breadcrumbs: [{ label: "Overview", isPageHeading: true }],
	// Back finds the page as it was left; it re-reads its clock and the open anomalies (`Revived`).
	isRevivable: true,
}

/** `/`: the Overview home page. One instance per org; search changes arrive as props. */
export const page = defineNativePage("Overview", OverviewPage, overviewPageSpec)
