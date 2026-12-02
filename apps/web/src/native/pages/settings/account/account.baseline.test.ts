// Baselines: the Foldkit /account page's HTML per tab and state, written while it still renders.
import { OrgId } from "@maple/domain"
import { DigestSubscriptionId, DigestSubscriptionResponse } from "@maple/domain/http"
import { foldkitHtml } from "@maple/views/parity/render"
import * as Dialog from "@maple/views/ui/dialog"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Array as Arr, Result } from "effect"
import type { HtmlBuilder } from "foldkit/html"
import { describe, expect, it } from "vitest"
import type { PageContext } from "../../../../page/contract"
import type { Model, TabModel } from "../../../../page/settings/account/model"
import { view } from "../../../../page/settings/account/view"
import * as Profile from "../../../../page/settings/account/profile/update"
import {
	Message as ProfileMsg,
	type Model as ProfileModel,
} from "../../../../page/settings/account/profile/model"
import * as Password from "../../../../page/settings/account/password/update"
import { Message as PasswordMsg } from "../../../../page/settings/account/password/model"
import * as Emails from "../../../../page/settings/account/emails/update"
import {
	Message as EmailsMsg,
	type Model as EmailsModel,
} from "../../../../page/settings/account/emails/model"
import * as Passkeys from "../../../../page/settings/account/passkeys/update"
import {
	Message as PasskeysMsg,
	type Model as PasskeysModel,
} from "../../../../page/settings/account/passkeys/model"
import * as Connections from "../../../../page/settings/account/connections/update"
import { Message as ConnectionsMsg } from "../../../../page/settings/account/connections/model"
import * as Sessions from "../../../../page/settings/account/sessions/update"
import { Message as SessionsMsg } from "../../../../page/settings/account/sessions/model"
import * as TwoFactor from "../../../../page/settings/account/two-factor/update"
import { Message as TwoFactorMsg } from "../../../../page/settings/account/two-factor/model"
import * as EmailPreferences from "../../../../page/settings/account/email-preferences/update"
import { Message as EmailPreferencesMsg } from "../../../../page/settings/account/email-preferences/model"
import type { AccountTab } from "../../../../page/settings/account/nav"
import { ADA, ADA_SECURED, NOW, SESSIONS, SUBSCRIPTION_FIELDS } from "./fixture-account"

const context: PageContext = { orgId: OrgId.make("org_parity"), pinnedNamespace: null, timeZone: "UTC" }

const html = (model: Model) =>
	foldkitHtml((h: HtmlBuilder<unknown>) =>
		h.submodel({ slotId: "page", model, view, viewInputs: { context }, toParentMessage: (m) => m }),
	)

const page = (tab: AccountTab, model: TabModel): Model => ({ search: { tab }, nowMs: NOW, tab: model })

const fold =
	<M, Msg>(step: (model: M, message: Msg) => { readonly model: M }) =>
	(model: M, messages: ReadonlyArray<Msg>): M =>
		Arr.reduce(messages, model, (current, message) => step(current, message).model)

// Profile
const profile = fold(Profile.update)
const profileLoaded = (user = ADA): ProfileModel =>
	profile(Profile.init().model, [ProfileMsg.CompletedReadUser({ user })])
const asProfile = (model: ProfileModel) => page("profile", { _tag: "Profile", model })

// Password
const password = fold(Password.update)
const passwordLoaded = (user = ADA) =>
	password(Password.init().model, [PasswordMsg.CompletedReadUser({ user })])
const typed = (next: string, confirm: string) => [
	PasswordMsg.ChangedPassword({ field: "current", value: "old-password-1" }),
	PasswordMsg.ChangedPassword({ field: "next", value: next }),
	PasswordMsg.ChangedPassword({ field: "confirm", value: confirm }),
]
const asPassword = (model: ReturnType<typeof passwordLoaded>) => page("password", { _tag: "Password", model })

// Emails
const emails = fold(Emails.update)
const emailsLoaded = (user = ADA): EmailsModel =>
	emails(Emails.init().model, [EmailsMsg.CompletedReadUser({ user })])
const asEmails = (model: EmailsModel) => page("emails", { _tag: "Emails", model })
const removingEmail = (model: EmailsModel): EmailsModel => ({
	...model,
	removing: model.user?.emails[1] ?? null,
	removeDialog: Dialog.open(model.removeDialog).model,
})

// Passkeys
const passkeys = fold(Passkeys.update)
const passkeysLoaded = (user = ADA_SECURED, isSupported = true): PasskeysModel =>
	passkeys(Passkeys.init().model, [PasskeysMsg.CompletedReadUser({ user, isSupported })])
