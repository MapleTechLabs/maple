import type { V2Investigation } from "@maple/domain/http/v2"
import type { InvestigationSummary, SignalState } from "./error-signal"
import { tooltipTrigger } from "@maple/views/ui/tooltip-host"
import { cn } from "@maple/ui/lib/utils"
import type { Html, HtmlBuilder } from "foldkit/html"
import { statusDot } from "@maple/views/ui/status-dot"
import { statusLabel } from "@maple/views/ui/status-label"
import { textLink } from "@maple/views/ui/text-link"
import { INVESTIGATION_STATUS } from "../../kit/investigation-status"
import { WORKFLOW_LABEL, workflowRingIcon } from "../../kit/issue-workflow"
import { typography } from "@maple/views/ui/typography"

/** What each investigation state means, for the chip's tooltip. */
export const INVESTIGATION_DESCRIPTION = {
	investigating: "Maple's agent is looking into this error now.",
	diagnosed: "Maple's agent found a likely root cause.",
	inconclusive: "Maple's agent looked into this error but couldn't pin down a cause.",
	failed: "The investigation stopped before it reached an answer.",
	resolved: "The investigation is closed.",
} satisfies Record<V2Investigation["status"], string>

/** "Investigating" / "Diagnosed". A button inside the row's link; it opens the investigation. */
export const investigationChip = <M>(
	h: HtmlBuilder<M>,
	investigation: InvestigationSummary,
	options: Readonly<{
		withConfidence?: boolean | undefined
		compact?: boolean
		className?: string | undefined
		onOpen: M
	}>,
): Html => {
	const look = INVESTIGATION_STATUS[investigation.status]
	const label = look.label
	const withConfidence = options.withConfidence ?? true
	const shownConfidence =
		withConfidence && investigation.confidence && investigation.status === "diagnosed"
			? investigation.confidence
			: null
	return textLink(
		h,
		{
			tone: "muted",
			onClick: options.onOpen,
			clickOptions: { defaultAction: "Prevent", propagation: "Stop" },
			weight: "medium",
			size: "2xs",
			className: cn(
				"max-w-full gap-1.5 rounded-sm whitespace-nowrap focus-visible:rounded-sm",
				options.className,
			),
			attributes: [
				// The label can be hidden (compact), so the button is named here.
				h.AriaLabel(
					`Open investigation: ${label}${shownConfidence === null ? "" : `, ${shownConfidence} confidence`}`,
				),
				...tooltipTrigger(h, `${INVESTIGATION_DESCRIPTION[investigation.status]} Click to open it.`, {
					title: investigation.confidence
						? `${label} · ${investigation.confidence} confidence`
						: label,
					icon: look.icon,
					tone: look.tone,
				}),
			],
		},
		[
			statusDot(h, { tone: look.tone }),
			h.span([h.Class(cn("truncate", options.compact === true && "hidden @5xl/page:inline"))], [label]),
			...(shownConfidence !== null ? [typography(h, { tone: "subtle" }, ["· ", shownConfidence])] : []),
		],
	)
}

/** The issue header's one status slot: open incident, then investigation, then workflow state. */
export const signalStateChip = <M>(
	h: HtmlBuilder<M>,
	state: SignalState,
	options: Readonly<{ withConfidence?: boolean; className?: string; onOpenInvestigation: M }>,
): Html => {
	if (state.kind === "incident") {
		return statusLabel(
			h,
			{
				tone: "crit",
				strong: true,
				size: "2xs",
				className: options.className,
				attributes: [h.Title("An incident is open for this error")],
			},
			"Open incident",
		)
	}
	if (state.kind === "investigation") {
		return investigationChip(
			h,
			{ id: state.investigationId, status: state.status, confidence: state.confidence },
			{
				withConfidence: options.withConfidence,
				className: options.className,
				onOpen: options.onOpenInvestigation,
			},
		)
	}
	return h.span(
		[
			h.Class(
				cn(
					"inline-flex max-w-full items-center gap-1.5 text-2xs whitespace-nowrap text-muted-foreground",
					options.className,
				),
			),
			h.Title(`Workflow state: ${WORKFLOW_LABEL[state.state]}`),
		],
		[
			workflowRingIcon(h, state.state, 12),
			typography(h, { truncate: true }, [WORKFLOW_LABEL[state.state]]),
		],
	)
}
