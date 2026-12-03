// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { AppRoute } from "../../route"
import { OverviewBanners } from "../anomaly-alerts-lab"
import { labShellPage } from "../native-lab"
import { nativeShellLab } from "../native-shell-lab"

// `/lab/anomaly-alerts`: the Overview's alert banner with open anomalies; the Inbox's Anomalies view
// is in `/lab/alerts-hub`.

export const lab = nativeShellLab("Anomaly alerts", {
	path: "/lab/anomaly-alerts",
	items: ["all"],
	route: AppRoute.NotFound({ path: "/lab/anomaly-alerts" }),
	orgId: "org_lab_anomaly_alerts",
	stateBar: false,
	page: () => labShellPage("LabAnomalyAlerts", OverviewBanners, {}, [{ label: "Anomaly alerts" }]),
})
