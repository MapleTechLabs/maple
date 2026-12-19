import { settingsTabLab } from "../settings-native-tabs"

// `/lab/settings-native-retention?item=<state>`: the Effect UI /settings page on its tab.

export const lab = settingsTabLab("retention", "/lab/settings-native-retention", [
	"retention",
	"retention-longer",
	"retention-member",
	"retention-own-warehouse",
])
