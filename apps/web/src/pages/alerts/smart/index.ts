// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { defineNativePage, type NativePageSpec } from "../../../island"
import { preloadQuery } from "../../../queries/define"
import {
	GetSmartAlertsShadow,
	ListSmartAlertsDecisionsPage,
	ReadSmartAlertsSettings,
} from "../../../queries/smart-alerts"
import { SMART_ALERTS_BREADCRUMBS, SmartAlertsPage, SmartAlertsProps } from "./SmartAlertsPage"

/** The island spec, shared with the shell lab, which mounts the page on fixtures under it. */
export const smartAlertsPageSpec: NativePageSpec<"SmartAlerts", SmartAlertsProps> = {
	routes: ["SmartAlerts"],
	propsSchema: SmartAlertsProps,
	props: (route, envelope) => ({ search: route.search, ...envelope }),
	breadcrumbs: SMART_ALERTS_BREADCRUMBS,
	// The status, the destinations it sends to and page one of the filter the URL names.
	preload: (route, { context }) => [
		preloadQuery(GetSmartAlertsShadow, { orgId: context.orgId }),
		preloadQuery(ReadSmartAlertsSettings, { orgId: context.orgId }),
		preloadQuery(ListSmartAlertsDecisionsPage, {
			orgId: context.orgId,
			decision: route.search.decision ?? null,
			cursor: null,
		}),
	],
}

/** `/alerts/smart`: one instance; a filter change arrives as props. */
export const page = defineNativePage("SmartAlerts", SmartAlertsPage, smartAlertsPageSpec)
