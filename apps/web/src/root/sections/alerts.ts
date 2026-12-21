import type { NativePageEntry } from "../pages"
import * as AlertsEscalationChain from "../../pages/alerts/escalation-chain"
import * as AlertsHub from "../../pages/alerts/hub"
import * as AlertIncident from "../../pages/alerts/incident"
import * as AlertRule from "../../pages/alerts/rule"
import * as AlertEditor from "../../pages/alerts/rule-editor"
import * as AlertsSchedule from "../../pages/alerts/schedule"
import * as AlertsScheduleNew from "../../pages/alerts/schedule-form"
import * as AlertsSlo from "../../pages/alerts/slo"
import * as AlertsSloNew from "../../pages/alerts/slo-form"
import * as SmartAlerts from "../../pages/alerts/smart"
import * as AlertsUptimeNew from "../../pages/alerts/uptime-form"
import * as AlertsUptimeMonitor from "../../pages/alerts/uptime-monitor"
import * as AnomalyDetail from "../../pages/anomalies"
import * as Recommendation from "../../pages/recommendations"

export const entries: ReadonlyArray<NativePageEntry> = [
	AlertsHub.page.native,
	AlertIncident.page.native,
	AlertRule.page.native,
	AlertEditor.page.native,
	AlertsUptimeMonitor.page.native,
	AlertsUptimeNew.page.native,
	AlertsSlo.page.native,
	AlertsSloNew.page.native,
	AlertsSchedule.page.native,
	AlertsScheduleNew.page.native,
	AlertsEscalationChain.page.native,
	SmartAlerts.page.native,
	AnomalyDetail.page.native,
	Recommendation.page.native,
]
