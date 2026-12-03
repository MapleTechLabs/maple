// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { defineNativePage, type NativePageSpec } from "../../../island"
import { IncidentPage, IncidentProps } from "./IncidentPage"

/** The island spec, shared with the shell lab, which mounts the page on fixtures under it. */
export const incidentPageSpec: NativePageSpec<"AlertIncident", IncidentProps> = {
	routes: ["AlertIncident"],
	// One instance per incident.
	key: (route) => route.incidentId,
	propsSchema: IncidentProps,
	props: (route, envelope) => ({ incidentId: route.incidentId, ...envelope }),
	breadcrumbs: [{ label: "Alerts", href: "/alerts" }, { label: "Loading…" }],
}

/** `/alerts/incidents/$incidentId`. */
export const page = defineNativePage("AlertIncident", IncidentPage, incidentPageSpec)
