import { settingsTabLab } from "../settings-native-tabs"

// `/lab/settings-native-migrations?item=<state>`: the Effect UI /settings page on its Migrations tab.

export const lab = settingsTabLab("migrations", "/lab/settings-native-migrations", [
	"migrations",
	"migrations-empty",
	"migrations-loading",
	"migrations-failed",
])
