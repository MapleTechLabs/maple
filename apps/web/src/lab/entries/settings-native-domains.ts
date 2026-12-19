import { settingsNativeLab } from "./settings-native"

// `/lab/settings-native-domains?item=<state>`: the Effect UI /settings page on its Domains tab.

export const lab = settingsNativeLab("domains", "/lab/settings-native-domains", [
	"domains",
	"domains-empty",
	"domains-verify",
])
