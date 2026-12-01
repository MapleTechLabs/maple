// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { Html } from "@effect/ui/html"
import { getSeverityColor, getSeverityInk } from "@maple/ui/lib/severity"
import { cn } from "@maple/ui/lib/utils"
import type { SeverityBadgeOptions } from "../../ui/logs/severity-badge"
import { severityLabel } from "../../ui/logs/log-row-view"
import { Badge } from "../Display"
import { styleText } from "../style-text"

// A log severity as a toned badge (Effect UI), as `../../ui/logs/severity-badge`: the severity in
// its own colour over a 10% wash of it.

export type { SeverityBadgeOptions } from "../../ui/logs/severity-badge"

export const SeverityBadge = <M>(h: Html.H<M>, options: SeverityBadgeOptions) => {
	const label = severityLabel(options.severity, options.severityNumber)
	const color = getSeverityColor(label)
	return Badge(h, {
		variant: "secondary",
		className: cn("font-mono text-3xs uppercase", options.className),
	})
		.attr(
			"style",
			styleText({
				color: getSeverityInk(label),
				"background-color": `color-mix(in oklch, ${color} 10%, transparent)`,
			}),
		)
		.children(label)
}
