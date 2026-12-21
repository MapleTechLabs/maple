/** What every `/account` tab shares: the signed-in user as a query, a text field, and toasts. */
import { Command, Query } from "effect/ui"
import type { Html } from "effect/ui/html"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { Field, FieldInput, FieldLabel, type FieldIds, type FieldState } from "@maple/views/kit/Field"
import { Effect, Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import type { View } from "effect/ui"
import { AccountSectionSkeleton } from "../../../kit/AccountSkeleton"
import { REVERIFICATION_CANCELLED } from "../../../platform/clerk"
import { ShowToast } from "../../../app-requests"
import { failureOf } from "../../../queries/result"
import { AccountUser, readAccountUser } from "./user"

/** A write changed the signed-in user: every tab reads it again. */
export const AccountUserTag = Query.Tag("accountUser")

/** The signed-in Clerk user as data; `null` signed out (the tabs then keep their skeleton). */
export class ReadAccountUser extends Query.Service<ReadAccountUser>()("maple/ReadAccountUser", {
	success: Schema.NullOr(AccountUser),
	staleTime: "Infinity",
	tags: [AccountUserTag],
}) {
	static readonly layer = this.toLayer(() => readAccountUser)
}

export const fieldIds = (id: string): FieldIds => ({
	control: id,
	label: `${id}-label`,
	error: `${id}-error`,
})

export const stateFor = (value: string, isInvalid = false): FieldState => ({
	isInvalid,
	isDirty: false,
	isFilled: value.length > 0,
	isFocused: false,
	isTouched: false,
})

export type AccountTextFieldOptions<M> = Readonly<{
	id: string
	label: string
	value: string
	onInput: (value: string) => M
	type?: string | undefined
	placeholder?: string | undefined
	autoComplete?: string | undefined
	isDisabled?: boolean | undefined
	isInvalid?: boolean | undefined
	/** `aria-invalid="false"` on a valid field that can turn invalid, which Base UI's styles read. */
	isValidated?: boolean | undefined
	after?: ReadonlyArray<View.Content<M>> | undefined
}>

/** A labelled input whose value lives in the tab's Model, as `page/settings/account/fields`' `textField`. */
export const AccountTextField = <M>(h: Html.H<M>, options: AccountTextFieldOptions<M>) => {
	const isInvalid = options.isInvalid ?? false
	const state = stateFor(options.value, isInvalid)
	const ids = fieldIds(options.id)
	return Field(h, { state }).children(
		FieldLabel(h, { ids, state }).children(options.label),
		FieldInput(h, { ids, state })
			.attrs({
				type: options.type,
				autocomplete: options.autoComplete,
				placeholder: options.placeholder,
				"aria-invalid": isInvalid ? "true" : options.isValidated === true ? "false" : undefined,
			})
			.value(options.value)
			.disabled(options.isDisabled ?? false)
			.on("input", ({ value }) => options.onInput(value)),
		...(options.after ?? []),
	)
}

export const successToast = (title: string, description = "") =>
	ShowToast.make({ type: "success", title, description })

/** Clerk's failure text as an error toast; a dismissed re-verification challenge is not an error. */
export const failureToasts = (error: string) =>
	error === REVERIFICATION_CANCELLED
		? []
		: [ShowToast.make({ type: "error", title: error, description: "" })]

/** Re-reads the signed-in user after a failure. */
export class RetryAccountUser extends Command.Service<RetryAccountUser>()("account/RetryUser", {
	invalidates: () => [AccountUserTag],
}) {
	static readonly layer = this.toLayer(() => Effect.void)
}

/** The user once read; `null` until then, and signed out. */
export const userOf = (queries: { readonly user: AsyncResult.AsyncResult<AccountUser | null> }) =>
	AsyncResult.isSuccess(queries.user) ? queries.user.value : null

/** Error state when the user read failed, else the account skeleton while loading. */
export const accountUserFallback = <M>(
	h: Html.H<M>,
	queries: { readonly user: AsyncResult.AsyncResult<AccountUser | null> },
	onRetry: M,
) => {
	const failure = failureOf(queries.user)
	return failure !== null
		? ErrorState(h, { failure, title: "Couldn't load your account", onRetry })
		: AccountSectionSkeleton(h)
}
