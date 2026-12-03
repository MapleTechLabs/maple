// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { settingsTabLab } from "../settings-native-tabs"

// `/lab/settings-native-automation?item=<state>`: the Effect UI /settings page on its tab.

export const lab = settingsTabLab("automation", "/lab/settings-native-automation", [
	"automation",
	"automation-member",
	"automation-no-rules",
	"automation-loading",
])
