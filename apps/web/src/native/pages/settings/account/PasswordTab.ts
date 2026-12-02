// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The Password tab: change (or first set) the password, optionally signing other devices out. */
import { Command, UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"
import { Button } from "@maple/views/kit/Button"
import { FieldError } from "@maple/views/kit/Field"
import { HStack } from "@maple/views/kit/Stack"
import { Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import { AccountSectionSkeleton } from "../../../kit/AccountSkeleton"
import { SettingsSection, SettingsSections } from "../../../kit/SettingsSection"
import { SwitchRow } from "../../../kit/SwitchRow"
import { settledWith, withUserReverified } from "./clerk-write"
import {
	AccountTextField,
	AccountUserTag,
	failureToasts,
	fieldIds,
	ReadAccountUser,
	stateFor,
	successToast,
} from "./shared"
import type { AccountUser } from "./user"

export const MIN_PASSWORD_LENGTH = 8

export const PasswordField = Schema.Literals(["current", "next", "confirm"])
export type PasswordField = typeof PasswordField.Type

export const PasswordModel = Schema.Struct({
	current: Schema.String,
	next: Schema.String,
	confirm: Schema.String,
	isSigningOutOthers: Schema.Boolean,
	isSaving: Schema.Boolean,
})
export type PasswordModel = typeof PasswordModel.Type

export const PASSWORD_ENTRY: PasswordModel = {
	current: "",
	next: "",
	confirm: "",
	isSigningOutOthers: true,
	isSaving: false,
}

export const PasswordMessage = UiSchema.TaggedEnum({
	ChangedPassword: { field: PasswordField, value: Schema.String },
	ToggledSignOutOthers: {},
	ClickedSubmit: {},
	SucceededSubmit: { hadPassword: Schema.Boolean },
	FailedSubmit: { error: Schema.String },
})
export type PasswordMessage = typeof PasswordMessage.Type
const Msg = PasswordMessage

export class UpdatePassword extends Command.Service<UpdatePassword>()("account/UpdatePassword", {
	args: {
		newPassword: Schema.String,
		currentPassword: Schema.optional(Schema.String),
		signOutOfOtherSessions: Schema.Boolean,
	},
	success: Msg,
	invalidates: () => [AccountUserTag],
}) {
	static readonly layer = this.toLayer(({ newPassword, currentPassword, signOutOfOtherSessions }) =>
		withUserReverified("Couldn't update your password", (user) =>
			user.updatePassword({
				newPassword,
				// Clerk rejects `currentPassword` on an account that has none yet.
				...(currentPassword !== undefined && { currentPassword }),
				signOutOfOtherSessions,
			}),
		).pipe(
			settledWith(
				() => Msg.SucceededSubmit({ hadPassword: currentPassword !== undefined }),
				(error) => Msg.FailedSubmit({ error }),
			),
		),
	)
}

export const hasPasswordOf = (user: AccountUser | null): boolean => user?.passwordEnabled ?? false
export const isTooShort = (model: PasswordModel): boolean =>
	model.next.length > 0 && model.next.length < MIN_PASSWORD_LENGTH
export const isMismatch = (model: PasswordModel): boolean =>
	model.confirm.length > 0 && model.confirm !== model.next
export const canSubmit = (model: PasswordModel, user: AccountUser | null): boolean =>
	model.next.length >= MIN_PASSWORD_LENGTH &&
	model.confirm === model.next &&
	(!hasPasswordOf(user) || model.current.length > 0)

export const PasswordTabDef = Html.component({
	name: "AccountPasswordTab",
	props: Schema.Struct({}),
	model: PasswordModel,
	message: Msg,
	queries: { user: { query: ReadAccountUser, args: () => ({}) } },
})

type H = Html.H<PasswordMessage>
type Impl = Parameters<typeof PasswordTabDef.make>[0]

export const userOf = (queries: { readonly user: AsyncResult.AsyncResult<AccountUser | null, never> }) =>
	AsyncResult.isSuccess(queries.user) ? queries.user.value : null

const PasswordInput = (
	h: H,
	model: PasswordModel,
	options: Readonly<{
		field: PasswordField
		id: string
		label: string
		autoComplete: string
		invalid?: Readonly<{ isInvalid: boolean; error: string }> | undefined
	}>,
) => {
	const value = model[options.field]
	const isInvalid = options.invalid?.isInvalid ?? false
	return AccountTextField(h, {
		id: options.id,
		label: options.label,
		value,
		type: "password",
		autoComplete: options.autoComplete,
		isDisabled: model.isSaving,
		isInvalid,
		isValidated: options.invalid !== undefined,
		onInput: (next) => Msg.ChangedPassword({ field: options.field, value: next }),
		after:
			options.invalid !== undefined && isInvalid
				? [
						FieldError(h, { ids: fieldIds(options.id), state: stateFor(value, true) }).children(
							options.invalid.error,
						),
					]
				: [],
	})
}

const Loaded = (h: H, model: PasswordModel, user: AccountUser) => {
	const hasPassword = hasPasswordOf(user)
	return SettingsSections(h, [
		SettingsSection(
			h,
			{
				id: "account-password",
				title: hasPassword ? "Change password" : "Set a password",
				description: [
					hasPassword
						? "Use at least 8 characters. Changing your password can sign you out of your other devices."
						: "You signed up with a social account or an email code. Adding a password gives you a second way in.",
				],
			},
			[
				h.div.class("space-y-4 max-w-md").children(
					hasPassword &&
						PasswordInput(h, model, {
							field: "current",
							id: "account-current-password",
							label: "Current password",
							autoComplete: "current-password",
						}),
					PasswordInput(h, model, {
						field: "next",
						id: "account-new-password",
						label: "New password",
						autoComplete: "new-password",
						invalid: { isInvalid: isTooShort(model), error: `Use at least ${MIN_PASSWORD_LENGTH} characters.` },
					}),
					PasswordInput(h, model, {
						field: "confirm",
						id: "account-confirm-password",
						label: "Confirm new password",
						autoComplete: "new-password",
						invalid: { isInvalid: isMismatch(model), error: "Passwords do not match." },
					}),
					SwitchRow(h, {
						id: "account-sign-out-others",
						framed: true,
						label: "Sign out of other devices",
						description: "End every session except this one.",
						isChecked: model.isSigningOutOthers,
						isDisabled: model.isSaving,
						onToggle: Msg.ToggledSignOutOthers(),
					}),
					HStack(h, { align: "stretch", justify: "end" }).children(
						Button(h, { size: "sm", isLoading: model.isSaving, isDisabled: !canSubmit(model, user) }, [
							hasPassword ? "Change password" : "Set password",
						]).on("click", Msg.ClickedSubmit()),
					),
				),
			],
		),
	])
}

export const passwordTabImpl: Impl = {
	init: ($) => $.set(PASSWORD_ENTRY),
	update: {
		ChangedPassword: ($, { field, value }) => $.evolve({ [field]: value }),
		ToggledSignOutOthers: ($) => $.evolve({ isSigningOutOthers: !$.model.isSigningOutOthers }),
		ClickedSubmit: ($) => {
			const user = userOf($.queries)
			if ($.model.isSaving || !canSubmit($.model, user)) return $.model
			return $.evolve({ isSaving: true }).run(
				UpdatePassword.make({
					newPassword: $.model.next,
					...(hasPasswordOf(user) && { currentPassword: $.model.current }),
					signOutOfOtherSessions: $.model.isSigningOutOthers,
				}),
			)
		},
		SucceededSubmit: ($, { hadPassword }) =>
			$.evolve({ isSaving: false, current: "", next: "", confirm: "" }).run(
				successToast(hadPassword ? "Password changed" : "Password set"),
			),
		FailedSubmit: ($, { error }) => $.evolve({ isSaving: false }).run(...failureToasts(error)),
	},
	view: (h, model) => {
		const user = userOf(h.queries)
		return user === null ? AccountSectionSkeleton(h) : Loaded(h, model, user)
	},
}

export const PasswordTab = PasswordTabDef.make(passwordTabImpl)

export const passwordTabLayers = [ReadAccountUser.layer, UpdatePassword.layer] as const
