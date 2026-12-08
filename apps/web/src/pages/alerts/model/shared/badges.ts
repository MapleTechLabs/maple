import type { AlertSeverity } from "@maple/domain/http"

export const ALERT_SEVERITY_LABEL = {
	warning: "Warning",
	critical: "Critical",
} as const satisfies Record<AlertSeverity, string>

export type AlertStatusState =
	| "firing"
	| "ok"
	| "disabled"
	| "resolved"
	| "pending"
	| "error"
	| "stale"
	| "no-data"
	| "held"
