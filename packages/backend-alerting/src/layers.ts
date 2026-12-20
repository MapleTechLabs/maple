import { Layer } from "effect"
import { OrganizationFeatureFlagsService } from "@maple/backend-core/org/OrganizationFeatureFlagsService"
import { AlertFlowBacktestService } from "./services/alerts/AlertFlowBacktestService"
import { AlertFlowsService } from "./services/alerts/AlertFlowsService"
import { AlertIncidentAckService } from "./services/alerts/AlertIncidentAckService"
import { AlertIncidentPagesService } from "./services/alerts/AlertIncidentPagesService"
import { AlertIncidentResolver } from "./services/alerts/AlertIncidentResolver"
import { AlertMaintenanceWindowsService } from "./services/alerts/AlertMaintenanceWindowsService"
import { AlertReadModelsService } from "./services/alerts/AlertReadModelsService"
import { AlertRulesService } from "./services/alerts/AlertRulesService"
import { AlertSilencesService } from "./services/alerts/AlertSilencesService"
import { AlertsService } from "./services/alerts/AlertsService"
import { AnomalyDetectionService } from "./services/alerts/AnomalyDetectionService"
import { AuditDetectionsService } from "./services/alerts/AuditDetectionsService"
import { EscalationChainsService } from "./services/alerts/EscalationChainsService"
import { OnCallSchedulesService } from "./services/alerts/OnCallSchedulesService"
import { SmartAlertsNotifier } from "./services/alerts/SmartAlertsNotifier"
import { SmartAlertsShadowService } from "./services/alerts/SmartAlertsShadowService"
import { SlosService } from "./services/slos/SlosService"
import { StatusPageCustomDomainsService } from "./services/status-pages/StatusPageCustomDomainsService"
import { StatusPagePublisher } from "./services/status-pages/StatusPagePublisher"
import { StatusPageSnapshotBuilder } from "./services/status-pages/StatusPageSnapshotBuilder"
import { StatusPagesService } from "./services/status-pages/StatusPagesService"
import { UptimeMonitorsService } from "./services/uptime/UptimeMonitorsService"

/** Alerting, escalation, on-call, anomaly detection, SLO, uptime, and status page services. */
export const AlertingServicesLive = Layer.mergeAll(
	AlertsService.layer,
	AlertReadModelsService.layer,
	AlertIncidentAckService.layer,
	AlertIncidentResolver.layer,
	AlertIncidentPagesService.layer,
	AlertRulesService.layer,
	AlertSilencesService.layer,
	AlertMaintenanceWindowsService.layer,
	EscalationChainsService.layer,
	AlertFlowsService.layer.pipe(Layer.provide(OrganizationFeatureFlagsService.layer)),
	AlertFlowBacktestService.layer.pipe(Layer.provide(OrganizationFeatureFlagsService.layer)),
	OnCallSchedulesService.layer,
	AnomalyDetectionService.layer,
	SmartAlertsShadowService.layer,
	SmartAlertsNotifier.layer.pipe(Layer.provide(SmartAlertsShadowService.layer)),
	AuditDetectionsService.layer,
	UptimeMonitorsService.layer,
	SlosService.layer,
	StatusPagesService.layer,
	StatusPageCustomDomainsService.layer,
	StatusPageSnapshotBuilder.layer,
	StatusPagePublisher.layer,
)
