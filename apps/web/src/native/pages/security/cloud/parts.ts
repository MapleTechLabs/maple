// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** Small pieces both Cloud screens draw (Effect UI), as `page/security/cloud/parts`. */
import type { CloudFindingSeverity } from "@maple/domain/cloud-security"
import type { Html } from "@effect/ui/html"
import { SecuritySeverityBadge } from "../Parts"

const AS_SECURITY_SEVERITY = {
	critical: "critical",
	high: "high",
	medium: "medium",
	low: "low",
	info: "informational",
} as const satisfies Record<CloudFindingSeverity, string>

/** A cloud finding's severity in the Security hub's badge. */
export const CloudSeverityBadge = <M>(h: Html.H<M>, severity: CloudFindingSeverity) =>
	SecuritySeverityBadge(h, AS_SECURITY_SEVERITY[severity])
