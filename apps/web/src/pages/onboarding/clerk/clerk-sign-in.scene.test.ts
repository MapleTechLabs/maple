// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Component } from "effect/ui"
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing"
import { Locator } from "effect/ui/testing"
import { Effect, type Scope } from "effect"
import { describe, expect, it } from "vitest"
import { LeaveForUrl } from "../workspace"
import { MountClerkCard } from "./ClerkCard"
import { ClerkSignInPageNoDeps } from "./ClerkSignInPage"
import { CheckPreviewSignIn, ClerkSignInMessage, RequestPreviewTicket } from "./messages"

const scene = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

const keyField = HtmlLocator.label("Access key")
const form = Locator.tag("form")
const clerkCard = Locator.attr("data-clerk-component", "SignIn")

/** Entered for `/traces`, the probe answered. */
const entered = (isEnabled: boolean) =>
	Effect.gen(function* () {
		const s = yield* HtmlScene.make(ClerkSignInPageNoDeps, { target: "/traces", brand: null })
		s.expectExact(CheckPreviewSignIn.make())
			.expect(clerkCard)
			.toBeAbsent()
			.resolve(CheckPreviewSignIn, ClerkSignInMessage.CheckedPreviewSignIn({ isEnabled }))
			.expect(clerkCard)
			.toExist()
			// Clerk's card is mounted into the node, for `/traces` once signed in.
			.expectMount(MountClerkCard({ component: "SignIn", forceRedirectUrl: "/traces" }))
		return s
	})

describe("Clerk sign-in", () => {
	it("off previews only Clerk's card shows", () =>
		expect(
			scene(
				Effect.gen(function* () {
					const s = yield* entered(false)
					s.expect(keyField).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined())

	it("on a preview the access key buys a ticket, and the page reopens sign-in with it", () =>
		expect(
			scene(
				Effect.gen(function* () {
					const s = yield* entered(true)
					s.type(keyField, "  secret-key ")
						.submit(form)
						.expectExact(RequestPreviewTicket.make({ key: "secret-key" }))
						.expect(HtmlLocator.role("button", { name: "Sign in to preview" }))
						.toHaveAttribute("data-loading", "")
						.expect(keyField)
						.toBeDisabled()
						.resolve(
							RequestPreviewTicket,
							ClerkSignInMessage.SucceededRequestPreviewTicket({ ticket: "tkt_1" }),
						)
						.expectExact(
							LeaveForUrl.make({ url: "/sign-in?__clerk_ticket=tkt_1&redirect_url=%2Ftraces" }),
						)
						.resolve(LeaveForUrl, Component.noop)
				}),
			),
		).resolves.toBeUndefined())

	it("a refused key shows the API's message and the form can be sent again", () =>
		expect(
			scene(
				Effect.gen(function* () {
					const s = yield* entered(true)
					s.type(keyField, "wrong")
						.submit(form)
						.resolve(
							RequestPreviewTicket,
							ClerkSignInMessage.FailedRequestPreviewTicket({
								message: "Invalid preview access key",
							}),
						)
						.expect(HtmlLocator.role("alert"))
						.toHaveText("Invalid preview access key")
						.expect(keyField)
						.toHaveAttribute("aria-invalid", "true")
						.submit(form)
						.expectExact(RequestPreviewTicket.make({ key: "wrong" }))
						.resolve(
							RequestPreviewTicket,
							ClerkSignInMessage.FailedRequestPreviewTicket({
								message: "Invalid preview access key",
							}),
						)
				}),
			),
		).resolves.toBeUndefined())

	it("a second submit while the ticket is requested starts nothing", () =>
		expect(
			scene(
				Effect.gen(function* () {
					const s = yield* entered(true)
					s.type(keyField, "key")
						.submit(form)
						.keepPending(RequestPreviewTicket)
						.submit(form)
						.expectExact(RequestPreviewTicket)
						.resolve(
							RequestPreviewTicket,
							ClerkSignInMessage.FailedRequestPreviewTicket({ message: "Down" }),
						)
				}),
			),
		).resolves.toBeUndefined())
})

describe("Clerk sign-in for another product's app", () => {
	it("carries that product's name, links back to its app, and lands there once signed in", () =>
		expect(
			scene(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(ClerkSignInPageNoDeps, {
						target: "https://app.acme.test/traces",
						brand: { name: "Acme", appUrl: "https://app.acme.test", markUrl: null },
					})
					s.resolve(
						CheckPreviewSignIn,
						ClerkSignInMessage.CheckedPreviewSignIn({ isEnabled: false }),
					)
						.expectMount(
							MountClerkCard({
								component: "SignIn",
								forceRedirectUrl: "https://app.acme.test/traces",
							}),
						)
						.expect(HtmlLocator.role("link", { name: "Back to Acme" }))
						.toHaveAttribute("href", "https://app.acme.test")
						.expect(HtmlLocator.role("link", { name: "Maple home" }))
						.toBeAbsent()
				}),
			),
		).resolves.toBeUndefined())
})
