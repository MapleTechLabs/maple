// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The sign-in form over a fake login, for the lab. */
import { Component } from "@effect/ui"
import { Effect, Redacted } from "effect"
import { SignInFailure, SignInMessage, SignInWithRootPassword } from "./messages"
import { SignInPageNoDeps } from "./SignInPage"

/** How the fake login answers: never (the form stays sending), or with a token or a failure. */
export type FixtureLogin = "pending" | "accepted" | "rejected" | "unreachable"

const answerOf = (login: FixtureLogin) => {
	switch (login) {
		case "pending":
			return Effect.never
		case "accepted":
			return Effect.succeed(
				SignInMessage.SucceededSignInWithRootPassword({ token: Redacted.make("lab-session-token") }),
			)
		case "rejected":
			return Effect.succeed(
				SignInMessage.FailedSignInWithRootPassword({
					failure: SignInFailure.Rejected({ message: "Invalid root password" }),
				}),
			)
		case "unreachable":
			return Effect.succeed(
				SignInMessage.FailedSignInWithRootPassword({ failure: SignInFailure.Unreachable() }),
			)
	}
}

export const signInFixturePage = (login: FixtureLogin) =>
	SignInPageNoDeps.pipe(Component.provide([SignInWithRootPassword.toLayer(() => answerOf(login))]))
