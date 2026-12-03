// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { HtmlLocator, HtmlScene } from "@effect/ui/html/testing"
import { Locator } from "@effect/ui/testing"
import { Effect, type Scope } from "effect"
import { describe, expect, it } from "vitest"
import { UnsubscribeEmail, UnsubscribeMessage } from "./messages"
import { UnsubscribePageNoDeps } from "./UnsubscribePage"

/** Runs a scene; its steps throw on a failed check, so a resolved run is a passed one. */
const scene = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

const unsubscribeButton = HtmlLocator.role("button", { name: "Unsubscribe" })

const clicked = (token: string) =>
	Effect.gen(function* () {
		const s = yield* HtmlScene.make(UnsubscribePageNoDeps, { token })
		s.click(unsubscribeButton).expectExact(UnsubscribeEmail)
		expect(s.pending[0]?.command.args).toEqual({ token })
		return s
	})

describe("unsubscribe", () => {
	it("nothing is sent until the click (mail scanners prefetch)", () =>
		expect(
			scene(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(UnsubscribePageNoDeps, { token: "digest.abc" })
					s.expectExact()
						.expect(Locator.text("Stop receiving the weekly digest from Maple?"))
						.toExist()
				}),
			),
		).resolves.toBeUndefined())

	it("a click sends the token, shows the loading button, then the done card", () =>
		expect(
			scene(
				Effect.gen(function* () {
					const s = yield* clicked("digest.abc")
					s.expect(unsubscribeButton)
						.toHaveAttribute("data-loading", "")
						.resolve(UnsubscribeEmail, UnsubscribeMessage.SucceededUnsubscribe())
						.expect(Locator.text("You're unsubscribed"))
						.toExist()
						.expect(HtmlLocator.role("link", { name: "Notification settings" }))
						.toHaveAttribute("href", "/account?tab=email-preferences")
				}),
			),
		).resolves.toBeUndefined())

	it("the button is disabled while sending, so a second click starts nothing", () =>
		expect(
			scene(
				Effect.gen(function* () {
					const s = yield* clicked("digest.abc")
					s.expect(unsubscribeButton)
						.toBeDisabled()
						.resolve(UnsubscribeEmail, UnsubscribeMessage.SucceededUnsubscribe())
				}),
			),
		).resolves.toBeUndefined())

	it("an invalid token says to use the email's link; another failure says try again", () =>
		expect(
			scene(
				Effect.gen(function* () {
					const s = yield* clicked("digest.abc")
					s.resolve(
						UnsubscribeEmail,
						UnsubscribeMessage.FailedUnsubscribe({ isInvalidToken: true }),
					)
						.expect(
							Locator.text(
								"This unsubscribe link is invalid. Use the link from the email itself.",
							),
						)
						.toExist()
						.click(unsubscribeButton)
						.expectExact(UnsubscribeEmail)
						.resolve(
							UnsubscribeEmail,
							UnsubscribeMessage.FailedUnsubscribe({ isInvalidToken: false }),
						)
						.expect(Locator.text("Couldn't unsubscribe this address. Try again."))
						.toExist()
				}),
			),
		).resolves.toBeUndefined())

	it("a link with no token offers no button", () =>
		expect(
			scene(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(UnsubscribePageNoDeps, { token: null })
					s.expect(Locator.text("Invalid unsubscribe link"))
						.toExist()
						.expect(unsubscribeButton)
						.toBeAbsent()
				}),
			),
		).resolves.toBeUndefined())
})
