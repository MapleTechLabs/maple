/** The Passkeys tab: add one, rename or remove the ones registered. */
import { Command, Query, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { formatDateInTimezone } from "@maple/ui/lib/timezone-format"
import { Button } from "@maple/views/kit/Button"
import { ConfirmDialog } from "@maple/views/kit/ConfirmDialog"
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@maple/views/kit/Empty"
import { FormDialog } from "@maple/views/kit/FormDialog"
import { Icon } from "@maple/views/kit/Icon"
import { RowActionsMenu } from "@maple/views/kit/RowActionsMenu"
import { HStack } from "@maple/views/kit/Stack"
import {
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
	TruncatedTableCell,
} from "@maple/views/kit/Table"
import { Timestamp } from "@maple/views/kit/Timestamp"
import { TruncatedText } from "@maple/views/kit/TruncatedText"
import { Typography } from "@maple/views/kit/Typography"
import { typographyClass } from "@maple/views/kit/typography.helpers"
import { Array as Arr, Effect, Option, Schema, String as Str } from "effect"
import { AsyncResult } from "effect/reactivity"
import { ClerkActionError, type ClerkPasskeyResource } from "../../../platform/clerk"
import { SettingsSection, SettingsSections } from "../../../kit/SettingsSection"
import { settledWith, withUser, withUserReverified } from "./clerk-write"
import {
	AccountTextField,
	accountUserFallback,
	AccountUserTag,
	failureToasts,
	ReadAccountUser,
	RetryAccountUser,
	successToast,
	userOf,
} from "./shared"
import { AccountPasskey, type AccountUser } from "./user"

/** Whether `PublicKeyCredential` is on `window`. */
export class ReadPasskeySupport extends Query.Service<ReadPasskeySupport>()("maple/ReadPasskeySupport", {
	success: Schema.Boolean,
	staleTime: "Infinity",
}) {
	static readonly layer = this.toLayer(() => Effect.sync(() => "PublicKeyCredential" in window))
}

export const PasskeysModel = Schema.Struct({
	isBusy: Schema.Boolean,
	renaming: Schema.NullOr(Schema.Struct({ id: Schema.String, name: Schema.String })),
	isRenameOpen: Schema.Boolean,
	removing: Schema.NullOr(AccountPasskey),
	isRemoveOpen: Schema.Boolean,
})
export type PasskeysModel = typeof PasskeysModel.Type

export const PASSKEYS_ENTRY: PasskeysModel = {
	isBusy: false,
	renaming: null,
	isRenameOpen: false,
	removing: null,
	isRemoveOpen: false,
}

export const PasskeysMessage = UiSchema.TaggedEnum({
	ClickedRetryUser: {},
	ClickedAdd: {},
	PickedRowAction: { id: Schema.String, value: Schema.String },
	ClosedRename: {},
	ChangedName: { value: Schema.String },
	SubmittedRename: {},
	ClosedRemove: {},
	ClickedConfirmRemove: {},
	/** A write succeeded: the toast to show. */
	Succeeded: { title: Schema.String },
	Failed: { error: Schema.String },
})
export type PasskeysMessage = typeof PasskeysMessage.Type
const Msg = PasskeysMessage

const withPasskey = <A>(
	id: string,
	fallback: string,
	run: (passkey: ClerkPasskeyResource) => Promise<A>,
	write = withUser<A>,
) =>
	write(fallback, (user) =>
		Option.match(
			Arr.findFirst(user.passkeys, (passkey) => passkey.id === id),
			{
				onNone: () => Promise.reject(new ClerkActionError({ message: fallback, cause: undefined })),
				onSome: run,
			},
		),
	)

const outcome = (title: string) =>
	settledWith(
		() => Msg.Succeeded({ title }),
		(error) => Msg.Failed({ error }),
	)

/** `createPasskey()` takes no name: Clerk derives one from the authenticator. */
export class CreatePasskey extends Command.Service<CreatePasskey>()("account/CreatePasskey", {
	success: Msg,
	invalidates: () => [AccountUserTag],
}) {
	static readonly layer = this.toLayer(() =>
		withUserReverified("Couldn't add a passkey", (user) => user.createPasskey()).pipe(
			outcome("Passkey added"),
		),
	)
}

export class RenamePasskey extends Command.Service<RenamePasskey>()("account/RenamePasskey", {
	args: { id: Schema.String, name: Schema.String },
	success: Msg,
	invalidates: () => [AccountUserTag],
}) {
	static readonly layer = this.toLayer(({ id, name }) =>
		withPasskey(id, "Couldn't rename passkey", (passkey) => passkey.update({ name })).pipe(
			outcome("Passkey renamed"),
		),
	)
}

export class RemovePasskey extends Command.Service<RemovePasskey>()("account/RemovePasskey", {
	args: { id: Schema.String },
	success: Msg,
	invalidates: () => [AccountUserTag],
}) {
	static readonly layer = this.toLayer(({ id }) =>
		withPasskey(id, "Couldn't remove passkey", (passkey) => passkey.delete(), withUserReverified).pipe(
			outcome("Passkey removed"),
		),
	)
}

export const PasskeysTabDef = Html.component({
	name: "AccountPasskeysTab",
	props: Schema.Struct({ nowMs: Schema.Number, timeZone: Schema.String }),
	model: PasskeysModel,
	message: Msg,
	queries: {
		user: { query: ReadAccountUser, args: () => ({}) },
		isSupported: { query: ReadPasskeySupport, args: () => ({}) },
	},
})

type H = Html.H<PasskeysMessage>
type Impl = Parameters<typeof PasskeysTabDef.make>[0]
type Inputs = Readonly<{ timeZone: string; nowMs: number }>

const AddButton = (h: H, isDisabled: boolean) => {
	const button = Button(h, { size: "sm", isDisabled }, [
		Icon(h, "PlusIcon").attr("data-icon", "inline-start"),
		"Add passkey",
	])
	return isDisabled ? button : button.on("click", Msg.ClickedAdd())
}

const PasskeyLine = (h: H, model: PasskeysModel, passkey: AccountPasskey, inputs: Inputs) => {
	const menuId = `passkey-actions-${passkey.id}`
	const date = (ms: number) =>
		Timestamp(h, {
			value: ms,
			timeZone: inputs.timeZone,
			nowMs: inputs.nowMs,
			label: formatDateInTimezone(ms, { timeZone: inputs.timeZone }),
		})
	return TableRow(h)
		.key(passkey.id)
		.children(
			TruncatedTableCell(h).children(
				HStack(h, { gap: "2.5" }).children(
					Icon(h, "FingerprintIcon", { size: 16, className: "shrink-0 text-muted-foreground" }),
					TruncatedText(h, {
						text: passkey.name || "Unnamed passkey",
						className: typographyClass({ size: "xs", weight: "medium" }),
					}),
				),
			),
			TableCell(h, typographyClass({ size: "xs", tone: "muted" })).children(date(passkey.createdAtMs)),
			TableCell(h, typographyClass({ size: "xs", tone: "muted" })).children(
				passkey.lastUsedAtMs === null ? "Never" : date(passkey.lastUsedAtMs),
			),
			TableCell(h).children(
				RowActionsMenu(h, {
					key: menuId,
					id: menuId,
					label: `Actions for ${passkey.name ?? "passkey"}`,
					entries: [
						{
							_tag: "Item",
							value: "rename",
							label: "Rename",
							icon: "PencilIcon",
							isDisabled: model.isBusy,
						},
						{
							_tag: "Item",
							value: "remove",
							label: "Remove",
							icon: "TrashIcon",
							variant: "destructive",
							isDisabled: model.isBusy,
						},
					],
					onEmit: (event) =>
						event._tag === "SelectedItem"
							? Msg.PickedRowAction({ id: passkey.id, value: event.value })
							: undefined,
				}),
			),
		)
}

const UnsupportedNote = (h: H) =>
	Typography(h, { size: "sm", tone: "muted", as: "p" }).children(
		"This browser does not support passkeys. Open Maple in a recent version of Chrome, Safari, Edge or Firefox over HTTPS to register one.",
	)

const Body = (h: H, model: PasskeysModel, user: AccountUser, isSupported: boolean, inputs: Inputs) => {
	if (user.passkeys.length === 0 && !isSupported) return UnsupportedNote(h)
	if (user.passkeys.length === 0)
		return Empty(h).children(
			EmptyHeader(h).children(
				EmptyMedia(h).children(Icon(h, "FingerprintIcon", { size: 20 })),
				EmptyTitle(h).children("No passkeys"),
				EmptyDescription(h).children("Add one to sign in without typing a password."),
			),
			AddButton(h, model.isBusy),
		)
	return Table(h).children(
		TableHeader(h).children(
			TableRow(h).children(
				TableHead(h, ["Name"]),
				TableHead(h, ["Added"]),
				TableHead(h, ["Last used"]),
				TableHead(h, [], "w-10"),
			),
		),
		TableBody(h).children(Arr.map(user.passkeys, (passkey) => PasskeyLine(h, model, passkey, inputs))),
	)
}

const Loaded = (h: H, model: PasskeysModel, user: AccountUser, isSupported: boolean, inputs: Inputs) =>
	SettingsSections(h, [
		SettingsSection(
			h,
			{
				id: "account-passkeys",
				title: "Passkeys",
				description: [
					"Sign in with Touch ID, Windows Hello, a phone or a hardware key instead of a password.",
				],
				padded: user.passkeys.length === 0,
				actions: AddButton(h, model.isBusy || !isSupported),
			},
			[
				Body(h, model, user, isSupported, inputs),
				// Passkeys made elsewhere can still be renamed and removed here.
				...(!isSupported && user.passkeys.length > 0
					? [h.div.class("border-t p-4").children(UnsupportedNote(h))]
					: []),
			],
		),
		FormDialog(h, {
			id: "passkey-rename",
			open: model.isRenameOpen,
			onClose: Msg.ClosedRename(),
			title: "Rename passkey",
			description: 'Give it a name you will recognize, like "MacBook Touch ID".',
			onSubmit: Msg.SubmittedRename(),
			submitLabel: "Save changes",
			isPending: model.isBusy,
			isSubmitDisabled: model.renaming === null || Str.trim(model.renaming.name).length === 0,
			fields: [
				AccountTextField(h, {
					id: "passkey-name",
					label: "Name",
					value: model.renaming?.name ?? "",
					autoComplete: "off",
					isDisabled: model.isBusy,
					onInput: (value) => Msg.ChangedName({ value }),
				}),
			],
		}),
		ConfirmDialog(h, {
			id: "passkey-remove",
			open: model.isRemoveOpen,
			onClose: Msg.ClosedRemove(),
			title: "Remove passkey?",
			description: `${model.removing?.name ?? "This passkey"} can no longer be used to sign in. The credential stays on your device until you delete it there too.`,
			confirmLabel: "Remove passkey",
			isPending: model.isBusy,
			onConfirm: Msg.ClickedConfirmRemove(),
		}),
	])

export const passkeysTabImpl: Impl = {
	init: ($) => $.set(PASSKEYS_ENTRY),
	update: {
		ClickedRetryUser: ($) => $.run(RetryAccountUser.make({})),
		ClickedAdd: ($) =>
			$.model.isBusy || !AsyncResult.isSuccess($.queries.isSupported) || !$.queries.isSupported.value
				? $.model
				: $.evolve({ isBusy: true }).run(CreatePasskey.make({})),
		PickedRowAction: ($, { id, value }) =>
			Option.match(
				Option.flatMap(Option.fromNullishOr(userOf($.queries)), (user) =>
					Arr.findFirst(user.passkeys, (passkey) => passkey.id === id),
				),
				{
					onNone: () => $.model,
					onSome: (passkey) =>
						$.model.isBusy
							? $.model
							: value === "rename"
								? $.evolve({
										renaming: { id: passkey.id, name: passkey.name ?? "" },
										isRenameOpen: true,
									})
								: $.evolve({ removing: passkey, isRemoveOpen: true }),
				},
			),
		ClosedRename: ($) => ($.model.isBusy ? $.model : $.evolve({ isRenameOpen: false })),
		ChangedName: ($, { value }) =>
			$.model.renaming === null
				? $.model
				: $.evolve({ renaming: { ...$.model.renaming, name: value } }),
		SubmittedRename: ($) => {
			const renaming = $.model.renaming
			const name = renaming === null ? "" : Str.trim(renaming.name)
			return renaming === null || name.length === 0 || $.model.isBusy
				? $.model
				: $.evolve({ isBusy: true }).run(RenamePasskey.make({ id: renaming.id, name }))
		},
		ClosedRemove: ($) => ($.model.isBusy ? $.model : $.evolve({ isRemoveOpen: false })),
		ClickedConfirmRemove: ($) =>
			$.model.removing === null || $.model.isBusy
				? $.model
				: $.evolve({ isBusy: true }).run(RemovePasskey.make({ id: $.model.removing.id })),
		Succeeded: ($, { title }) =>
			$.evolve({
				isBusy: false,
				isRenameOpen: false,
				isRemoveOpen: false,
				...($.model.isRemoveOpen && { removing: null }),
			}).run(successToast(title)),
		Failed: ($, { error }) => $.evolve({ isBusy: false }).run(...failureToasts(error)),
	},
	view: (h, model) => {
		const user = userOf(h.queries)
		const isSupported = AsyncResult.isSuccess(h.queries.isSupported) ? h.queries.isSupported.value : true
		return user === null
			? accountUserFallback(h, h.queries, Msg.ClickedRetryUser())
			: Loaded(h, model, user, isSupported, h.props)
	},
}

export const PasskeysTab = PasskeysTabDef.make(passkeysTabImpl)

export const passkeysTabLayers = [
	ReadPasskeySupport.layer,
	CreatePasskey.layer,
	RenamePasskey.layer,
	RemovePasskey.layer,
] as const
