import type { WorkflowState } from "@maple/domain/http"
import { Icon } from "@maple/views/kit/Icon"
import type { Html } from "effect/ui/html"
import { WORKFLOW_COLOR, WORKFLOW_ICON, WORKFLOW_LABEL } from "./issue-workflow"

/** An issue's workflow state as its glyph; 12px puts the 24-unit pixel grid on whole pixels. */
export const WorkflowStateIcon = <M>(h: Html.H<M>, state: WorkflowState, size = 12, className?: string) =>
	Icon(h, WORKFLOW_ICON[state], {
		size,
		className,
		style: { color: WORKFLOW_COLOR[state] },
		removedAttributes: ["aria-hidden"],
	}).attrs({ role: "img", "aria-label": WORKFLOW_LABEL[state] })
