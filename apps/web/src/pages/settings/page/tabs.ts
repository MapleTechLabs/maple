/** Each `/settings` tab as a bound child, with the header copy and actions the page shows for it. */
import type { SettingsTab } from "./nav"
import type { GeneralTab } from "../general/GeneralTab"
import type { KeysTab } from "../keys/KeysTab"
import type { MembersTab } from "../members/MembersTab"
import type { RolesTab } from "../roles/RolesTab"
import type { DomainsTab } from "../domains/DomainsTab"
import { DOMAINS_DESCRIPTION } from "../domains/view"
import { RolesDescription } from "../roles/view"
import type { Html } from "effect/ui/html"
import type { View } from "effect/ui"
import { MEMBERS_DESCRIPTION } from "../members/view"
import { KEYS_DESCRIPTION } from "../keys/view"
import type { McpTab } from "../mcp/McpTab"
import type { BillingTab } from "../billing/BillingTab"
import type { AgentFeedbackTab } from "../agent-feedback/AgentFeedbackTab"
import type { AuditLogTab } from "../audit-log/AuditLogTab"
import type { AiTab } from "../ai/AiTab"
import type { RetentionTab } from "../retention/RetentionTab"
import { SETUP_HEALTH_DESCRIPTION, type SetupHealthTab } from "../setup-health/SetupHealthTab"
import type { AutomationTab } from "../automation/AutomationTab"
import type { DataSourcesTab } from "../data-sources/DataSourcesTab"
import type { IngestionTab } from "../ingestion/IngestionTab"
import type { DataPlatformTab } from "../data-platform/DataPlatformTab"
import type { SsoTab } from "../sso/SsoTab"
import { SSO_DESCRIPTION } from "../sso/view"
import { AGENT_FEEDBACK_DESCRIPTION } from "../agent-feedback/view"
import { AUDIT_LOG_DESCRIPTION } from "../audit-log/view"
import { MCP_DESCRIPTION } from "../mcp/view"
import type { SettingsReads } from "./state"

/** The tab components the page mounts: the real ones, or seeded ones in tests and labs. */
export type SettingsTabs = Readonly<{
	general: typeof GeneralTab
	members: typeof MembersTab
	roles: typeof RolesTab
	domains: typeof DomainsTab
	keys: typeof KeysTab
	mcp: typeof McpTab
	billing: typeof BillingTab
	auditLog: typeof AuditLogTab
	ai: typeof AiTab
	retention: typeof RetentionTab
	setupHealth: typeof SetupHealthTab
	automation: typeof AutomationTab
	dataSources: typeof DataSourcesTab
	ingestion: typeof IngestionTab
	dataPlatform: typeof DataPlatformTab
	sso: typeof SsoTab
	agentFeedback: typeof AgentFeedbackTab
}>

export type TabContext = Readonly<{
	reads: SettingsReads
	nowMs: number
	tabs: SettingsTabs
}>

/** The lead tabs' description, shown under the page `<h1>`. */
export const tabDescription = <M>(
	h: Html.H<M>,
	_ctx: TabContext,
	active: SettingsTab,
): View.Content<M> | string | undefined => {
	switch (active) {
		case "members":
			return MEMBERS_DESCRIPTION
		case "roles":
			return RolesDescription(h)
		case "domains":
			return DOMAINS_DESCRIPTION
		case "keys":
			return KEYS_DESCRIPTION
		case "mcp":
			return MCP_DESCRIPTION
		case "audit-log":
			return AUDIT_LOG_DESCRIPTION
		case "agent-feedback":
			return AGENT_FEEDBACK_DESCRIPTION
		case "setup-health":
			return SETUP_HEALTH_DESCRIPTION
		case "sso":
			return SSO_DESCRIPTION
		default:
			return undefined
	}
}
