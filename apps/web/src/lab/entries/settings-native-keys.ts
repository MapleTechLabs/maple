// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { settingsNativeLab } from "./settings-native"

// `/lab/settings-native-keys?item=<state>`: the Effect UI /settings page on its Keys tab.

export const lab = settingsNativeLab("keys", "/lab/settings-native-keys", [
	"keys",
	"keys-member",
	"keys-loading",
	"keys-failed",
	"keys-revoke",
	"keys-roll",
	"keys-create",
])
