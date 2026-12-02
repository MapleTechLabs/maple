// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The self-hosted sign-in form, drawn from its Model. */
import { BRAND } from "../../../platform/brand"
import type { Html } from "@effect/ui/html"
import { Button } from "@maple/views/kit/Button"
import { Field, FieldError, type FieldIds, FieldInput, type FieldState } from "@maple/views/kit/Field"
import { Option, Redacted } from "effect"
import { AccountFieldLabel, AccountIntro, AccountLayout } from "../../kit/AccountLayout"
import { SignInFailure, SignInMessage, Submission } from "./messages"

/** The form's state: the password, its Base UI field state, and the submission. */
export interface SignInView {
	readonly password: Redacted.Redacted
	readonly isPasswordFocused: boolean
	readonly isPasswordTouched: boolean
	readonly submission: Submission
}

// Fixed ids for the password field, as the Foldkit page drew them. Base UI's `dirty` compares with
// the initial value, which is always empty here.
const PASSWORD_FIELD: FieldIds = { control: "base-ui-_r_0_", label: "base-ui-_r_1_", error: "base-ui-_r_5_" }

/** The API's message, or the browser's fetch failure text. */
const failureMessage = (failure: SignInFailure): string =>
	SignInFailure.match(failure, {
		Rejected: ({ message }) => message,
		Unreachable: () => "Couldn't reach the server",
		Unexpected: () => "Invalid root password",
	})

const maybeFailureOf = (submission: Submission): Option.Option<SignInFailure> =>
	Submission.match(submission, {
		NotSubmitted: () => Option.none(),
		Submitting: () => Option.none(),
		Failed: ({ failure }) => Option.some(failure),
	})

const PasswordField = (h: Html.H<SignInMessage>, model: SignInView) => {
	const password = Redacted.value(model.password)
	const maybeFailure = maybeFailureOf(model.submission)
	const state: FieldState = {
		isInvalid: Option.isSome(maybeFailure),
		isDirty: password !== "",
		isFilled: password !== "",
		isFocused: model.isPasswordFocused,
		isTouched: model.isPasswordTouched,
	}
	return Field(h, { className: "items-stretch", state }).children(
		AccountFieldLabel(h, { ids: PASSWORD_FIELD, state }).children("Root password"),
		FieldInput(h, { ids: PASSWORD_FIELD, state })
			.attrs({ autocomplete: "current-password", required: "", type: "password" })
			.value(password)
			.disabled(model.submission._tag === "Submitting")
			.on("input", ({ value }) => SignInMessage.UpdatedPassword({ value: Redacted.make(value) }))
			.on("focus", SignInMessage.FocusedPassword())
			.on("blur", SignInMessage.BlurredPassword()),
		Option.match(maybeFailure, {
			onNone: () => null,
			onSome: (failure) =>
				FieldError(h, { ids: PASSWORD_FIELD, className: "font-mono", state })
					.attr("role", "alert")
					.children(failureMessage(failure)),
		}),
	)
}

/** The account frame around the heading, the password field and the submit button. */
export const SignInForm = (h: Html.H<SignInMessage>, model: SignInView) =>
	AccountLayout(h, [
		h.div.class("space-y-8").children(
			AccountIntro(h, {
				title: BRAND.signIn.title,
				lede: "This deployment is self-hosted. Enter the root password to continue.",
			}),
			h.form
				.class("space-y-6")
				.on("submit", SignInMessage.SubmittedSignIn())
				.children(
					PasswordField(h, model),
					Button(
						h,
						{
							type: "submit",
							className: "w-full",
							isLoading: model.submission._tag === "Submitting",
						},
						["Sign in"],
					),
				),
		),
	])