const asPasskeys = (model: PasskeysModel) => page("passkeys", { _tag: "Passkeys", model })
const firstPasskey = ADA_SECURED.passkeys[0] ?? null

export const PROFILE_STATES: ReadonlyArray<readonly [string, Model]> = [
	["profile-loading", asProfile(Profile.init().model)],
	["profile-loaded", asProfile(profileLoaded())],
	[
		"profile-signed-out",
		asProfile(profile(Profile.init().model, [ProfileMsg.CompletedReadUser({ user: null })])),
	],
	["profile-with-image", asProfile(profileLoaded({ ...ADA, hasImage: true }))],
	["profile-no-delete", asProfile(profileLoaded({ ...ADA, deleteSelfEnabled: false }))],
	[
		"profile-edited",
		asProfile(profile(profileLoaded(), [ProfileMsg.ChangedFirstName({ value: "Augusta" })])),
	],
	[
		"profile-blank-name",
		asProfile(
			profile(profileLoaded(), [
				ProfileMsg.ChangedFirstName({ value: "" }),
				ProfileMsg.ChangedLastName({ value: "" }),
			]),
		),
	],
	[
		"profile-saving",
		asProfile(
			profile(profileLoaded(), [
				ProfileMsg.ChangedFirstName({ value: "Augusta" }),
				ProfileMsg.ClickedSaveName(),
			]),
		),
	],
	["profile-avatar-saving", asProfile({ ...profileLoaded(), isSavingAvatar: true })],
	["profile-dragging", asProfile(profile(profileLoaded(), [ProfileMsg.DraggedOverAvatar()]))],
	["profile-delete-open", asProfile(profile(profileLoaded(), [ProfileMsg.ClickedDelete()]))],
	[
		"profile-delete-typed",
		asProfile(
			profile(profileLoaded(), [
				ProfileMsg.ClickedDelete(),
				ProfileMsg.ChangedConfirmText({ value: "DELETE" }),
			]),
		),
	],
	[
		"profile-deleting",
		asProfile({
			...profile(profileLoaded(), [
				ProfileMsg.ClickedDelete(),
				ProfileMsg.ChangedConfirmText({ value: "DELETE" }),
			]),
			isDeleting: true,
		}),
	],
]

export const PASSWORD_STATES: ReadonlyArray<readonly [string, Model]> = [
	["password-loading", asPassword(Password.init().model)],
	["password-loaded", asPassword(passwordLoaded())],
	["password-none", asPassword(passwordLoaded({ ...ADA, passwordEnabled: false }))],
	["password-typed", asPassword(password(passwordLoaded(), typed("new-password-2", "new-password-2")))],
	["password-short", asPassword(password(passwordLoaded(), typed("short", "short")))],
	["password-mismatch", asPassword(password(passwordLoaded(), typed("new-password-2", "new-password-3")))],
	[
		"password-keep-others",
		asPassword(
			password(passwordLoaded(), [
				...typed("new-password-2", "new-password-2"),
				PasswordMsg.ToggledSignOutOthers(),
			]),
		),
	],
	[
		"password-saving",
		asPassword(
			password(passwordLoaded(), [
				...typed("new-password-2", "new-password-2"),
				PasswordMsg.ClickedSubmit(),
			]),
		),
	],
]

export const EMAILS_STATES: ReadonlyArray<readonly [string, Model]> = [
	["emails-loading", asEmails(Emails.init().model)],
	["emails-loaded", asEmails(emailsLoaded())],
	["emails-one", asEmails(emailsLoaded({ ...ADA, emails: ADA.emails.slice(0, 1) }))],
	["emails-add-open", asEmails(emails(emailsLoaded(), [EmailsMsg.ClickedAdd()]))],
	[
		"emails-add-typed",
		asEmails(
			emails(emailsLoaded(), [
				EmailsMsg.ClickedAdd(),
				EmailsMsg.ChangedEmail({ value: "ada@new.test" }),
			]),
		),
	],
	[
		"emails-add-sending",
		asEmails(
			emails(emailsLoaded(), [
				EmailsMsg.ClickedAdd(),
				EmailsMsg.ChangedEmail({ value: "ada@new.test" }),
				EmailsMsg.SubmittedAdd(),
			]),
		),
	],
	[
		"emails-code",
		asEmails(
			emails(emailsLoaded(), [
				EmailsMsg.ClickedAdd(),
				EmailsMsg.ChangedEmail({ value: "ada@new.test" }),
				EmailsMsg.SubmittedAdd(),
				EmailsMsg.CompletedCreate({
					result: Result.succeed({ addressId: "email_new", email: "ada@new.test" }),
				}),
			]),
		),
	],
	["emails-remove-open", asEmails(removingEmail(emailsLoaded()))],
	["emails-removing", asEmails({ ...removingEmail(emailsLoaded()), isBusy: true })],
]

