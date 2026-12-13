// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { trunc } from "@maple/math"
import type { IssueSeverity } from "@maple/domain/http"
import type { Html } from "effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import { Badge } from "@maple/views/kit/Display"
import { StatusLabel } from "@maple/views/kit/StatusLabel"
import { Typography } from "@maple/views/kit/Typography"
import { Number as Num, Array as Arr } from "effect"
import type { SignalState } from "../pages/errors/model/kit/error-signal"
import { SEVERITY_LABEL, SEVERITY_TONE } from "./issue-severity"
import { WORKFLOW_LABEL } from "./issue-workflow"
import { InvestigationChip } from "./IssueTriage"
import { WorkflowRingIcon } from "./WorkflowRing"

// An error issue's header and rail marks (Effect UI): the severity badge, as `page/kit/issue-severity`'s
// `severityBadge`; the priority bars, as `page/errors/kit/priority`; the header's state chip, as
// `page/errors/kit/state-chip`'s `signalStateChip`.

const SEVERITY_BADGE_VARIANT = {
	critical: "crit",
	high: "crit",
	medium: "warn",
	low: "done",
} as const satisfies Record<IssueSeverity, "crit" | "warn" | "done">

/** Blank for "not set", so the lane keeps its width without a mark. */
export const IssueSeverityBadge = <M>(h: Html.H<M>, severity: IssueSeverity | null, className?: string) =>
	severity === null
		? h.span.attrs({ class: cn("inline-flex h-5", className), title: "Severity not set" })
		: Badge(h, {
				variant: SEVERITY_BADGE_VARIANT[severity],
				// Critical is the fatal tone, which has no badge variant: recolour the crit chip.
				className: cn(severity === "critical" ? SEVERITY_TONE.critical : undefined, className),
			}).children(SEVERITY_LABEL[severity])

export type PriorityLevel = 0 | 1 | 2 | 3 | 4

export const PRIORITY_LABEL = {
	0: "No priority",
	1: "Urgent",
	2: "High",
	3: "Medium",
	4: "Low",
} satisfies Record<PriorityLevel, string>

const LEVELS: ReadonlyArray<PriorityLevel> = [0, 1, 2, 3, 4]

export const clampPriority = (value: number): PriorityLevel =>
	Number.isFinite(value)
		? (LEVELS[Num.ReducerMin.combine(4, Num.ReducerMax.combine(0, trunc(value)))] ?? 0)
		: 0

const BARS = [
	{ x: 3, h: 7 },
	{ x: 10, h: 12 },
	{ x: 17, h: 17 },
]

/** Three dots for none, a filled square for urgent, else one to three bars. */
export const PriorityBarsIcon = <M>(h: Html.H<M>, level: PriorityLevel, size = 16) => {
	const svg = h.svg.attrs({
		xmlns: "http://www.w3.org/2000/svg",
		viewBox: "0 0 24 24",
		width: String(size),
		height: String(size),
		fill: "none",
		role: "img",
		"aria-label": PRIORITY_LABEL[level],
	})
	if (level === 0)
		return svg.children(
			Arr.map([4, 12, 20], (cx) =>
				h.circle.attrs({ cx: String(cx), cy: "12", r: "2", fill: "currentColor", opacity: "0.55" }),
			),
		)
	if (level === 1)
		return svg.children(
			h.rect.attrs({
				x: "2",
				y: "2",
				width: "20",
				height: "20",
				rx: "5",
				fill: "var(--priority-urgent)",
			}),
			h.rect.attrs({ x: "11", y: "6", width: "2", height: "8", rx: "1", fill: "white" }),
			h.rect.attrs({ x: "11", y: "16", width: "2", height: "2", rx: "1", fill: "white" }),
		)
	const filled = level === 2 ? 3 : level === 3 ? 2 : 1
	return svg.children(
		Arr.map(BARS, (bar, index) =>
			h.rect.attrs({
				x: String(bar.x),
				y: String(Num.subtract(20, bar.h)),
				width: "4",
				height: String(bar.h),
				rx: "1",
				fill: "currentColor",
				opacity: index < filled ? "1" : "0.2",
			}),
		),
	)
}

/** The issue header's one status slot: open incident, then investigation, then workflow state. */
export const SignalStateChip = <M>(
	h: Html.H<M>,
	state: SignalState,
	options: Readonly<{ withConfidence?: boolean; className?: string; onOpenInvestigation: M }>,
) => {
	if (state.kind === "incident")
		return StatusLabel(
			h,
			{ tone: "crit", strong: true, size: "2xs", className: options.className },
			"Open incident",
		).attr("title", "An incident is open for this error")
	if (state.kind === "investigation")
		return InvestigationChip(
			h,
			{ id: state.investigationId, status: state.status, confidence: state.confidence },
			{
				withConfidence: options.withConfidence,
				className: options.className,
				onOpen: options.onOpenInvestigation,
			},
		)
	return h.span
		.attrs({
			class: cn(
				"inline-flex max-w-full items-center gap-1.5 text-2xs whitespace-nowrap text-muted-foreground",
				options.className,
			),
			title: `Workflow state: ${WORKFLOW_LABEL[state.state]}`,
		})
		.children(
			WorkflowRingIcon(h, state.state, 12),
			Typography(h, { truncate: true }).children(WORKFLOW_LABEL[state.state]),
		)
}
