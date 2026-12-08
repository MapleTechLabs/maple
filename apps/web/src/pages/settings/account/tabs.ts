// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** Each `/account` tab as a child component, and the reads and writes they need. */
import { ConnectionsTab, connectionsTabLayers } from "./ConnectionsTab"
import { EmailPreferencesTab, emailPreferencesTabLayers } from "./email-preferences-update"
import { EmailsTab, emailsTabLayers } from "./EmailsTab"
import { PasskeysTab, passkeysTabLayers } from "./PasskeysTab"
import { PasswordTab, passwordTabLayers } from "./PasswordTab"
import { ProfileTab, profileTabLayers } from "./ProfileTab"
import { SessionsTab, sessionsTabLayers } from "./SessionsTab"
import { ReadAccountUser } from "./shared"
import { TwoFactorTab, twoFactorTabLayers } from "./TwoFactorTab"

/** The tab components the page mounts: the real ones, or seeded ones in tests and labs. */
export type AccountTabs = Readonly<{
	profile: typeof ProfileTab
	password: typeof PasswordTab
	emails: typeof EmailsTab
	passkeys: typeof PasskeysTab
	connections: typeof ConnectionsTab
	sessions: typeof SessionsTab
	twoFactor: typeof TwoFactorTab
	emailPreferences: typeof EmailPreferencesTab
}>

export const ACCOUNT_TABS: AccountTabs = {
	profile: ProfileTab,
	password: PasswordTab,
	emails: EmailsTab,
	passkeys: PasskeysTab,
	connections: ConnectionsTab,
	sessions: SessionsTab,
	twoFactor: TwoFactorTab,
	emailPreferences: EmailPreferencesTab,
}

export const accountTabsLayers = [
	ReadAccountUser.layer,
	...profileTabLayers,
	...passwordTabLayers,
	...emailsTabLayers,
	...passkeysTabLayers,
	...connectionsTabLayers,
	...sessionsTabLayers,
	...twoFactorTabLayers,
	...emailPreferencesTabLayers,
] as const