export const PASSKEYS_STATES: ReadonlyArray<readonly [string, Model]> = [
	["passkeys-loading", asPasskeys(Passkeys.init().model)],
	["passkeys-empty", asPasskeys(passkeysLoaded(ADA))],
	["passkeys-unsupported", asPasskeys(passkeysLoaded(ADA, false))],
	["passkeys-list", asPasskeys(passkeysLoaded())],
	["passkeys-adding", asPasskeys(passkeys(passkeysLoaded(), [PasskeysMsg.ClickedAdd()]))],
	[
		"passkeys-rename-open",
		asPasskeys({
			...passkeysLoaded(),
			renaming: { id: firstPasskey?.id ?? "", name: firstPasskey?.name ?? "" },
			renameDialog: Dialog.open(passkeysLoaded().renameDialog).model,
		}),
	],
	[
		"passkeys-remove-open",
		asPasskeys({
			...passkeysLoaded(),
			removing: firstPasskey,
			removeDialog: Dialog.open(passkeysLoaded().removeDialog).model,
		}),
	],
]

// Connections
const connections = fold(Connections.update)
const connectionsLoaded = (user = ADA_SECURED) =>
	connections(Connections.init().model, [ConnectionsMsg.CompletedReadUser({ user })])
const asConnections = (model: ReturnType<typeof connectionsLoaded>) =>
	page("connections", { _tag: "Connections", model })
const githubId = ADA_SECURED.externalAccounts[1]?.id ?? ""

export const CONNECTIONS_STATES: ReadonlyArray<readonly [string, Model]> = [
	["connections-loading", asConnections(Connections.init().model)],
	["connections-none", asConnections(connectionsLoaded(ADA))],
	["connections-linked", asConnections(connectionsLoaded())],
	[
		"connections-connecting",
		asConnections(
			connections(connectionsLoaded(ADA), [ConnectionsMsg.ClickedConnect({ provider: "google" })]),
		),
	],
	[
		"connections-disconnect-open",
		asConnections(
			connections(connectionsLoaded(), [
				ConnectionsMsg.ClickedDisconnect({ provider: "github", accountId: githubId }),
			]),
		),
	],
]

// Sessions
const sessions = fold(Sessions.update)
const sessionsLoaded = sessions(Sessions.init().model, [
	SessionsMsg.CompletedLoad({ currentSessionId: "sess_here", result: Result.succeed(SESSIONS) }),
])
const asSessions = (model: typeof sessionsLoaded) => page("sessions", { _tag: "Sessions", model })
const otherSession = SESSIONS[1]

export const SESSIONS_STATES: ReadonlyArray<readonly [string, Model]> = [
	["sessions-loading", asSessions(Sessions.init().model)],
	[
		"sessions-failed",
		asSessions(
			sessions(Sessions.init().model, [
				SessionsMsg.CompletedLoad({ currentSessionId: null, result: Result.fail("Clerk is down") }),
			]),
		),
	],
	["sessions-list", asSessions(sessionsLoaded)],
	[
		"sessions-only-this",
		asSessions(
			sessions(Sessions.init().model, [
				SessionsMsg.CompletedLoad({
					currentSessionId: "sess_here",
					result: Result.succeed(SESSIONS.slice(0, 1)),
				}),
			]),
		),
	],
	...(otherSession === undefined
		? []
		: ([
				[
					"sessions-revoke-open",
					asSessions(
						sessions(sessionsLoaded, [SessionsMsg.ClickedSignOut({ session: otherSession })]),
					),
				],
				[
					"sessions-revoking",
					asSessions(
						sessions(sessionsLoaded, [
							SessionsMsg.ClickedSignOut({ session: otherSession }),
							SessionsMsg.ClickedConfirmSignOut(),
						]),
					),
				],
			] as const)),
]

// Two-factor
const twoFactor = fold(TwoFactor.update)
const twoFactorLoaded = (user = ADA) =>
	twoFactor(TwoFactor.init().model, [TwoFactorMsg.CompletedReadUser({ user })])
const asTwoFactor = (model: ReturnType<typeof twoFactorLoaded>) =>
	page("two-factor", { _tag: "TwoFactor", model })
const TOTP = { uri: "otpauth://totp/Maple:ada@acme.test?secret=JBSWY3DPEHPK3PXP", secret: "JBSWY3DPEHPK3PXP" }
const scanning = twoFactor(twoFactorLoaded(), [
	TwoFactorMsg.ClickedSetUp(),
	TwoFactorMsg.CompletedCreateTotp({ result: Result.succeed(TOTP) }),
])
const CODES = ["a1b2c3d4", "e5f6g7h8", "i9j0k1l2", "m3n4o5p6"]

