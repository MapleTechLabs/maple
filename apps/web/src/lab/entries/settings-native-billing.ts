import { settingsTabLab } from "../settings-native-tabs"

// `/lab/settings-native-billing?item=<state>`: the Effect UI /settings page on its tab.

export const lab = settingsTabLab("billing", "/lab/settings-native-billing", [
	"billing",
	"billing-payer",
	"billing-member",
	"billing-trial",
])
