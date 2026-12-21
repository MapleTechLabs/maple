import type { NativePageEntry } from "../pages"
import * as SecurityAuditLog from "../../pages/security/audit-log"
import * as SecurityCloud from "../../pages/security/cloud"
import * as SecurityCompliance from "../../pages/security/compliance"
import * as SecurityDependencies from "../../pages/security/dependencies"
import * as SecurityDetectionNew from "../../pages/security/detection-form"
import * as SecurityDetections from "../../pages/security/detections"
import * as SecurityDevices from "../../pages/security/devices"
import * as SecurityFinding from "../../pages/security/finding"
import * as SecurityFindings from "../../pages/security/findings"
import * as SecurityRepoScan from "../../pages/security/repo-scan"
import * as SecurityRun from "../../pages/security/run"
import * as SecurityTabs from "../../pages/security/tabs"
import * as SecurityTelemetry from "../../pages/security/telemetry"

export const entries: ReadonlyArray<NativePageEntry> = [
	SecurityTabs.page.native,
	SecurityTelemetry.page.native,
	SecurityCloud.page.native,
	SecurityDevices.page.native,
	SecurityFindings.page.native,
	SecurityCompliance.page.native,
	SecurityDependencies.page.native,
	SecurityRepoScan.secretsPage.native,
	SecurityRepoScan.iacPage.native,
	SecurityAuditLog.page.native,
	SecurityDetections.page.native,
	SecurityDetectionNew.page.native,
	SecurityRun.page.native,
	SecurityFinding.page.native,
]
