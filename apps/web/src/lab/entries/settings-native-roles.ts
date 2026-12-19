import { settingsNativeLab } from "./settings-native"

// `/lab/settings-native-roles?item=<state>`: the Effect UI /settings page on its Roles tab.

export const lab = settingsNativeLab("roles", "/lab/settings-native-roles", [
	"roles",
	"roles-member",
	"roles-create",
	"roles-delete",
])
