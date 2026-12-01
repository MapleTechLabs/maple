// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { WorkflowState } from "@maple/domain/http"
import type { Html } from "@effect/ui/html"
import { WORKFLOW_LABEL, workflowRingMarks } from "../../page/kit/issue-workflow"
import { Array as Arr } from "effect"

// An issue's workflow state as a ring that fills as the work progresses (Effect UI), as
// `page/kit/issue-workflow`'s `workflowRingIcon`.

export const WorkflowRingIcon = <M>(h: Html.H<M>, state: WorkflowState, size = 14, className?: string) =>
	h.svg
		.attrs({
			xmlns: "http://www.w3.org/2000/svg",
			viewBox: "0 0 24 24",
			width: String(size),
			height: String(size),
			class: className,
			fill: "none",
			role: "img",
			"aria-label": WORKFLOW_LABEL[state],
		})
		.children(
			Arr.map(workflowRingMarks(state), (mark) =>
				(mark.tag === "circle" ? h.circle : h.path).attrs(mark.attributes),
			),
		)
