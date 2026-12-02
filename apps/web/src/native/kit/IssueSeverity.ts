// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { IssueSeverity } from "@maple/domain/http"
import type { Html } from "@effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import { Badge } from "@maple/views/kit/Display"
import { SEVERITY_LABEL, SEVERITY_TONE } from "../../page/kit/issue-severity"

// An issue's severity badge (Effect UI), as `page/kit/issue-severity`'s `severityBadge`.

const SEVERITY_BADGE_VARIANT = {
	critical: "crit",
	high: "crit",
	medium: "warn",
	low: "done",
} as const satisfies Record<IssueSeverity, "crit" | "warn" | "done">

/** Blank for "not set", so the lane keeps its width without a mark. */
export const SeverityBadge = <M>(h: Html.H<M>, severity: IssueSeverity | null, className?: string) =>
	severity === null
		? h.span.attrs({ class: cn("inline-flex h-5", className), title: "Severity not set" })
		: Badge(h, {
				variant: SEVERITY_BADGE_VARIANT[severity],
				// Critical is the fatal tone, which has no badge variant: recolour the crit chip.
				className: cn(severity === "critical" ? SEVERITY_TONE.critical : undefined, className),
			}).children(SEVERITY_LABEL[severity])
