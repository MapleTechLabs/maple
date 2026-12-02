/** The signed-in user, sessions and digest the /account tabs are drawn from, in tests and the lab. */
import type { AccountUser } from "../../../../page/settings/account/user"
import type { SessionRow } from "../../../../page/settings/account/sessions/model"

/** The clock the tabs read relative times against: 30 Nov 2026, 12:00 UTC. */
export const NOW = Date.parse("2026-11-30T12:00:00Z")
const DAY = 24 * 60 * 60 * 1000

export const ADA: AccountUser = {
	id: "user_ada",
	firstName: "Ada",
	lastName: "Lovelace",
	fullName: "Ada Lovelace",
	hasImage: false,
	primaryEmail: "ada@acme.test",
	primaryEmailAddressId: "email_primary",
	emails: [
		{ id: "email_primary", email: "ada@acme.test", isVerified: true },
		{ id: "email_other", email: "ada@lovelace.test", isVerified: true },
		{ id: "email_pending", email: "ada@analytical.test", isVerified: false },
	],
	passkeys: [],
	externalAccounts: [],
	passwordEnabled: true,
	totpEnabled: false,
	backupCodeEnabled: false,
	deleteSelfEnabled: true,
}

/** Ada with two passkeys, two linked accounts (one unverified) and two-factor on. */
export const ADA_SECURED: AccountUser = {
	...ADA,
	passkeys: [
		{
			id: "pk_laptop",
			name: "MacBook Touch ID",
			createdAtMs: NOW - 40 * DAY,
			lastUsedAtMs: NOW - 2 * DAY,
		},
		{ id: "pk_key", name: null, createdAtMs: NOW - 10 * DAY, lastUsedAtMs: null },
	],
	externalAccounts: [
		{
			id: "eac_google",
			provider: "google",
			emailAddress: "ada@gmail.test",
			username: null,
			isVerified: true,
		},
		{
			id: "eac_github",
			provider: "github",
			emailAddress: "ada@users.test",
			username: "ada",
			isVerified: false,
		},
	],
	totpEnabled: true,
	backupCodeEnabled: true,
}

export const SESSIONS: ReadonlyArray<SessionRow> = [
	{
		id: "sess_here",
		device: "Chrome on macOS",
		location: "London, GB",
		isMobile: false,
		lastActiveAtMs: NOW - 60_000,
	},
	{
		id: "sess_phone",
		device: "Safari on iOS",
		location: "Berlin, DE",
		isMobile: true,
		lastActiveAtMs: NOW - 3 * DAY,
	},
]

export const SUBSCRIPTION_FIELDS = {
	email: "ada@acme.test",
	enabled: true,
	dayOfWeek: 1,
	sendHour: 9,
	timezone: "Europe/London",
	namespaces: [] as ReadonlyArray<string>,
	environments: ["production"] as ReadonlyArray<string>,
	lastSentAt: null as number | null,
	webAnalyticsEnabled: false,
	createdAt: 0,
	updatedAt: 0,
}
