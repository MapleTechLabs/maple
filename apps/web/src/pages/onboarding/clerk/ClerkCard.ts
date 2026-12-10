// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * Clerk's prebuilt cards in the account layout: `/sign-up` and a pending session's task on `/sign-in`.
 * Not mounted yet: the Foldkit root draws these screens outside the shell until the root swap, which
 * mounts `ClerkCardPage` on them (see `docs/effect-ui-migration.md`, "Onboarding screens").
 */
import { Component, Mount } from "effect/ui"
import { Html } from "effect/ui/html"
import { Effect, Schema } from "effect"
import { ClerkComponent, mountClerkComponent, unmountClerkComponent } from "./clerk-mount"
import { AccountBrand, AccountLayout } from "../../../kit/AccountLayout"

/** clerk-js mounts its card into the node (`mountSignIn`, `mountSignUp`, the task cards) and unmounts it as the node goes. */
export const MountClerkCard = Mount.make(
	"MountClerkCard",
	{ args: { component: ClerkComponent, forceRedirectUrl: Schema.NullOr(Schema.String) } },
	(element: HTMLDivElement, { component, forceRedirectUrl }) =>
		Effect.acquireRelease(mountClerkComponent(element, component, forceRedirectUrl), () =>
			unmountClerkComponent(element, component),
		).pipe(Effect.andThen(Effect.never), Effect.scoped, Effect.as(Component.noop)),
)

/** The `data-clerk-component` node Clerk's card fills. */
export const ClerkCard = <M>(h: Html.H<M>, component: ClerkComponent, forceRedirectUrl: string | null) =>
	h.div.attr("data-clerk-component", component).onMount(MountClerkCard({ component, forceRedirectUrl }))

export const ClerkCardProps = Schema.Struct({
	component: ClerkComponent,
	/** Where the card lands once done (`redirect_url`, or onboarding for a fresh sign-up). */
	target: Schema.NullOr(Schema.String),
	/** The product the target is on, when it is another product's app. */
	brand: AccountBrand,
})
export type ClerkCardProps = typeof ClerkCardProps.Type

/** One Clerk card on the account layout's form side. */
export const ClerkCardPage = Html.component({
	name: "ClerkCardPage",
	props: ClerkCardProps,
	model: Schema.Struct({}),
	message: Schema.Never,
}).make({
	init: () => ({}),
	update: ($) => $.model,
	view: (h) => AccountLayout(h, [ClerkCard(h, h.props.component, h.props.target)], h.props.brand),
})
