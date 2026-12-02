import { clerkAuthCardAppearance } from "../../platform/clerk-appearance"
import { clearAdClickCookies, readAdClick } from "../../platform/ad-click"
import { Effect, Option, Schema } from "effect"
import { Mount } from "foldkit"
import type { Html, HtmlBuilder } from "foldkit/html"
import { Message } from "./index"

// A `data-clerk-component` node that clerk-js mounts its
// prebuilt card into (`mountSignIn` / `mountSignUp`), unmounted when the node goes. The task cards
// (`mountTaskResetPassword` / `mountTaskSetupMFA`) finish a pending session, then go to `redirectUrlComplete`.

export const ClerkComponent = Schema.Literals(["SignIn", "SignUp", "TaskResetPassword", "TaskSetupMFA"])
export type ClerkComponent = typeof ClerkComponent.Type

/** Clerk's card for `component` mounted into `element` (a `div`), as `MountClerkCard` and the native card do. */
export const mountClerkComponent = (
	element: Element,
	component: ClerkComponent,
	forceRedirectUrl: string | null,
): Effect.Effect<void> =>
	Effect.sync(() => {
		const clerk = window.Clerk
		if (clerk === undefined || !(element instanceof HTMLDivElement)) return
		// The unboxed card the auth layout expects.
		const appearance = clerkAuthCardAppearance
		const props = forceRedirectUrl === null ? { appearance } : { appearance, forceRedirectUrl }
		const taskProps = { appearance, redirectUrlComplete: forceRedirectUrl ?? "/" }
		if (component === "SignIn") clerk.mountSignIn(element, props)
		else if (component === "SignUp") {
			// The landing site's ad click rides along, so the API can report the sign-up.
			// Global Privacy Control turned on after the click still keeps it out of sign-up.
			const gpc = "globalPrivacyControl" in navigator && navigator.globalPrivacyControl === true
			if (gpc) {
				for (const cookie of clearAdClickCookies(location.hostname)) document.cookie = cookie
			}
			const adClick = gpc ? Option.none() : readAdClick(document.cookie)
			clerk.mountSignUp(
				element,
				Option.isSome(adClick) ? { ...props, unsafeMetadata: { adClick: adClick.value } } : props,
			)
		} else if (component === "TaskResetPassword") clerk.mountTaskResetPassword(element, taskProps)
		else clerk.mountTaskSetupMFA(element, taskProps)
	})

/** Takes the card out again when its node goes. */
export const unmountClerkComponent = (element: Element, component: ClerkComponent): Effect.Effect<void> =>
	Effect.sync(() => {
		const clerk = window.Clerk
		if (clerk === undefined || !(element instanceof HTMLDivElement)) return
		if (component === "SignIn") clerk.unmountSignIn(element)
		else if (component === "SignUp") clerk.unmountSignUp(element)
		else if (component === "TaskResetPassword") clerk.unmountTaskResetPassword(element)
		else clerk.unmountTaskSetupMFA(element)
	})

export const MountClerkCard = Mount.define("MountClerkCard", {
	args: { component: ClerkComponent, forceRedirectUrl: Schema.NullOr(Schema.String) },
	messages: [Message.CompletedMountClerkCard],
	execute: ({ element, component, forceRedirectUrl }) =>
		Effect.acquireRelease(mountClerkComponent(element, component, forceRedirectUrl), () =>
			unmountClerkComponent(element, component),
		).pipe(Effect.as(Message.CompletedMountClerkCard())),
})

export const clerkCard = (
	h: HtmlBuilder<Message>,
	component: ClerkComponent,
	forceRedirectUrl: string | null,
): Html =>
	h.div([
		h.DataAttribute("clerk-component", component),
		h.OnMount(MountClerkCard({ component, forceRedirectUrl })),
	])
