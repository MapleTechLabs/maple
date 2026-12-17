// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { AlertSeverity, IssueSeverity } from "@maple/domain/http"
import { TONE_FILL, type Tone } from "@maple/ui/lib/tone"
import { cn } from "@maple/ui/lib/utils"
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { Badge } from "@maple/views/kit/Display"
import { Icon } from "@maple/views/kit/Icon"
import { InfoHint } from "@maple/views/kit/InfoHint"
import { Meter } from "@maple/views/kit/Meter"
import { StatusLabel } from "@maple/views/kit/StatusLabel"
import { HStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import type { TypographyTone } from "@maple/views/kit/typography.helpers"
import { Number as Num, Array as Arr } from "effect"
import { ALERT_SEVERITY_LABEL, type AlertStatusState } from "../pages/alerts/model/shared/badges"
import type { AlertIncidentRow } from "@maple/web-data/collections/alerts"
import { Option } from "effect"
import {
	budgetTone,
	formatBudget,
	NO_DATA_HINT,
	openBudgetIncident,
	openBurnIncident,
	type Slo,
} from "../pages/alerts/model/shared/slo-derive"
import { SEVERITY_LABEL, SEVERITY_TEXT } from "./issue-severity"
import { displayStatus, STATUS_TONE, statusLabel, type UptimeMonitor } from "./uptime/derive"

// The alert, SLO, error and uptime marks (Effect UI), as `page/alerts/shared/badges` and
// `slo-view`, `page/kit/issue-severity` and `page/kit/uptime/view`.

/** An alert's severity as a tinted chip. */
export const AlertSeverityBadge = <M>(h: Html.H<M>, severity: AlertSeverity, className?: string) =>
	Badge(h, { variant: severity === "critical" ? "crit" : "warn", className }).children(
		ALERT_SEVERITY_LABEL[severity],
	)

const ALERT_STATUS = new Map<AlertStatusState, { tone: Tone; strong?: boolean; label: string }>([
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

/** A rule's or an incident's state as a dot and a label (firing, OK, held...). */
export const AlertStatusBadge = <M>(
	h: Html.H<M>,
	state: AlertStatusState,
	options: Readonly<{ label?: string | undefined; className?: string | undefined }> = {},
) => {
	const meta = ALERT_STATUS.get(state) ?? { tone: "neutral" as const, label: state }
	return StatusLabel(
		h,
		{
			tone: meta.tone,
			...Option.match(Option.fromUndefinedOr(meta.strong), {
				onNone: () => undefined,
				onSome: (strong) => ({ strong }),
			}),
			className: options.className,
		},
		options.label ?? meta.label,
	)
}

/** "No data" with its hint, where a figure would be: the SLO's window counted no events. */
export const SloNoDataLabel = <M>(h: Html.H<M>, className?: string) =>
	HStack(h, { gap: "1.5", className }).children(
		Typography(h, { size: "xs", tone: "muted" }).children("No data"),
		InfoHint(h, NO_DATA_HINT),
	)

/** The typography tone of a severity tone: red and amber, anything else the default ink. */
export const toneText = (tone: Tone): TypographyTone | undefined =>
	tone === "crit" ? "error" : tone === "warn" ? "warning" : undefined

/** Budget left as a short bar and its percent; `null` reads "No data", never a full bar. */
export const BudgetBar = <M>(
	h: Html.H<M>,
	budget: number | null,
	options: Readonly<{ className?: string; tone?: Tone }> = {},
) => {
	const { className } = options
	if (budget === null) return SloNoDataLabel(h, className)
	const tone = options.tone ?? budgetTone(budget)
	return HStack(h, { gap: "2", className }).children(
		Meter(h, {
			value: Num.ReducerMax.combine(0, Num.ReducerMin.combine(1, budget)),
			tone,
			minVisible: 0,
			label: `${formatBudget(budget)} of the error budget left`,
			className: "w-16 shrink-0",
		}),
		Typography(h, { size: "xs", numeric: true, tone: toneText(tone) }).children(formatBudget(budget)),
	)
}

const SEVERITY_BARS = ["M3 16V18", "M11 12V18", "M19 6V18"]
const UNSET_BLOCKS = ["M3 12H3.01", "M11 12H11.01", "M19 12H19.01"]

/** An error issue's severity: three blocks for unset, one to three bars, the pixel triangle for critical. */
export const IssueSeverityIcon = <M>(
	h: Html.H<M>,
	severity: IssueSeverity | null,
	size = 16,
	className?: string,
) => {
	const label = severity === null ? "Severity not set" : SEVERITY_LABEL[severity]
	if (severity === "critical")
		return Icon(h, "PixelTriangleWarningIcon", {
			size,
			className: cn(SEVERITY_TEXT[severity], className),
			removedAttributes: ["aria-hidden"],
		}).attrs({ role: "img", "aria-label": label })
	const svg = (tone: string, paths: ReadonlyArray<View.Content<M>>) =>
		h.svg
			.attrs({
				xmlns: "http://www.w3.org/2000/svg",
				viewBox: "0 0 24 24",
				width: String(size),
				height: String(size),
				fill: "none",
				stroke: "currentColor",
				"stroke-width": "4",
				"stroke-linecap": "square",
				role: "img",
				"aria-label": label,
				class: cn(tone, className),
			})
			.children(paths)
	if (severity === null)
		return svg(
			"text-muted-foreground",
			Arr.map(UNSET_BLOCKS, (d) => h.path.attr("d", d)),
		)
	const filled = severity === "high" ? 3 : severity === "medium" ? 2 : 1
	return svg(
		SEVERITY_TEXT[severity],
		Arr.map(SEVERITY_BARS, (d, index) => h.path.attrs({ d, opacity: index < filled ? "1" : "0.25" })),
	)
}

/** A monitor's status badge, sentence case ("Down 6m", "Paused"). */
export const UptimeStatusChip = <M>(h: Html.H<M>, monitor: UptimeMonitor, nowMs: number) => {
	const tone = STATUS_TONE[displayStatus(monitor)]
	return Badge(h, { variant: tone === "neutral" ? "muted" : tone }).children(statusLabel(monitor, nowMs))
}

/** The small square leading a monitor row; static, never animated. */
export const UptimeStatusSquare = <M>(h: Html.H<M>, monitor: UptimeMonitor) =>
	h.span.attrs({
		"aria-hidden": "true",
		class: cn("inline-block size-2 shrink-0 rounded-xs", TONE_FILL[STATUS_TONE[displayStatus(monitor)]]),
	})

/**
 * "Incident open" while a burn incident is, "Budget spent" while only the budget one is, else
 * whether alerting is on; as `page/alerts/shared/slo-view`'s `alertingState`.
 */
export const SloAlertingState = <M>(
	h: Html.H<M>,
	slo: Pick<Slo, "alert_rule_id" | "alerting">,
	incidents: ReadonlyArray<AlertIncidentRow>,
) =>
	Option.isSome(openBurnIncident(slo, incidents))
		? AlertStatusBadge(h, "firing", { label: "Incident open" })
		: Option.isSome(openBudgetIncident(slo, incidents))
			? AlertStatusBadge(h, "pending", { label: "Budget spent" })
			: slo.alerting.enabled
				? AlertStatusBadge(h, "ok", { label: "Alerting on" })
				: AlertStatusBadge(h, "disabled", { label: "Alerting off" })
