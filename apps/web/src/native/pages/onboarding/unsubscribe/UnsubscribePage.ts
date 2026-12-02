// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * `/unsubscribe`: the digest email's footer link. Public: the signed token is the credential, and
 * unsubscribing waits for a click (mail scanners prefetch). Not an island yet: the Foldkit root draws
 * `page/onboarding/unsubscribe` outside the shell; the root swap mounts this component, keyed by token
 * (see `docs/effect-ui-migration.md`, "Onboarding").
 */
import { Component } from "@effect/ui"
import { Html } from "@effect/ui/html"
import { Button, LinkButton } from "@maple/views/kit/Button"
import { Schema, String as Str } from "effect"
import { AppRoute, hrefOf } from "../../../../route"
import { AuthDescription, AuthLayout, AuthTitle } from "../../../kit/AuthLayout"
import { UnsubscribeEmail, UnsubscribeMessage, UnsubscribeState } from "./messages"

export const UnsubscribeProps = Schema.Struct({ token: Schema.NullOr(Schema.String) })
export type UnsubscribeProps = typeof UnsubscribeProps.Type

export const UnsubscribeModel = Schema.Struct({
	token: Schema.NullOr(Schema.String),
	state: UnsubscribeState,
})
export type UnsubscribeModel = typeof UnsubscribeModel.Type

/** The route's `token` search param: missing and empty both mean an incomplete link. */
export const tokenOf = (token: string | undefined): string | null =>
	token === undefined || token === "" ? null : token

const labelForToken = (token: string): string => {
	const kind = Str.split(".")(token)[0]
	if (kind === "digest") return "the weekly digest"
	if (kind === "web-analytics") return "the weekly web analytics email"
	return "these emails"
}

type H = Html.H<UnsubscribeMessage>

const confirm = (h: H, token: string, state: UnsubscribeState) => [
	AuthTitle(h, ["Unsubscribe"]),
	AuthDescription(h, ["Stop receiving ", labelForToken(token), " from Maple?"]),
	state._tag === "Failed"
		? h.p.class("mt-3 text-sm text-destructive-foreground").children(state.message)
		: null,
	h.div
		.class("mt-4")
		.children(
			Button(h, { isLoading: state._tag === "Pending" }, ["Unsubscribe"]).on(
				"click",
				UnsubscribeMessage.ClickedUnsubscribe(),
			),
		),
]

const done = (h: H, token: string) => [
	AuthTitle(h, ["You're unsubscribed"]),
	AuthDescription(h, [
		"You won't receive ",
		labelForToken(token),
		" anymore. You can turn it back on any time in your notification settings.",
	]),
	h.div
		.class("mt-4")
		.children(
			LinkButton(
				h,
				{
					variant: "outline",
					href: hrefOf(AppRoute.Account({ search: { tab: "email-preferences" } })),
				},
				["Notification settings"],
			),
		),
]

/** The card for a Model: an incomplete link, the confirm step (sending, failed) or done. */
export const UnsubscribeView = (h: H, model: UnsubscribeModel) =>
	AuthLayout(
		h,
		"max-w-md",
		model.token === null
			? [
					AuthTitle(h, ["Invalid unsubscribe link"]),
					AuthDescription(h, [
						"This link is incomplete. Use the unsubscribe link from the email itself.",
					]),
				]
			: model.state._tag === "Done"
				? done(h, model.token)
				: confirm(h, model.token, model.state),
	)

const UnsubscribeDef = Html.component({
	name: "UnsubscribePage",
	props: UnsubscribeProps,
	model: UnsubscribeModel,
	message: UnsubscribeMessage,
})

/** The screen with no request wired: tests, labs and parity renders give `UnsubscribeEmail` a fake. */
export const UnsubscribePageNoDeps = UnsubscribeDef.make({
	init: ($) => ({ token: $.props.token, state: UnsubscribeState.Idle() }),
	update: {
		ClickedUnsubscribe: ($) =>
			$.model.token === null || $.model.state._tag === "Pending"
				? $.model
				: $.evolve({ state: UnsubscribeState.Pending() }).run(
						UnsubscribeEmail.make({ token: $.model.token }),
					),
		SucceededUnsubscribe: ($) => $.evolve({ state: UnsubscribeState.Done() }),
		FailedUnsubscribe: ($, { isInvalidToken }) =>
			$.evolve({
				state: UnsubscribeState.Failed({
					message: isInvalidToken
						? "This unsubscribe link is invalid. Use the link from the email itself."
						: "Couldn't unsubscribe this address. Try again.",
				}),
			}),
	},
	view: (h, model) => UnsubscribeView(h, model),
})

/** The screen with the real request (`MapleApiClient`, which the root's `Resources` provide). */
export const UnsubscribePage = UnsubscribePageNoDeps.pipe(Component.provide([UnsubscribeEmail.layer]))
