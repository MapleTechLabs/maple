import { Layer } from "effect"
import { AwsEventsRateLimiter } from "./services/cloud-security/AwsEventsRateLimiter"
import { CloudSecurityEventsService } from "./services/cloud-security/CloudSecurityEventsService"
import { CloudSecurityReadService } from "./services/cloud-security/CloudSecurityReadService"
import { GcpSecurityEventsService } from "./services/cloud-security/GcpSecurityEventsService"
import { ComplianceService } from "./services/compliance/ComplianceService"
import { DependencyScanReader, DependencyScanService } from "./services/dependency-scan/DependencyScanService"
import { DeviceSecurityService } from "./services/device-security/DeviceSecurityService"
import { FleetConnectionService } from "./services/device-security/FleetConnectionService"
import { RepoScanService } from "./services/repo-scan/RepoScanService"
import { RuntimeAdvisoryCatalog } from "./services/security/RuntimeAdvisoryCatalog"
import { RuntimeReleaseCatalog } from "./services/security/RuntimeReleaseCatalog"
import { SecurityFindingTicketService } from "./services/security/SecurityFindingTicketService"
import { SecurityFindingsService } from "./services/security/SecurityFindingsService"
import { SecurityProductAccess } from "./services/security/SecurityProductAccess"
import { SecurityAuditAccess } from "./services/security-audit/SecurityAuditAccess"

/** Security findings, cloud security, device security, compliance, and scanning services. */
export const SecurityServicesLive = Layer.mergeAll(
	RuntimeReleaseCatalog.layer,
	RuntimeAdvisoryCatalog.layer,
	DependencyScanService.layer,
	RepoScanService.layer.pipe(Layer.provide(SecurityProductAccess.layer)),
	SecurityFindingsService.layer.pipe(Layer.provide(DependencyScanReader.layer)),
	SecurityFindingTicketService.layer,
	CloudSecurityReadService.layer,
	CloudSecurityEventsService.layer,
	AwsEventsRateLimiter.layer,
	GcpSecurityEventsService.layer,
	FleetConnectionService.layer,
	DeviceSecurityService.layer,
	ComplianceService.layer,
	SecurityAuditAccess.layer,
)
