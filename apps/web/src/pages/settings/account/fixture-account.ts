/** The signed-in user, sessions and digest the /account tabs are drawn from, in tests and the lab. */
import * as DateTime from "effect/DateTime"
import * as Option from "effect/Option"
import * as Num from "effect/Number"
import type { AccountUser } from "./user"
import type { SessionRow } from "./SessionsTab"

/** The clock the tabs read relative times against: 30 Nov 2026, 12:00 UTC. */
export const NOW =
	Option.getOrUndefined(DateTime.make("2026-11-30T12:00:00Z"))?.epochMilliseconds ?? Number.NaN
const DAY = Num.multiply(Num.multiply(Num.multiply(24, 60), 60), 1000)

export const ADA: AccountUser = {
	id: "user_ada",
	firstName: "Ada",
	lastName: "Lovelace",
	fullName: "Ada Lovelace",
	hasImage: false,
	imageUrl: "",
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
			createdAtMs: Num.subtract(NOW, Num.multiply(40, DAY)),
			lastUsedAtMs: Num.subtract(NOW, Num.multiply(2, DAY)),
		},
		{
			id: "pk_key",
			name: null,
			createdAtMs: Num.subtract(NOW, Num.multiply(10, DAY)),
			lastUsedAtMs: null,
		},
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
		lastActiveAtMs: Num.subtract(NOW, 60_000),
	},
	{
		id: "sess_phone",
		device: "Safari on iOS",
		location: "Berlin, DE",
		isMobile: true,
		lastActiveAtMs: Num.subtract(NOW, Num.multiply(3, DAY)),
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
