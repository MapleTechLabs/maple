// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The /account page on fixture data, for its tests and lab entries: no Clerk, no API, no writes. */
import type { DigestSubscriptionResponse } from "@maple/domain/http"
import { Component } from "@effect/ui"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { Effect, Layer } from "effect"
import { appRequestsLayer, CloseRailSheet, Navigate, ShowToast } from "../../../app-requests"
import { DESKTOP_MEDIA, fixtureNativeContext } from "../../../context"
import { Outbox } from "../../../outbox"
import { makeAccountPage } from "./AccountPage"
import {
	ConnectionsTabDef,
	connectionsTabImpl,
	CONNECTIONS_ENTRY,
	type ConnectionsModel,
} from "./ConnectionsTab"
import {
	type DigestEntry,
	type Facets,
	GetDigestSubscription,
	OpenDigestPreview,
	ReadDigestEntry,
	ReadDigestFacets,
} from "./email-preferences-data"
import { emailPreferencesTabImpl } from "./email-preferences-update"
import {
	EMAIL_PREFERENCES_ENTRY,
	EmailPreferencesTabDef,
	type EmailPreferencesModel,
	PreviewDigest,
	RetryDigest,
	SaveDigest,
	ToggleDigest,
} from "./EmailPreferencesTab"
import {
	CreateEmail,
	EMAILS_ENTRY,
	EmailsTabDef,
	emailsTabImpl,
	type EmailsModel,
	PrepareVerification,
	RemoveEmail,
	SetPrimaryEmail,
	VerifyEmail,
} from "./EmailsTab"
import type { AccountTab } from "./nav"
import {
	CreatePasskey,
	PASSKEYS_ENTRY,
	PasskeysTabDef,
	passkeysTabImpl,
	type PasskeysModel,
	ReadPasskeySupport,
	RemovePasskey,
	RenamePasskey,
} from "./PasskeysTab"
import {
	PASSWORD_ENTRY,
	PasswordTabDef,
	passwordTabImpl,
	type PasswordModel,
	UpdatePassword,
} from "./PasswordTab"
import {
	DeleteAccount,
	PickAvatar,
	PROFILE_ENTRY,
	ProfileTabDef,
	profileTabImpl,
	type ProfileModel,
	SaveName,
	SetAvatar,
} from "./ProfileTab"
import {
	ListAccountSessions,
	RetrySessions,
	RevokeSession,
	SESSIONS_ENTRY,
	SessionsTabDef,
	sessionsTabImpl,
	type SessionList,
	type SessionsModel,
} from "./SessionsTab"
import { ReadAccountUser } from "./shared"
import { ACCOUNT_TABS, type AccountTabs } from "./tabs"
import {
	CreateBackupCodes,
	CreateTotp,
	DisableTotp,
	TWO_FACTOR_ENTRY,
	TwoFactorTabDef,
	twoFactorTabImpl,
	type TwoFactorModel,
	VerifyTotp,
} from "./TwoFactorTab"
import type { AccountUser } from "./user"
import { ConnectProvider, DisconnectProvider, FollowRedirect, ReauthorizeProvider } from "./ConnectionsTab"

export type Answer<A, E = LoadFailure> = Readonly<{ ok: A }> | Readonly<{ failed: E }> | undefined

export type AccountSeeds = Readonly<{
	profile?: Partial<ProfileModel>
	password?: Partial<PasswordModel>
	emails?: Partial<EmailsModel>
	passkeys?: Partial<PasskeysModel>
	connections?: Partial<ConnectionsModel>
	sessions?: Partial<SessionsModel>
	twoFactor?: Partial<TwoFactorModel>
	emailPreferences?: Partial<EmailPreferencesModel>
}>

export type AccountAnswers = Readonly<{
	tab: AccountTab
	/** Absent: Clerk has not answered; `null`: signed out. */
	user?: AccountUser | null | undefined
	isPasskeySupported?: boolean | undefined
	sessions?: Answer<SessionList, string>
	entry?: DigestEntry | undefined
	subscription?: Answer<DigestSubscriptionResponse | null>
	facets?: Facets | undefined
	seeds?: AccountSeeds | undefined
}>

const read = <A, E>(answer: Answer<A, E>) =>
	answer === undefined
		? Effect.never
		: "ok" in answer
			? Effect.succeed(answer.ok)
			: Effect.fail(answer.failed)

const pending = <A>(value: A | undefined) => (value === undefined ? Effect.never : Effect.succeed(value))

