import type { NativePageEntry } from "../pages"
import * as Account from "../../pages/settings/account"
import * as BillingAiCredits from "../../pages/settings/ai-credits"
import * as IngestRuleEditor from "../../pages/settings/ingest-rule"
import * as McpPage from "../../pages/settings/mcp"
import * as Settings from "../../pages/settings/page"
import * as RoleEditor from "../../pages/settings/role"

export const entries: ReadonlyArray<NativePageEntry> = [
	Settings.page.native,
	IngestRuleEditor.page.native,
	BillingAiCredits.page.native,
	RoleEditor.page.native,
	McpPage.page.native,
	Account.page.native,
]
