import { accountTabValues } from "../../../../route/search"
import type { NavShellSection } from "../../../../page/kit/nav-shell"
import { Array as Arr, Option, Schema } from "effect"

export type AccountTab = (typeof accountTabValues)[number]

export const AccountTabValue = Schema.Literals(accountTabValues)

export const accountTabLabels = {
	profile: "Profile",
	emails: "Email addresses",
	password: "Password",
	"two-factor": "Two-factor auth",
	passkeys: "Passkeys",
	connections: "Connected accounts",
	sessions: "Active sessions",
	"email-preferences": "Email preferences",
} as const satisfies { readonly [Tab in AccountTab]: string }

/** The line under each tab's page title. */
export const accountTabDescriptions = {
	profile: "Your name and picture, and deleting your account.",
	emails: "The addresses you sign in with and get mail at.",
	password: "The password you sign in with.",
	"two-factor": "A second step at sign-in, from an authenticator app or a backup code.",
	passkeys: "Sign in with your device instead of a password.",
	connections: "Accounts from other providers you can sign in with.",
	sessions: "Where you are signed in right now, and signing a device out.",
	"email-preferences": "Which emails Maple sends you.",
} as const satisfies { readonly [Tab in AccountTab]: string }

export const accountNavSections: ReadonlyArray<NavShellSection<AccountTab>> = [
	{
		id: "profile",
		title: "Profile",
		items: [
			{ kind: "tab", id: "profile", label: accountTabLabels.profile, icon: "UserIcon" },
			{ kind: "tab", id: "emails", label: accountTabLabels.emails, icon: "EnvelopeIcon" },
		],
	},
	{
		id: "security",
		title: "Security",
		items: [
			{ kind: "tab", id: "password", label: accountTabLabels.password, icon: "LockIcon" },
			{ kind: "tab", id: "two-factor", label: accountTabLabels["two-factor"], icon: "ShieldIcon" },
			{ kind: "tab", id: "passkeys", label: accountTabLabels.passkeys, icon: "FingerprintIcon" },
		],
	},
	{
		id: "access",
		title: "Access",
		items: [
			{ kind: "tab", id: "connections", label: accountTabLabels.connections, icon: "LinkIcon" },
			{ kind: "tab", id: "sessions", label: accountTabLabels.sessions, icon: "ComputerIcon" },
		],
	},
	{
		id: "notifications",
		title: "Notifications",
		items: [
			{
				kind: "tab",
				id: "email-preferences",
				label: accountTabLabels["email-preferences"],
				icon: "BellIcon",
			},
		],
	},
]

/** Every tab is visible to any signed-in user; profile by default. */
export const resolveActiveAccountTab = (requested: string | undefined): AccountTab =>
	Option.getOrElse(
		Arr.findFirst(accountTabValues, (tab) => tab === requested),
		(): AccountTab => "profile",
	)
