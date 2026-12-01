// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * `/sign-in` in self-hosted mode: the root password form. Not an island yet: the Foldkit root
 * draws `page/sign-in` and owns the session; the root swap mounts this component and handles
 * `SignedIn` (see `docs/effect-ui-migration.md`, "Sign-in").
 */
import { Component } from "@effect/ui"
import { Html } from "@effect/ui/html"
import { Redacted, Schema } from "effect"
import { SignInEvents, SignInMessage, SignInWithRootPassword, Submission } from "./messages"
import { SignInForm } from "./view"

export const SignInModel = Schema.Struct({
	password: Schema.Redacted(Schema.String),
	/** Base UI field state: focused now, and blurred at least once. */
	isPasswordFocused: Schema.Boolean,
	isPasswordTouched: Schema.Boolean,
	submission: Submission,
})
export type SignInModel = typeof SignInModel.Type

export const initialSignIn: SignInModel = {
	password: Redacted.make(""),
	isPasswordFocused: false,
	isPasswordTouched: false,
	submission: Submission.NotSubmitted(),
}

const SignInDef = Html.component({
	name: "SignInPage",
	model: SignInModel,
	message: SignInMessage,
	events: SignInEvents,
})

/** The form with no login wired: tests, labs and parity renders give `SignInWithRootPassword` a fake. */
export const SignInPageNoDeps = SignInDef.make({
	init: () => initialSignIn,
	update: {
		UpdatedPassword: ($, { value }) => $.evolve({ password: value }),
		FocusedPassword: ($) => $.evolve({ isPasswordFocused: true }),
		BlurredPassword: ($) => $.evolve({ isPasswordFocused: false, isPasswordTouched: true }),
		// A second submit while the login runs starts nothing.
		SubmittedSignIn: ($) =>
			$.model.submission._tag === "Submitting"
				? $.model
				: $.evolve({ submission: Submission.Submitting() }).run(
						SignInWithRootPassword.make({ password: $.model.password }),
					),
		SucceededSignInWithRootPassword: ($, { token }) => $.emit(SignInEvents.SignedIn({ token })),
		FailedSignInWithRootPassword: ($, { failure }) =>
			$.evolve({ submission: Submission.Failed({ failure }) }),
	},
	view: (h, model) => SignInForm(h, model),
})

/** The form with the real login (`MapleAuthApi`, which the root's `Resources` provide). */
export const SignInPage = SignInPageNoDeps.pipe(Component.provide([SignInWithRootPassword.layer]))
