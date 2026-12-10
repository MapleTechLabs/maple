import { type V2GcpConnector } from "@maple/domain/http/v2"
import { GcpFlags } from "./gcp-configure-schema"

export const CONFIGURE_DIALOG_ID = "gcp-configure"

export const flagsOf = (connector: V2GcpConnector): GcpFlags => ({
	logs_enabled: connector.logs_enabled,
	metrics_enabled: connector.metrics_enabled,
	security_enabled: connector.security_enabled,
})
