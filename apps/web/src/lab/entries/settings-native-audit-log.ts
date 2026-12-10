// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { settingsTabLab } from "../settings-native-tabs"

// `/lab/settings-native-audit-log?item=<state>`: the Effect UI /settings page on its tab.

export const lab = settingsTabLab("audit-log", "/lab/settings-native-audit-log", [
	"audit-log",
	"audit-log-expanded",
	"audit-log-empty",
	"audit-log-loading",
	"audit-log-failed",
])
