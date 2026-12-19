import { settingsTabLab } from "../settings-native-tabs"

// `/lab/settings-native-data-platform?item=<state>`: the Effect UI /settings page on its tab.

export const lab = settingsTabLab("data-platform", "/lab/settings-native-data-platform", [
	"data-platform",
	"data-platform-empty",
])
