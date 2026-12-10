// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { settingsNativeLab } from "./settings-native"

// `/lab/settings-native-members?item=<state>`: the Effect UI /settings page on its Members tab.

export const lab = settingsNativeLab("members", "/lab/settings-native-members", [
	"members",
	"members-member",
	"members-confirm",
	"members-invite",
])
