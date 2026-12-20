import { Layer } from "effect"
import { IntegrationSecurityLifecycle } from "@maple/backend-integrations/integration-lifecycle-hooks"
import { clearAwsSecurity, clearGcpSecurity } from "./CloudSecurityStore"

export const IntegrationSecurityLifecycleLive = Layer.succeed(IntegrationSecurityLifecycle, {
	clearAwsSecurity: (db, orgId, connectionId, keepAudit) =>
		clearAwsSecurity(db, orgId, connectionId, keepAudit),
	clearGcpSecurity: (db, orgId, connectorId) => clearGcpSecurity(db, orgId, connectorId),
})
