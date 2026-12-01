// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { defineNativePage, type NativePageSpec } from "../../island"
import { alertsHref } from "../../../page/kit/alert-links"
import { AnomalyPage, AnomalyProps } from "./AnomalyPage"

/** The island spec, shared with the shell lab, which mounts the page on fixtures under it. */
export const anomalyPageSpec: NativePageSpec<"Anomaly", typeof AnomalyProps.Type> = {
	routes: ["Anomaly"],
	key: (route) => route.incidentId,
	propsSchema: AnomalyProps,
	props: (route, envelope) => ({ incidentId: route.incidentId, ...envelope }),
	breadcrumbs: [
		{ label: "Alerts", href: alertsHref({}) },
		{ label: "Anomalies", href: alertsHref({ signal: "anomaly", anomalyStatus: "all" }) },
		{ label: "Loading…" },
	],
}

/** `/anomalies/$incidentId`: one instance per incident. */
export const page = defineNativePage("Anomaly", AnomalyPage, anomalyPageSpec)
