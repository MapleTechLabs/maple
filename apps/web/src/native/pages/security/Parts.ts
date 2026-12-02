// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** Marks and states the Security Center's pages share (Effect UI), as `page/security/kit/parts`. */
import type { AdvisorySeverity } from "@maple/domain/runtime-advisories"
import type { SecurityAuditSeverity } from "@maple/domain/security-audit"
import type { Html } from "@effect/ui/html"
import { Badge } from "@maple/views/kit/Display"
import { cn } from "@maple/ui/lib/utils"
import { VStack } from "@maple/views/kit/Stack"
import { Array as Arr } from "effect"
import { issueSeverityOf, SECURITY_SEVERITY_LABEL } from "../../../page/security/kit/format"
import { SeverityBadge } from "../../kit/IssueSeverity"

/** A still loading block: the skeleton's surface without its sweep. */
export const Placeholder = <M>(h: Html.H<M>, className: string) =>
	h.div.attrs({ "aria-hidden": "true", class: cn("rounded-sm bg-muted", className) })

export const PlaceholderRows = <M>(h: Html.H<M>, rows: number, className = "h-10") =>
	VStack(h, { gap: "2", className: "p-4" })
		.attrs({ "aria-busy": "true", "aria-label": "Loading" })
		.children(Arr.makeBy(rows, () => Placeholder(h, cn("w-full", className))))

/** The errors kit's severity badge, so "High" is one colour everywhere; informational stays a quiet "Info" chip. */
export const SecuritySeverityBadge = <M>(
	h: Html.H<M>,
	severity: SecurityAuditSeverity,
	className?: string,
) => {
	const level = issueSeverityOf(severity)
	return level === null
		? Badge(h, { variant: "muted", className }).children(SECURITY_SEVERITY_LABEL[severity])
		: SeverityBadge(h, level, className)
}

/** An advisory's severity in the same badge; one with no score reads as "Unrated". */
export const AdvisorySeverityBadge = <M>(h: Html.H<M>, severity: AdvisorySeverity, className?: string) =>
	severity === "unknown"
		? Badge(h, { variant: "muted", className }).children("Unrated")
		: SecuritySeverityBadge(h, severity, className)
