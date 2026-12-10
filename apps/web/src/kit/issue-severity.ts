import { IssueSeverity } from "@maple/domain/http"
import { Schema } from "effect"

// The severity badge's maps and marks.

export const SEVERITY_TONE = {
	critical: "bg-severity-fatal-a2 text-severity-fatal",
	high: "bg-severity-error-a2 text-severity-error",
	medium: "bg-severity-warn-a2 text-severity-warn",
	low: "bg-severity-debug-a2 text-severity-debug",
} satisfies Record<IssueSeverity, string>

export const SEVERITY_FILL = {
	critical: "bg-severity-fatal",
	high: "bg-severity-error",
	medium: "bg-severity-warn",
	low: "bg-severity-debug",
} satisfies Record<IssueSeverity, string>

export const SEVERITY_TOKEN = {
	critical: "--severity-fatal",
	high: "--severity-error",
	medium: "--severity-warn",
	low: "--severity-debug",
} satisfies Record<IssueSeverity, `--${string}`>

export const SEVERITY_TEXT = {
	critical: "text-severity-fatal",
	high: "text-severity-error",
	medium: "text-severity-warn",
	low: "text-severity-debug",
} satisfies Record<IssueSeverity, string>

export const SEVERITY_LABEL = {
	critical: "Critical",
	high: "High",
	medium: "Medium",
	low: "Low",
} satisfies Record<IssueSeverity, string>

export { SEVERITY_ORDER, severityRank } from "@maple/web-data/investigations/display"

/** Whether free text (a select value, a URL param) names a severity. */
export const isIssueSeverity = Schema.is(IssueSeverity)
