// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { settingsTabLab } from "../settings-native-tabs"

// `/lab/settings-native-ingestion?item=<state>`: the Effect UI /settings page on its tab.

export const lab = settingsTabLab("ingestion", "/lab/settings-native-ingestion", [
	"ingestion",
	"ingestion-member",
	"ingestion-rules-empty",
	"ingestion-loading",
])
