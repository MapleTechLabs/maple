// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { HtmlLocator, HtmlScene } from "@effect/ui/html/testing"
import { Locator } from "@effect/ui/testing"
import { Effect, Redacted, Schema, type Scope } from "effect"
import { assert, describe, expect, it } from "vitest"
import { SignInEvents, SignInFailure, SignInMessage, SignInWithRootPassword } from "./messages"
import { SignInPageNoDeps } from "./SignInPage"

/** Runs a scene; its steps throw on a failed check, so a resolved run is a passed one. */
const scene = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

const passwordField = HtmlLocator.label("Root password")
const signInButton = HtmlLocator.role("button", { name: "Sign in" })
const form = Locator.tag("form")
const alert = Locator.inside(form, HtmlLocator.role("alert"))

const LoginArgs = Schema.Struct({ password: Schema.Redacted(Schema.String) })

/** The one pending login was sent `password`. */
const expectLoginWith = (args: unknown, password: string) =>
	assert.isTrue(Schema.is(LoginArgs)(args) && Redacted.value(args.password) === password)

/** The form entered, `password` typed and submitted: the login is pending. */
const submitted = (password: string) =>
	Effect.gen(function* () {
		const s = yield* HtmlScene.make(SignInPageNoDeps, {})
		s.type(passwordField, password).submit(form).expectExact(SignInWithRootPassword)
		expectLoginWith(s.pending[0]?.command.args, password)
		return s
	})

describe("self-hosted sign-in", () => {
	it("typing the password fills the field and marks it dirty", () =>
		expect(
			scene(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(SignInPageNoDeps, {})
					s.expect(passwordField)
						.toHaveValue("")
						.type(passwordField, "hunter2")
						.expect(passwordField)
						.toHaveValue("hunter2")
						.expect(passwordField)
						.toHaveAttribute("data-filled", "")
						.expect(passwordField)
						.toHaveAttribute("data-dirty", "")
						.expect(passwordField)
						.toHaveAttribute("aria-invalid", false)
				}),
			),
		).resolves.toBeUndefined())

	it("a successful sign-in shows the loading button, then hands the token to the owner", () =>
		expect(
			scene(
				Effect.gen(function* () {
					const s = yield* submitted("correct-horse")
					s.expect(signInButton)
						.toBeDisabled()
						.expect(signInButton)
						.toHaveAttribute("data-loading", "")
						.expect(passwordField)
						.toBeDisabled()
						.resolve(
							SignInWithRootPassword,
							SignInMessage.SucceededSignInWithRootPassword({
								token: Redacted.make("session-token"),
							}),
						)
						.emitted(SignInEvents.SignedIn({ token: Redacted.make("session-token") }))
				}),
			),
		).resolves.toBeUndefined())

	it("a second submit while the login runs starts nothing", () =>
		expect(
			scene(
				Effect.gen(function* () {
					const s = yield* submitted("correct-horse")
					s.keepPending(SignInWithRootPassword).submit(form).expectExact(SignInWithRootPassword)
					s.resolve(
						SignInWithRootPassword,
						SignInMessage.FailedSignInWithRootPassword({ failure: SignInFailure.Unexpected() }),
					)
				}),
			),
		).resolves.toBeUndefined())

	it("a rejected password shows the API's message and keeps the form usable", () =>
		expect(
			scene(
				Effect.gen(function* () {
					const s = yield* submitted("wrong")
					s.resolve(
						SignInWithRootPassword,
						SignInMessage.FailedSignInWithRootPassword({
							failure: SignInFailure.Rejected({ message: "Invalid root password" }),
						}),
					)
						.expect(alert)
						.toHaveText("Invalid root password")
						.expect(passwordField)
						.toHaveAttribute("aria-invalid", "true")
						.expect(signInButton)
						.toBeDisabled(false)
						.expect(passwordField)
						.toBeDisabled(false)
					// Nothing was emitted: the scene's end check fails on an unacknowledged event.
				}),
			),
		).resolves.toBeUndefined())

	it("an unreachable API shows the browser's fetch failure, like apps/web", () =>
		expect(
			scene(
				Effect.gen(function* () {
					const s = yield* submitted("anything")
					s.resolve(
						SignInWithRootPassword,
						SignInMessage.FailedSignInWithRootPassword({ failure: SignInFailure.Unreachable() }),
					)
						.expect(Locator.text("Couldn't reach the server"))
						.toExist()
				}),
			),
		).resolves.toBeUndefined())
})
