// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** Each `/settings` tab as a kept child, with the header copy and actions the page shows for it. */
import type { SettingsTab } from "../../../../page/settings/nav"
import type { GeneralTab } from "../general/GeneralTab"
import type { KeysTab } from "../keys/KeysTab"
import type { MembersTab } from "../members/MembersTab"
import { MEMBERS_DESCRIPTION } from "../members/view"
import { KEYS_DESCRIPTION } from "../keys/view"
import type { McpTab } from "../mcp/McpTab"
import { MCP_DESCRIPTION } from "../mcp/view"
import type { SettingsReads } from "./state"

/** The tab components the page mounts: the real ones, or seeded ones in tests and labs. */
export type SettingsTabs = Readonly<{
	general: typeof GeneralTab
	members: typeof MembersTab
	keys: typeof KeysTab
	mcp: typeof McpTab
}>

export type TabContext = Readonly<{
	reads: SettingsReads
	nowMs: number
	tabs: SettingsTabs
}>

/** The lead tabs' description, shown under the page `<h1>`. */
export const tabDescription = (_ctx: TabContext, active: SettingsTab): string | undefined => {
	switch (active) {
		case "members":
			return MEMBERS_DESCRIPTION
		case "keys":
			return KEYS_DESCRIPTION
		case "mcp":
			return MCP_DESCRIPTION
		default:
			return undefined
	}
}