const fixtureData = (answers: AccountAnswers) =>
	Layer.mergeAll(
		ReadAccountUser.toLayer(() => pending(answers.user)),
		ReadPasskeySupport.toLayer(() => Effect.succeed(answers.isPasskeySupported ?? true)),
		ListAccountSessions.toLayer(() => read(answers.sessions)),
		ReadDigestEntry.toLayer(() => pending(answers.entry)),
		GetDigestSubscription.toLayer(() => read(answers.subscription)),
		ReadDigestFacets.toLayer(() =>
			Effect.succeed(answers.facets ?? { namespaces: [], environments: [] }),
		),
		Layer.mergeAll(
			UpdatePassword.toLayer(() => Effect.never),
			RevokeSession.toLayer(() => Effect.never),
			RetrySessions.toLayer(() => Effect.void),
			ConnectProvider.toLayer(() => Effect.never),
			ReauthorizeProvider.toLayer(() => Effect.never),
			FollowRedirect.toLayer(() => Effect.void),
			DisconnectProvider.toLayer(() => Effect.never),
			CreatePasskey.toLayer(() => Effect.never),
			RenamePasskey.toLayer(() => Effect.never),
			RemovePasskey.toLayer(() => Effect.never),
		),
		Layer.mergeAll(
			CreateEmail.toLayer(() => Effect.never),
			VerifyEmail.toLayer(() => Effect.never),
			PrepareVerification.toLayer(() => Effect.never),
			SetPrimaryEmail.toLayer(() => Effect.never),
			RemoveEmail.toLayer(() => Effect.never),
			SaveName.toLayer(() => Effect.never),
			PickAvatar.toLayer(() => Effect.void),
			SetAvatar.toLayer(() => Effect.never),
			DeleteAccount.toLayer(() => Effect.never),
		),
		Layer.mergeAll(
			CreateTotp.toLayer(() => Effect.never),
			VerifyTotp.toLayer(() => Effect.never),
			CreateBackupCodes.toLayer(() => Effect.never),
			DisableTotp.toLayer(() => Effect.never),
			ToggleDigest.toLayer(() => Effect.never),
			SaveDigest.toLayer(() => Effect.never),
			PreviewDigest.toLayer(() => Effect.never),
			OpenDigestPreview.toLayer(() => Effect.void),
			RetryDigest.toLayer(() => Effect.void),
		),
	)

/** Every service the page needs, app requests dropped: no root to answer them. */
export const accountFixtureLayer = (answers: AccountAnswers) =>
	Layer.mergeAll(
		fixtureData(answers),
		ShowToast.toLayer(() => Effect.void),
		Navigate.toLayer(() => Effect.void),
		CloseRailSheet.toLayer(() => Effect.void),
		Outbox.silent,
	)

/** The page's props in `orgId` at UTC on a desktop viewport. */
export const accountFixtureProps = (orgId: string, answers: AccountAnswers) => ({
	search: { tab: answers.tab },
	context: fixtureNativeContext({ orgId, timeZone: "UTC" }),
	media: DESKTOP_MEDIA,
})

/** Each tab entered over its seed. */
export const seededAccountTabs = (seeds: AccountSeeds = {}): AccountTabs => ({
	...ACCOUNT_TABS,
	profile: ProfileTabDef.make({
		...profileTabImpl,
		init: ($) => $.set({ ...PROFILE_ENTRY, ...seeds.profile }),
	}),
	password: PasswordTabDef.make({
		...passwordTabImpl,
		init: ($) => $.set({ ...PASSWORD_ENTRY, ...seeds.password }),
	}),
	emails: EmailsTabDef.make({ ...emailsTabImpl, init: ($) => $.set({ ...EMAILS_ENTRY, ...seeds.emails }) }),
	passkeys: PasskeysTabDef.make({
		...passkeysTabImpl,
		init: ($) => $.set({ ...PASSKEYS_ENTRY, ...seeds.passkeys }),
	}),
	connections: ConnectionsTabDef.make({
		...connectionsTabImpl,
		init: ($) => $.set({ ...CONNECTIONS_ENTRY, ...seeds.connections }),
	}),
	sessions: SessionsTabDef.make({
		...sessionsTabImpl,
		init: ($) => $.set({ ...SESSIONS_ENTRY, ...seeds.sessions }),
	}),
	twoFactor: TwoFactorTabDef.make({
		...twoFactorTabImpl,
		init: ($) => $.set({ ...TWO_FACTOR_ENTRY, ...seeds.twoFactor }),
	}),
	emailPreferences: EmailPreferencesTabDef.make({
		...emailPreferencesTabImpl,
		init: ($) => $.set({ ...EMAIL_PREFERENCES_ENTRY, ...seeds.emailPreferences }),
	}),
})

/** The page on fixtures in Clerk mode at `nowMs`, its tabs over the answers' seeds. */
export const accountFixturePage = (answers: AccountAnswers, nowMs: number) =>
	makeAccountPage(seededAccountTabs(answers.seeds), nowMs, true)

/** The page on fixtures with the real app requests, for the shell lab, which mounts it as an island. */
export const accountIslandFixturePage = (answers: AccountAnswers, nowMs: number) =>
	accountFixturePage(answers, nowMs).pipe(Component.provide([fixtureData(answers), ...appRequestsLayer]))
