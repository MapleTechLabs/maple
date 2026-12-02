// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { settingsTabLab } from "../settings-native-tabs"

// `/lab/settings-native-sso?item=<state>`: the Effect UI /settings page on its tab.

export const lab = settingsTabLab("sso", "/lab/settings-native-sso", [
	"sso",
	"sso-not-entitled",
	"sso-empty",
	"sso-pending",
	"sso-oidc",
	"sso-member",
	"sso-enforce",
	"sso-token",
])