export const TWO_FACTOR_STATES: ReadonlyArray<readonly [string, Model]> = [
	["two-factor-loading", asTwoFactor(TwoFactor.init().model)],
	["two-factor-off", asTwoFactor(twoFactorLoaded())],
	["two-factor-on", asTwoFactor(twoFactorLoaded(ADA_SECURED))],
	["two-factor-starting", asTwoFactor(twoFactor(twoFactorLoaded(), [TwoFactorMsg.ClickedSetUp()]))],
	["two-factor-scan", asTwoFactor(scanning)],
	["two-factor-verify", asTwoFactor(twoFactor(scanning, [TwoFactorMsg.ClickedContinue()]))],
	[
		"two-factor-codes",
		asTwoFactor(
			twoFactor(scanning, [
				TwoFactorMsg.ClickedContinue(),
				TwoFactorMsg.CompletedVerify({ result: Result.succeed(CODES) }),
			]),
		),
	],
	[
		"two-factor-disable-open",
		asTwoFactor(twoFactor(twoFactorLoaded(ADA_SECURED), [TwoFactorMsg.ClickedRemove()])),
	],
]

// Email preferences
const prefs = fold(EmailPreferences.update)
const entered = prefs(EmailPreferences.init().model, [
	EmailPreferencesMsg.CompletedReadEntry({
		email: "ada@acme.test",
		orgName: "Acme Shop",
		supportedZones: ["Europe/Berlin", "Europe/London", "UTC"],
		browserZone: "Europe/Berlin",
	}),
])
const subscription = (fields: Partial<typeof SUBSCRIPTION_FIELDS> = {}) =>
	new DigestSubscriptionResponse({
		...SUBSCRIPTION_FIELDS,
		id: DigestSubscriptionId.make("00000000-0000-4000-8000-0000000000ad"),
		...fields,
	})
const subscribed = (fields: Partial<typeof SUBSCRIPTION_FIELDS> = {}) =>
	prefs(entered, [
		EmailPreferencesMsg.CompletedFetchSubscription({ result: Result.succeed(subscription(fields)) }),
		EmailPreferencesMsg.CompletedFetchFacets({
			facets: { namespaces: ["checkout", "payments"], environments: ["production", "staging"] },
		}),
	])
const asPrefs = (model: typeof entered) => page("email-preferences", { _tag: "EmailPreferences", model })

export const EMAIL_PREFERENCES_STATES: ReadonlyArray<readonly [string, Model]> = [
	["email-preferences-loading", asPrefs(EmailPreferences.init().model)],
	[
		"email-preferences-failed",
		asPrefs(
			prefs(entered, [
				EmailPreferencesMsg.CompletedFetchSubscription({
					result: Result.fail(toLoadFailure(new Error("down"))),
				}),
			]),
		),
	],
	[
		"email-preferences-never",
		asPrefs(
			prefs(entered, [
				EmailPreferencesMsg.CompletedFetchSubscription({ result: Result.succeed(null) }),
			]),
		),
	],
	["email-preferences-on", asPrefs(subscribed())],
	["email-preferences-both", asPrefs(subscribed({ webAnalyticsEnabled: true }))],
	["email-preferences-off", asPrefs(subscribed({ enabled: false }))],
	[
		"email-preferences-edited",
		asPrefs(
			prefs(subscribed(), [EmailPreferencesMsg.ChangedSchedule({ field: "dayOfWeek", value: "2" })]),
		),
	],
	[
		"email-preferences-saving",
		asPrefs(
			prefs(subscribed(), [
				EmailPreferencesMsg.ChangedSchedule({ field: "sendHour", value: "7" }),
				EmailPreferencesMsg.ClickedSave(),
			]),
		),
	],
	["email-preferences-toggling", asPrefs(prefs(subscribed(), [EmailPreferencesMsg.ToggledWeb()]))],
	[
		"email-preferences-previewing",
		asPrefs(prefs(subscribed(), [EmailPreferencesMsg.ClickedPreview({ digest: "ops" })])),
	],
]

const STATES = [
	...PROFILE_STATES,
	...PASSWORD_STATES,
	...EMAILS_STATES,
	...PASSKEYS_STATES,
	...CONNECTIONS_STATES,
	...SESSIONS_STATES,
	...TWO_FACTOR_STATES,
	...EMAIL_PREFERENCES_STATES,
]

describe("Foldkit /account baselines", () => {
	it.each(STATES)("%s", async (name, model) => {
		await expect(await html(model)).toMatchFileSnapshot(`__parity__/${name}.html`)
	})
})
