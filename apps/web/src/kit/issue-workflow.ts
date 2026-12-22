import type { WorkflowState } from "@maple/domain/http"
import { TONE_COLOR } from "@maple/ui/lib/tone"
import type { IconName } from "@maple/views/kit/icons.generated"

// An error issue's workflow state: its label, colour and glyph.

export const WORKFLOW_LABEL = {
	triage: "Triage",
	regressed: "Regressed",
	todo: "Todo",
	in_progress: "In progress",
	in_review: "In review",
	verifying: "Verifying",
	done: "Done",
	cancelled: "Cancelled",
	wontfix: "Won't fix",
} satisfies Record<WorkflowState, string>

export const WORKFLOW_COLOR = {
	triage: "var(--workflow-triage)",
	regressed: TONE_COLOR.crit,
	todo: "var(--workflow-todo)",
	in_progress: "var(--workflow-in-progress)",
	in_review: "var(--workflow-in-review)",
	verifying: "var(--workflow-verifying)",
	done: TONE_COLOR.done,
	cancelled: "var(--workflow-cancelled)",
	wontfix: "var(--workflow-wontfix)",
} satisfies Record<WorkflowState, string>

/** One pixel glyph per state, each its own shape so a state reads without its colour. */
export const WORKFLOW_ICON = {
	triage: "CircleInfoIcon",
	regressed: "ArrowRotateAnticlockwiseIcon",
	todo: "UnorderedListIcon",
	in_progress: "ClockHalfDottedIcon",
	in_review: "EyeIcon",
	verifying: "MagnifierCheckIcon",
	done: "CheckIcon",
	cancelled: "XmarkIcon",
	wontfix: "SquareMinusIcon",
} satisfies Record<WorkflowState, IconName>
