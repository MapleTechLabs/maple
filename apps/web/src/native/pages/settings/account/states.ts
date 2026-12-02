// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The /account states the Foldkit baselines were drawn in, as answers and seeds for the native page. */
import { DigestSubscriptionId, DigestSubscriptionResponse } from "@maple/domain/http"
import { toLoadFailure } from "@maple/views/data/load-failure"
import * as Draft from "../shared/draft"
import { initCode } from "./code-field"
import type { DigestDraft } from "./email-preferences-data"
import type { AccountAnswers, AccountSeeds } from "./fixtures"
import { ADA, ADA_SECURED, SESSIONS, SUBSCRIPTION_FIELDS } from "./fixture-account"
import type { AccountTab } from "./nav"
import type { AccountUser } from "./user"

export const ORG = "org_parity"

const at = (
	tab: AccountTab,
	user: AccountUser | null | undefined,
	seeds: AccountSeeds = {},
): AccountAnswers => ({
	tab,
	user,
	seeds,
})

const TOTP = { uri: "otpauth://totp/Maple:ada@acme.test?secret=JBSWY3DPEHPK3PXP", secret: "JBSWY3DPEHPK3PXP" }
const CODES = ["a1b2c3d4", "e5f6g7h8", "i9j0k1l2", "m3n4o5p6"]
const PROFILE_DRAFT = { userId: ADA.id, firstName: "Augusta", lastName: "Lovelace" }
const typed = (next: string, confirm: string) => ({ current: "old-password-1", next, confirm })
const removingEmail = ADA.emails[1] ?? null
const firstPasskey = ADA_SECURED.passkeys[0] ?? null
const otherSession = SESSIONS[1] ?? null

const ENTRY = {
	email: "ada@acme.test",
	orgName: "Acme Shop",
	supportedZones: ["Europe/Berlin", "Europe/London", "UTC"],
	browserZone: "Europe/Berlin",
}
const FACETS = { namespaces: ["checkout", "payments"], environments: ["production", "staging"] }
const subscription = (fields: Partial<typeof SUBSCRIPTION_FIELDS> = {}) =>
	new DigestSubscriptionResponse({
		...SUBSCRIPTION_FIELDS,
		id: DigestSubscriptionId.make("00000000-0000-4000-8000-0000000000ad"),
		...fields,
	})
const prefs = (
	answer: AccountAnswers["subscription"],
	seed: AccountSeeds["emailPreferences"] = {},
): AccountAnswers => ({
	tab: "email-preferences",
	entry: ENTRY,
	facets: FACETS,
	subscription: answer,
	seeds: { emailPreferences: seed },
})
const SAVED_DRAFT: DigestDraft = {
	dayOfWeek: 1,
	sendHour: 9,
	timezone: "Europe/London",
	namespaces: [],
	environments: ["production"],
}
const edited = (patch: Partial<DigestDraft>) =>
	Draft.setDraft(Draft.emptyDraft<DigestDraft>(), { ...SAVED_DRAFT, ...patch })

