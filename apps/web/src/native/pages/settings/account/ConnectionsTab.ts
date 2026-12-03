// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The Connected accounts tab: Google and GitHub as sign-in methods, linked through a provider round trip. */
import { Command, UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"
import { Button } from "@maple/views/kit/Button"
import { ConfirmDialog } from "@maple/views/kit/ConfirmDialog"
import { Badge } from "@maple/views/kit/Display"
import { Icon } from "@maple/views/kit/Icon"
import { SettingRow } from "@maple/views/kit/SettingRow"
import { HStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import type { IconName } from "@maple/views/ui/icon.helpers"
import { Array as Arr, Effect, Option, Schema } from "effect"
import { ClerkActionError, type ClerkExternalAccountResource } from "../../../../platform/clerk"
import { AccountSectionSkeleton } from "../../../kit/AccountSkeleton"
import { SettingsSection, SettingsSections } from "../../../kit/SettingsSection"
import { settledWith, withUser, withUserReverified } from "./clerk-write"
import { AccountUserTag, failureToasts, ReadAccountUser, successToast, userOf } from "./shared"
import type { AccountUser } from "./user"

export const ProviderId = Schema.Literals(["google", "github"])
export type ProviderId = typeof ProviderId.Type

export const PROVIDERS = [
	{ strategy: "oauth_google", id: "google", label: "Google", icon: "GoogleIcon" },
	{ strategy: "oauth_github", id: "github", label: "GitHub", icon: "GithubIcon" },
] as const satisfies ReadonlyArray<{
	readonly strategy: "oauth_google" | "oauth_github"
	readonly id: ProviderId
	readonly label: string
	readonly icon: IconName
}>

export const providerOf = (id: ProviderId) =>
	Option.getOrElse(
		Arr.findFirst(PROVIDERS, (provider) => provider.id === id),
		() => PROVIDERS[0],
	)

const REDIRECT_URL = "/account?tab=connections"

export const ConnectionsModel = Schema.Struct({
	/** The provider row whose round trip or disconnect is in flight. */
	busy: Schema.NullOr(ProviderId),
	removing: Schema.NullOr(Schema.Struct({ accountId: Schema.String, provider: ProviderId })),
	isRemoveOpen: Schema.Boolean,
})
export type ConnectionsModel = typeof ConnectionsModel.Type

export const CONNECTIONS_ENTRY: ConnectionsModel = { busy: null, removing: null, isRemoveOpen: false }

export const ConnectionsMessage = UiSchema.TaggedEnum({
	ClickedConnect: { provider: ProviderId },
	ClickedRetry: { provider: ProviderId, accountId: Schema.String },
	/** `null` redirect: the provider gave no consent URL. */
	StartedRoundTrip: { provider: ProviderId, url: Schema.NullOr(Schema.String) },
	FailedStart: { error: Schema.String },
	ClickedDisconnect: { provider: ProviderId, accountId: Schema.String },
	ClosedRemove: {},
	ClickedConfirmDisconnect: {},
	SucceededDisconnect: { label: Schema.String },
	FailedDisconnect: { error: Schema.String },
})
export type ConnectionsMessage = typeof ConnectionsMessage.Type
const Msg = ConnectionsMessage

const redirectOf = (account: ClerkExternalAccountResource): string | null => {
	const url = account.verification?.externalVerificationRedirectURL
	return url === null || url === undefined ? null : url.toString()
}

const started = (provider: ProviderId) =>
	settledWith(
		(account: ClerkExternalAccountResource) =>
			Msg.StartedRoundTrip({ provider, url: redirectOf(account) }),
		(error) => Msg.FailedStart({ error }),
	)

/** Linking leaves the app: the provider runs its own consent screen, then comes back here. */
export class ConnectProvider extends Command.Service<ConnectProvider>()("account/ConnectProvider", {
	args: { provider: ProviderId },
	success: Msg,
}) {
	static readonly layer = this.toLayer(({ provider }) => {
		const { strategy, label } = providerOf(provider)
		return withUser(`Couldn't connect ${label}`, (user) =>
			user.createExternalAccount({ strategy, redirectUrl: REDIRECT_URL }),
		).pipe(started(provider))
	})
}

const withAccount = <A>(
	accountId: string,
	fallback: string,
	run: (account: ClerkExternalAccountResource) => Promise<A>,
	write = withUser<A>,
) =>
	write(fallback, (user) =>
		Option.match(
			Arr.findFirst(user.externalAccounts, (account) => account.id === accountId),
			{
				onNone: () => Promise.reject(new ClerkActionError({ message: fallback, cause: undefined })),
				onSome: run,
			},
		),
	)

/** An account that came back unverified runs the provider round trip again. */
export class ReauthorizeProvider extends Command.Service<ReauthorizeProvider>()(
	"account/ReauthorizeProvider",
	{
		args: { provider: ProviderId, accountId: Schema.String },
		success: Msg,
	},
) {
	static readonly layer = this.toLayer(({ provider, accountId }) =>
		withAccount(accountId, `Couldn't reconnect ${providerOf(provider).label}`, (account) =>
			account.reauthorize({ redirectUrl: REDIRECT_URL }),
		).pipe(started(provider)),
	)
}

/** Leaves for the provider's consent screen. */
export class FollowRedirect extends Command.Service<FollowRedirect>()("account/FollowRedirect", {
	args: { url: Schema.String },
}) {
	static readonly layer = this.toLayer(({ url }) =>
		Effect.sync(() => {
			window.location.href = url
		}),
	)
}

export class DisconnectProvider extends Command.Service<DisconnectProvider>()("account/DisconnectProvider", {
	args: { accountId: Schema.String, label: Schema.String },
	success: Msg,
	invalidates: () => [AccountUserTag],
}) {
	static readonly layer = this.toLayer(({ accountId, label }) =>
		withAccount(
			accountId,
			`Couldn't disconnect ${label}`,
			(account) => account.destroy(),
			withUserReverified,
		).pipe(
			settledWith(
				() => Msg.SucceededDisconnect({ label }),
				(error) => Msg.FailedDisconnect({ error }),
			),
		),
	)
}

export const ConnectionsTabDef = Html.component({
	name: "AccountConnectionsTab",
	props: Schema.Struct({}),
	model: ConnectionsModel,
	message: Msg,
	queries: { user: { query: ReadAccountUser, args: () => ({}) } },
})

type H = Html.H<ConnectionsMessage>
type Impl = Parameters<typeof ConnectionsTabDef.make>[0]

const ProviderLine = (
	h: H,
	model: ConnectionsModel,
	user: AccountUser,
	provider: (typeof PROVIDERS)[number],
) => {
	const account = Option.getOrUndefined(
		Arr.findFirst(user.externalAccounts, (entry) => entry.provider === provider.id),
	)
	const isBusy = model.busy === provider.id
	const ids = {
		control: `connection-${provider.id}`,
		label: `connection-${provider.id}-label`,
		description: `connection-${provider.id}-description`,
	}
	return SettingRow(h, {
		ids,
		className: "p-4",
		icon: Typography(h, { tone: "muted", as: "div" }).children(Icon(h, provider.icon, { size: 18 })),
		label: HStack(h, { gap: "1.5", as: "span" }).children(
			provider.label,
			account !== undefined &&
				!account.isVerified &&
				Badge(h, { variant: "meta" }).children("Incomplete"),
		),
		description: Typography(h, { truncate: true, className: "block" }).children(
			account === undefined
				? `Connect your ${provider.label} account`
				: account.emailAddress || account.username || "Connected",
		),
		control:
			account === undefined
				? [
						Button(h, { variant: "outline", size: "sm", isLoading: isBusy }, ["Connect"]).on(
							"click",
							Msg.ClickedConnect({ provider: provider.id }),
						),
					]
				: [
						...(account.isVerified
							? []
							: [
									Button(h, { variant: "outline", size: "sm", isDisabled: isBusy }, [
										"Try again",
									]).on(
										"click",
										Msg.ClickedRetry({ provider: provider.id, accountId: account.id }),
									),
								]),
						Button(h, { variant: "outline", size: "sm", isDisabled: isBusy }, ["Disconnect"]).on(
							"click",
							Msg.ClickedDisconnect({ provider: provider.id, accountId: account.id }),
						),
					],
	})
}

const Loaded = (h: H, model: ConnectionsModel, user: AccountUser) => {
	const label = model.removing === null ? undefined : providerOf(model.removing.provider).label
	return SettingsSections(h, [
		SettingsSection(
			h,
			{
				id: "account-connections",
				title: "Connected accounts",
				description: [
					"Sign in to Maple with a provider you already use. Disconnecting one removes it as a sign-in method.",
				],
				padded: false,
			},
			[
				h.div
					.class("divide-y")
					.children(Arr.map(PROVIDERS, (provider) => ProviderLine(h, model, user, provider))),
			],
		),
		ConfirmDialog(h, {
			id: "account-disconnect",
			open: model.isRemoveOpen,
			onClose: Msg.ClosedRemove(),
			title: `Disconnect ${label}?`,
			description: `You will no longer be able to sign in to Maple with ${label}. Make sure you still have a password, a passkey or another connected account first.`,
			confirmLabel: "Disconnect",
			isPending: model.busy !== null,
			onConfirm: Msg.ClickedConfirmDisconnect(),
		}),
	])
}

export const connectionsTabImpl: Impl = {
	init: ($) => $.set(CONNECTIONS_ENTRY),
	update: {
		ClickedConnect: ($, { provider }) =>
			$.model.busy !== null
				? $.model
				: $.evolve({ busy: provider }).run(ConnectProvider.make({ provider })),
		ClickedRetry: ($, { provider, accountId }) =>
			$.model.busy !== null
				? $.model
				: $.evolve({ busy: provider }).run(ReauthorizeProvider.make({ provider, accountId })),
		StartedRoundTrip: ($, { provider, url }) =>
			url === null
				? $.evolve({ busy: null }).run(
						...failureToasts(`${providerOf(provider).label} did not return a sign-in URL`),
					)
				: $.run(FollowRedirect.make({ url })),
		FailedStart: ($, { error }) => $.evolve({ busy: null }).run(...failureToasts(error)),
		ClickedDisconnect: ($, { provider, accountId }) =>
			$.evolve({ removing: { accountId, provider }, isRemoveOpen: true }),
		ClosedRemove: ($) => ($.model.busy !== null ? $.model : $.evolve({ isRemoveOpen: false })),
		ClickedConfirmDisconnect: ($) => {
			const removing = $.model.removing
			return removing === null || $.model.busy !== null
				? $.model
				: $.evolve({ busy: removing.provider }).run(
						DisconnectProvider.make({
							accountId: removing.accountId,
							label: providerOf(removing.provider).label,
						}),
					)
		},
		SucceededDisconnect: ($, { label }) =>
			$.evolve({ busy: null, removing: null, isRemoveOpen: false }).run(
				successToast(`${label} disconnected`),
			),
		FailedDisconnect: ($, { error }) => $.evolve({ busy: null }).run(...failureToasts(error)),
	},
	view: (h, model) => {
		const user = userOf(h.queries)
		return user === null ? AccountSectionSkeleton(h) : Loaded(h, model, user)
	},
}

export const ConnectionsTab = ConnectionsTabDef.make(connectionsTabImpl)

export const connectionsTabLayers = [
	ConnectProvider.layer,
	ReauthorizeProvider.layer,
	FollowRedirect.layer,
	DisconnectProvider.layer,
] as const
