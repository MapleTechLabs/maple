import { defineShellLab } from "../shell-lab"
import { breadcrumbs, Flags, flags, init, Message, Model, update, view } from "../agent-session-scores-lab"

// `/lab/agent-session-scores`: a session's Scores group over the evals fixture.

export const lab = defineShellLab("Agent session scores", {
	Model,
	Message,
	Flags,
	flags,
	init,
	update,
	view,
	currentPath: "/lab/agent-session-scores",
	breadcrumbs,
})