export const ACCOUNT_STATES: ReadonlyArray<readonly [string, AccountAnswers]> = [
	["profile-loading", at("profile", undefined)],
	["profile-loaded", at("profile", ADA)],
	["profile-signed-out", at("profile", null)],
	["profile-with-image", at("profile", { ...ADA, hasImage: true })],
	["profile-no-delete", at("profile", { ...ADA, deleteSelfEnabled: false })],
	["profile-edited", at("profile", ADA, { profile: { draft: PROFILE_DRAFT } })],
	[
		"profile-blank-name",
		at("profile", ADA, { profile: { draft: { userId: ADA.id, firstName: "", lastName: "" } } }),
	],
	["profile-saving", at("profile", ADA, { profile: { draft: PROFILE_DRAFT, isSavingName: true } })],
	["profile-avatar-saving", at("profile", ADA, { profile: { isSavingAvatar: true } })],
	["profile-dragging", at("profile", ADA, { profile: { isDragging: true } })],
	["profile-delete-open", at("profile", ADA, { profile: { isDeleteOpen: true } })],
	["profile-delete-typed", at("profile", ADA, { profile: { isDeleteOpen: true, confirmText: "DELETE" } })],
	[
		"profile-deleting",
		at("profile", ADA, { profile: { isDeleteOpen: true, confirmText: "DELETE", isDeleting: true } }),
	],
	["password-loading", at("password", undefined)],
	["password-loaded", at("password", ADA)],
	["password-none", at("password", { ...ADA, passwordEnabled: false })],
	["password-typed", at("password", ADA, { password: typed("new-password-2", "new-password-2") })],
	["password-short", at("password", ADA, { password: typed("short", "short") })],
	["password-mismatch", at("password", ADA, { password: typed("new-password-2", "new-password-3") })],
	[
		"password-keep-others",
		at("password", ADA, {
			password: { ...typed("new-password-2", "new-password-2"), isSigningOutOthers: false },
		}),
	],
	[
		"password-saving",
		at("password", ADA, { password: { ...typed("new-password-2", "new-password-2"), isSaving: true } }),
	],
	["emails-loading", at("emails", undefined)],
	["emails-loaded", at("emails", ADA)],
	["emails-one", at("emails", { ...ADA, emails: ADA.emails.slice(0, 1) })],
	["emails-add-open", at("emails", ADA, { emails: { isAddOpen: true } })],
	[
		"emails-add-typed",
		at("emails", ADA, { emails: { isAddOpen: true, add: { _tag: "Email", value: "ada@new.test" } } }),
	],
	[
		"emails-add-sending",
		at("emails", ADA, {
			emails: { isAddOpen: true, add: { _tag: "Email", value: "ada@new.test" }, isBusy: true },
		}),
	],
	[
		"emails-code",
		at("emails", ADA, {
			emails: {
				isAddOpen: true,
				add: { _tag: "Code", addressId: "email_new", email: "ada@new.test" },
				code: initCode("account-email-code"),
			},
		}),
	],
	["emails-remove-open", at("emails", ADA, { emails: { removing: removingEmail, isRemoveOpen: true } })],
	[
		"emails-removing",
		at("emails", ADA, { emails: { removing: removingEmail, isRemoveOpen: true, isBusy: true } }),
	],
	["passkeys-loading", at("passkeys", undefined)],
	["passkeys-empty", at("passkeys", ADA)],
	["passkeys-unsupported", { ...at("passkeys", ADA), isPasskeySupported: false }],
	["passkeys-list", at("passkeys", ADA_SECURED)],
	["passkeys-adding", at("passkeys", ADA_SECURED, { passkeys: { isBusy: true } })],
	[
		"passkeys-rename-open",
		at("passkeys", ADA_SECURED, {
			passkeys: {
				renaming: { id: firstPasskey?.id ?? "", name: firstPasskey?.name ?? "" },
				isRenameOpen: true,
			},
		}),
	],
	[
		"passkeys-remove-open",
		at("passkeys", ADA_SECURED, { passkeys: { removing: firstPasskey, isRemoveOpen: true } }),
	],
	["connections-loading", at("connections", undefined)],
	["connections-none", at("connections", ADA)],
	["connections-linked", at("connections", ADA_SECURED)],
	["connections-connecting", at("connections", ADA, { connections: { busy: "google" } })],
	[
		"connections-disconnect-open",
		at("connections", ADA_SECURED, {
			connections: {
				removing: { accountId: ADA_SECURED.externalAccounts[1]?.id ?? "", provider: "github" },
				isRemoveOpen: true,
			},
		}),
	],
	["sessions-loading", { tab: "sessions" }],
	["sessions-failed", { tab: "sessions", sessions: { failed: "Clerk is down" } }],
	[
		"sessions-list",
		{ tab: "sessions", sessions: { ok: { currentSessionId: "sess_here", sessions: SESSIONS } } },
	],
	[
		"sessions-only-this",
		{
			tab: "sessions",
			sessions: { ok: { currentSessionId: "sess_here", sessions: SESSIONS.slice(0, 1) } },
		},
	],
	[
		"sessions-revoke-open",
		{
			tab: "sessions",
			sessions: { ok: { currentSessionId: "sess_here", sessions: SESSIONS } },
			seeds: { sessions: { revoking: otherSession, isRevokeOpen: true } },
		},
	],
	[
		"sessions-revoking",
		{
			tab: "sessions",
			sessions: { ok: { currentSessionId: "sess_here", sessions: SESSIONS } },
			seeds: { sessions: { revoking: otherSession, isRevokeOpen: true, isRevoking: true } },
		},
	],
	["two-factor-loading", at("two-factor", undefined)],
	["two-factor-off", at("two-factor", ADA)],
	["two-factor-on", at("two-factor", ADA_SECURED)],
	["two-factor-starting", at("two-factor", ADA, { twoFactor: { isBusy: true } })],
	[
		"two-factor-scan",
		at("two-factor", ADA, { twoFactor: { isEnrollOpen: true, enroll: { _tag: "Scan", ...TOTP } } }),
	],
	[
		"two-factor-verify",
		at("two-factor", ADA, { twoFactor: { isEnrollOpen: true, enroll: { _tag: "Verify", ...TOTP } } }),
	],
	[
		"two-factor-codes",
		at("two-factor", ADA, { twoFactor: { isEnrollOpen: true, enroll: { _tag: "Codes", codes: CODES } } }),
	],
	["two-factor-disable-open", at("two-factor", ADA_SECURED, { twoFactor: { isDisableOpen: true } })],
	["email-preferences-loading", { tab: "email-preferences", entry: ENTRY }],
	["email-preferences-failed", prefs({ failed: toLoadFailure(new Error("down")) })],
	["email-preferences-never", prefs({ ok: null })],
	["email-preferences-on", prefs({ ok: subscription() })],
	["email-preferences-both", prefs({ ok: subscription({ webAnalyticsEnabled: true }) })],
	["email-preferences-off", prefs({ ok: subscription({ enabled: false }) })],
	["email-preferences-edited", prefs({ ok: subscription() }, { draft: edited({ dayOfWeek: 2 }) })],
	[
		"email-preferences-saving",
		prefs(
			{ ok: subscription() },
			{
				draft: Draft.submit(edited({ sendHour: 7 }), SAVED_DRAFT),
				isSaving: true,
			},
		),
	],
	["email-preferences-toggling", prefs({ ok: subscription() }, { isTogglingWeb: true })],
	["email-preferences-previewing", prefs({ ok: subscription() }, { previewing: "ops" })],
]
