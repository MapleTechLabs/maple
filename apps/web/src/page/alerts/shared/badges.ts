import type { AlertSeverity } from "@maple/domain/http"
import type { Tone } from "@maple/ui/lib/tone"
import type { Html, HtmlBuilder } from "foldkit/html"
import { badge } from "@maple/views/ui/display"
import { statusLabel } from "@maple/views/ui/status-label"

const TONE_BY_SEVERITY = new Map<AlertSeverity, "warn" | "crit">([
	["warning", "warn"],
	["critical", "crit"],
])
export const ALERT_SEVERITY_LABEL = {
	warning: "Warning",
	critical: "Critical",
} as const satisfies Record<AlertSeverity, string>

export const severityBadge = <M>(h: HtmlBuilder<M>, severity: AlertSeverity, className?: string): Html => {
	const tone = TONE_BY_SEVERITY.get(severity) ?? "warn"
	return badge(h, { variant: tone, className }, [ALERT_SEVERITY_LABEL[severity]])
}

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

const STATUS_TONE = new Map<AlertStatusState, { tone: Tone; strong?: boolean; label: string }>([
	["firing", { tone: "crit", strong: true, label: "Firing" }],
	["ok", { tone: "ok", label: "OK" }],
	["disabled", { tone: "neutral", label: "Disabled" }],
	["resolved", { tone: "done", label: "Resolved" }],
	["pending", { tone: "warn", label: "Pending" }],
	["error", { tone: "crit", strong: true, label: "Error" }],
	["stale", { tone: "warn", label: "Stale" }],
	["no-data", { tone: "neutral", label: "No data" }],
	["held", { tone: "warn", label: "Waiting on data" }],
])

export const alertStatusBadge = <M>(
	h: HtmlBuilder<M>,
	state: AlertStatusState,
	options: Readonly<{ label?: string; className?: string }> = {},
): Html => {
	const meta = STATUS_TONE.get(state) ?? { tone: "neutral", label: state }
	return statusLabel(
		h,
		{
			tone: meta.tone,
			...(meta.strong !== undefined && { strong: meta.strong }),
			className: options.className,
		},
		options.label ?? meta.label,
	)
}
