import { settingsTabLab } from "../settings-native-tabs"

// `/lab/settings-native-agent-feedback?item=<state>`: the Effect UI /settings page on its tab.

export const lab = settingsTabLab("agent-feedback", "/lab/settings-native-agent-feedback", [
	"agent-feedback",
	"agent-feedback-expanded",
	"agent-feedback-done",
	"agent-feedback-empty",
	"agent-feedback-filtered",
	"agent-feedback-loading",
	"agent-feedback-failed",
])
