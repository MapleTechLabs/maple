// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The Email addresses tab: add and verify one, set the primary, remove the others. */
import { Command, UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"
import { Button } from "@maple/views/kit/Button"
import { ConfirmDialog } from "@maple/views/kit/ConfirmDialog"
import { Badge } from "@maple/views/kit/Display"
import { FormDialog } from "@maple/views/kit/FormDialog"
import { Icon } from "@maple/views/kit/Icon"
import type { MenuEntry } from "@maple/views/kit/MenuView"
import * as OtpField from "@maple/views/kit/OtpField"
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
import { TruncatedText } from "@maple/views/kit/TruncatedText"
import { typographyClass } from "@maple/views/ui/typography.helpers"
import { Array as Arr, Effect, Option, Schema, String as Str } from "effect"
import {
	ClerkActionError,
	type ClerkEmailAddressResource,
	clerkTry,
	type ClerkUserResource,
} from "../../../../platform/clerk"
import { AccountSectionSkeleton } from "../../../kit/AccountSkeleton"
import { SettingsSection, SettingsSections } from "../../../kit/SettingsSection"
import { StatusBadge } from "../../../kit/StatusBadge"
import { settledWith, withUser, withUserReverified } from "./clerk-write"
import { CodeField, editCode, initCode, isCodeComplete } from "./code-field"
import {
	AccountTextField,
	AccountUserTag,
	failureToasts,
	ReadAccountUser,
	successToast,
	userOf,
} from "./shared"
import { AccountEmail, type AccountUser } from "./user"

export const AddStep = Schema.Union([
	Schema.TaggedStruct("Email", { value: Schema.String }),
	Schema.TaggedStruct("Code", { addressId: Schema.String, email: Schema.String }),
])
export type AddStep = typeof AddStep.Type

const CODE_ID = "account-email-code"

export const EmailsModel = Schema.Struct({
	isAddOpen: Schema.Boolean,
	add: AddStep,
	code: OtpField.Model,
	isBusy: Schema.Boolean,
	removing: Schema.NullOr(AccountEmail),
	isRemoveOpen: Schema.Boolean,
})
export type EmailsModel = typeof EmailsModel.Type

export const EMAILS_ENTRY: EmailsModel = {
	isAddOpen: false,
	add: { _tag: "Email", value: "" },
	code: initCode(CODE_ID),
	isBusy: false,
	removing: null,
	isRemoveOpen: false,
}

export const EmailsMessage = UiSchema.TaggedEnum({
	ClickedAdd: {},
	ClosedAdd: {},
	ChangedEmail: { value: Schema.String },
	SubmittedAdd: {},
	CreatedEmail: { addressId: Schema.String, email: Schema.String },
	EditedCode: { edit: OtpField.OtpEdit },
	FocusedSlot: {},
	Verified: {},
	PickedRowAction: { id: Schema.String, value: Schema.String },
	PreparedVerification: { addressId: Schema.String, email: Schema.String },
	SetPrimary: { email: Schema.String },
	ClosedRemove: {},
	ClickedConfirmRemove: {},
	Removed: {},
	Failed: { error: Schema.String },
})
export type EmailsMessage = typeof EmailsMessage.Type
const Msg = EmailsMessage

const failed = (error: string) => Msg.Failed({ error })

/** The address resource behind a row, looked up on the user when the write runs. */
const withAddress = <A>(
	addressId: string,
	fallback: string,
	run: (address: ClerkEmailAddressResource, user: ClerkUserResource) => Promise<A>,
	write = withUser<A>,
) =>
	write(fallback, (user) =>
		Option.match(
			Arr.findFirst(user.emailAddresses, (address) => address.id === addressId),
			{
				onNone: () => Promise.reject(new ClerkActionError({ message: fallback, cause: undefined })),
				onSome: (address) => run(address, user),
			},
		),
	)

export class CreateEmail extends Command.Service<CreateEmail>()("account/CreateEmail", {
	args: { email: Schema.String },
	success: Msg,
	invalidates: () => [AccountUserTag],
}) {
	static readonly layer = this.toLayer(({ email }) =>
		withUserReverified("Couldn't add email address", (user) => user.createEmailAddress({ email })).pipe(
			Effect.tap((address) =>
				clerkTry("Couldn't add email address", () =>
					address.prepareVerification({ strategy: "email_code" }),
				),
			),
			settledWith(
				(address) => Msg.CreatedEmail({ addressId: address.id, email: address.emailAddress }),
				failed,
			),
		),
	)
}

export class VerifyEmail extends Command.Service<VerifyEmail>()("account/VerifyEmail", {
	args: { addressId: Schema.String, code: Schema.String },
	success: Msg,
	invalidates: () => [AccountUserTag],
}) {
	static readonly layer = this.toLayer(({ addressId, code }) =>
		withAddress(addressId, "That code did not match", (address) =>
			address.attemptVerification({ code }),
		).pipe(settledWith(() => Msg.Verified(), failed)),
	)
}

/** Re-opens the code step for an address added earlier but never verified. */
export class PrepareVerification extends Command.Service<PrepareVerification>()(
	"account/PrepareVerification",
	{
		args: { addressId: Schema.String, email: Schema.String },
		success: Msg,
	},
) {
	static readonly layer = this.toLayer(({ addressId, email }) =>
		withAddress(addressId, "Couldn't send a verification code", (address) =>
			address.prepareVerification({ strategy: "email_code" }),
		).pipe(settledWith(() => Msg.PreparedVerification({ addressId, email }), failed)),
	)
}

/** Primary is a property of the user: Clerk has no `emailAddress.setPrimary()`. */
export class SetPrimaryEmail extends Command.Service<SetPrimaryEmail>()("account/SetPrimaryEmail", {
	args: { addressId: Schema.String, email: Schema.String },
	success: Msg,
	invalidates: () => [AccountUserTag],
}) {
	static readonly layer = this.toLayer(({ addressId, email }) =>
		withUser("Couldn't change your primary email", (user) =>
			user.update({ primaryEmailAddressId: addressId }),
		).pipe(settledWith(() => Msg.SetPrimary({ email }), failed)),
	)
}

export class RemoveEmail extends Command.Service<RemoveEmail>()("account/RemoveEmail", {
	args: { addressId: Schema.String },
	success: Msg,
	invalidates: () => [AccountUserTag],
}) {
	static readonly layer = this.toLayer(({ addressId }) =>
		withAddress(
			addressId,
			"Couldn't remove email address",
			(address) => address.destroy(),
			withUserReverified,
		).pipe(settledWith(() => Msg.Removed(), failed)),
	)
}

/** Clerk requires one verified address, so the primary and the last verified one stay. */
export const canRemove = (
	user: { readonly primaryEmailAddressId: string | null; readonly emails: ReadonlyArray<AccountEmail> },
	address: AccountEmail,
): boolean => {
	const verifiedCount = Arr.filter(user.emails, (email) => email.isVerified).length
	const isPrimary = address.id === user.primaryEmailAddressId
	return !isPrimary && !(address.isVerified && verifiedCount === 1)
}

export const EmailsTabDef = Html.component({
	name: "AccountEmailsTab",
	props: Schema.Struct({}),
	model: EmailsModel,
	message: Msg,
	queries: { user: { query: ReadAccountUser, args: () => ({}) } },
})

type H = Html.H<EmailsMessage>
type Impl = Parameters<typeof EmailsTabDef.make>[0]

const rowEntries = (
	model: EmailsModel,
	user: AccountUser,
	address: AccountEmail,
): ReadonlyArray<MenuEntry<EmailsMessage>> => {
	const isPrimary = address.id === user.primaryEmailAddressId
	return [
		...(address.isVerified
			? []
			: [
					{
						_tag: "Item",
						value: "verify",
						label: "Verify",
						icon: "EnvelopeIcon",
						isDisabled: model.isBusy,
					} as const,
				]),
		...(!isPrimary && address.isVerified
			? [
					{
						_tag: "Item",
						value: "primary",
						label: "Set as primary",
						icon: "CircleCheckIcon",
						isDisabled: model.isBusy,
					} as const,
				]
			: []),
		{
			_tag: "Item",
			value: "remove",
			label: "Remove",
			icon: "TrashIcon",
			variant: "destructive",
			isDisabled: model.isBusy || !canRemove(user, address),
		},
	]
}

const EmailLine = (h: H, model: EmailsModel, user: AccountUser, address: AccountEmail) => {
	const isPrimary = address.id === user.primaryEmailAddressId
	const menuId = `email-actions-${address.id}`
	return TableRow(h)
		.key(address.id)
		.children(
			TruncatedTableCell(h, typographyClass({ size: "xs", weight: "medium" })).children(
				TruncatedText(h, { text: address.email }),
			),
			TableCell(h).children(
				HStack(h, { gap: "1.5" }).children(
					isPrimary && Badge(h, { variant: "secondary" }).children("Primary"),
					StatusBadge(h, address.isVerified ? "verified" : "unverified"),
				),
			),
			TableCell(h).children(
				RowActionsMenu(h, {
					key: menuId,
					id: menuId,
					label: `Actions for ${address.email}`,
					entries: rowEntries(model, user, address),
					onEmit: (event) =>
						event._tag === "SelectedItem"
							? Msg.PickedRowAction({ id: address.id, value: event.value })
							: undefined,
				}),
			),
		)
}

const AddDialog = (h: H, model: EmailsModel) => {
	const add = model.add
	const shared = {
		id: "account-add-email",
		open: model.isAddOpen,
		onClose: Msg.ClosedAdd(),
		isPending: model.isBusy,
		onSubmit: Msg.SubmittedAdd(),
	}
	return add._tag === "Code"
		? FormDialog(h, {
				...shared,
				title: `Verify ${add.email}`,
				description: "Enter the six-digit code we just emailed to that address.",
				submitLabel: "Verify",
				isSubmitDisabled: OtpField.valueOf(model.code).length < 6,
				fields: [
					CodeField(h, {
						model: model.code,
						label: "Verification code",
						onEdit: (edit) => Msg.EditedCode({ edit }),
					}),
				],
			})
		: FormDialog(h, {
				...shared,
				title: "Add an email address",
				description: "We will send a six-digit code to confirm you own it.",
				submitLabel: "Send code",
				isSubmitDisabled: Str.trim(add.value).length === 0,
				fields: [
					AccountTextField(h, {
						id: "account-new-email",
						label: "Email address",
						value: add.value,
						type: "email",
						autoComplete: "email",
						placeholder: "you@example.com",
						isDisabled: model.isBusy,
						onInput: (value) => Msg.ChangedEmail({ value }),
					}),
				],
			})
}

const Loaded = (h: H, model: EmailsModel, user: AccountUser) =>
	SettingsSections(h, [
		SettingsSection(
			h,
			{
				id: "account-emails",
				title: "Email addresses",
				description: [
					"Your primary address receives sign-in codes, alerts and digests. Others can be used to sign in.",
				],
				padded: false,
				actions: Button(h, { size: "sm" }, [
					Icon(h, "PlusIcon").attr("data-icon", "inline-start"),
					"Add email",
				]).on("click", Msg.ClickedAdd()),
			},
			[
				Table(h).children(
					TableHeader(h).children(
						TableRow(h).children(
							TableHead(h, ["Email"]),
							TableHead(h, ["Status"]),
							TableHead(h, [], "w-10"),
						),
					),
					TableBody(h).children(
						Arr.map(user.emails, (address) => EmailLine(h, model, user, address)),
					),
				),
			],
		),
		AddDialog(h, model),
		ConfirmDialog(h, {
			id: "account-remove-email",
			open: model.isRemoveOpen,
			onClose: Msg.ClosedRemove(),
			title: "Remove email address?",
			description: `${model.removing?.email ?? ""} can no longer be used to sign in or receive notifications from Maple.`,
			confirmLabel: "Remove email",
			isPending: model.isBusy,
			onConfirm: Msg.ClickedConfirmRemove(),
		}),
	])

type Dollar = Parameters<Extract<Impl["update"], { readonly ClickedAdd: unknown }>["ClickedAdd"]>[0]

const verify = ($: Dollar, code: OtpField.Model) =>
	$.model.add._tag !== "Code" || OtpField.valueOf(code).length < 6 || $.model.isBusy
		? $.evolve({ code })
		: $.evolve({ code, isBusy: true }).run(
				VerifyEmail.make({ addressId: $.model.add.addressId, code: OtpField.valueOf(code) }),
			)

const codeStep = (addressId: string, email: string): AddStep => ({ _tag: "Code", addressId, email })

export const emailsTabImpl: Impl = {
	init: ($) => $.set(EMAILS_ENTRY),
	update: {
		ClickedAdd: ($) =>
			$.evolve({ isAddOpen: true, add: { _tag: "Email", value: "" }, code: initCode(CODE_ID) }),
		ClosedAdd: ($) => ($.model.isBusy ? $.model : $.evolve({ isAddOpen: false })),
		ChangedEmail: ($, { value }) => $.evolve({ add: { _tag: "Email", value } }),
		SubmittedAdd: ($) => {
			if ($.model.add._tag === "Code") return verify($, $.model.code)
			const email = Str.trim($.model.add.value)
			return email.length === 0 || $.model.isBusy
				? $.model
				: $.evolve({ isBusy: true }).run(CreateEmail.make({ email }))
		},
		CreatedEmail: ($, { addressId, email }) =>
			$.evolve({ isBusy: false, add: codeStep(addressId, email), code: initCode(CODE_ID) }),
		// The sixth digit submits.
		EditedCode: ($, { edit }) => {
			const step = editCode($.model.code, edit, Msg.FocusedSlot())
			return !isCodeComplete($.model.code) && isCodeComplete(step.model)
				? verify($, step.model).run(...step.commands)
				: $.evolve({ code: step.model }).run(...step.commands)
		},
		FocusedSlot: ($) => $.model,
		Verified: ($) =>
			$.evolve({ isBusy: false, isAddOpen: false }).run(successToast("Email address verified")),
		PickedRowAction: ($, { id, value }) =>
			Option.match(
				Option.flatMap(Option.fromNullishOr(userOf($.queries)), (user) =>
					Arr.findFirst(user.emails, (email) => email.id === id),
				),
				{
					onNone: () => $.model,
					onSome: (row) =>
						$.model.isBusy
							? $.model
							: value === "verify"
								? $.evolve({ isBusy: true }).run(
										PrepareVerification.make({ addressId: row.id, email: row.email }),
									)
								: value === "primary"
									? $.evolve({ isBusy: true }).run(
											SetPrimaryEmail.make({ addressId: row.id, email: row.email }),
										)
									: $.evolve({ removing: row, isRemoveOpen: true }),
				},
			),
		PreparedVerification: ($, { addressId, email }) =>
			$.evolve({
				isBusy: false,
				add: codeStep(addressId, email),
				code: initCode(CODE_ID),
				isAddOpen: true,
			}),
		SetPrimary: ($, { email }) =>
			$.evolve({ isBusy: false }).run(successToast(`${email} is now your primary email`)),
		ClosedRemove: ($) => ($.model.isBusy ? $.model : $.evolve({ isRemoveOpen: false })),
		ClickedConfirmRemove: ($) =>
			$.model.removing === null || $.model.isBusy
				? $.model
				: $.evolve({ isBusy: true }).run(RemoveEmail.make({ addressId: $.model.removing.id })),
		Removed: ($) =>
			$.evolve({ isBusy: false, removing: null, isRemoveOpen: false }).run(
				successToast("Email address removed"),
			),
		Failed: ($, { error }) => $.evolve({ isBusy: false }).run(...failureToasts(error)),
	},
	view: (h, model) => {
		const user = userOf(h.queries)
		return user === null ? AccountSectionSkeleton(h) : Loaded(h, model, user)
	},
}

export const EmailsTab = EmailsTabDef.make(emailsTabImpl)

export const emailsTabLayers = [
	CreateEmail.layer,
	VerifyEmail.layer,
	PrepareVerification.layer,
	SetPrimaryEmail.layer,
	RemoveEmail.layer,
] as const
