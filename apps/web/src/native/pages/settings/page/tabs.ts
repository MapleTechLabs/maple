// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** Each `/settings` tab as a kept child, with the header copy and actions the page shows for it. */
import type { View } from "@effect/ui"
import type { SettingsTab } from "../../../../page/settings/nav"
import type { GeneralTab } from "../general/GeneralTab"
import type { McpTab } from "../mcp/McpTab"
import { MCP_DESCRIPTION } from "../mcp/view"
import type { SettingsPageMessage } from "./SettingsPage"
import type { SettingsReads } from "./state"

/** The tab components the page mounts: the real ones, or seeded ones in tests and labs. */
export type SettingsTabs = Readonly<{
	general: typeof GeneralTab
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
		case "mcp":
			return MCP_DESCRIPTION
		default:
			return undefined
	}
}

/** The lead tabs' primary action, in the header row beside the `<h1>`. */
export const tabActions = (
	_ctx: TabContext,
	_active: SettingsTab,
): View.Content<SettingsPageMessage> | undefined => undefined
