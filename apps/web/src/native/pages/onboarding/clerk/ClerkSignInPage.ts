// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * Clerk-mode `/sign-in`: Clerk's card, and on PR previews the access-key form that buys a sign-in
 * ticket for the shared reviewer. The root draws it for a signed-out visitor.
 */
import { Component } from "effect/ui"
import { Html } from "effect/ui/html"
import { Button } from "@maple/views/kit/Button"
import { Field, FieldError, type FieldIds, FieldInput, type FieldState } from "@maple/views/kit/Field"
import { Typography } from "@maple/views/kit/Typography"
import { Schema, String as Str } from "effect"
import { AccountBrand, AccountFieldLabel, AccountLayout, AccountLede } from "../../../kit/AccountLayout"
import { LeaveForUrl } from "../workspace"
import { ClerkCard } from "./ClerkCard"
import {
	CheckPreviewSignIn,
	ClerkSignInMessage,
	Preview,
	RequestPreviewTicket,
	ticketSignInUrl,
} from "./messages"

export const ClerkSignInProps = Schema.Struct({
	/** `validateInternalRedirect(redirect_url)`: Clerk's `forceRedirectUrl`. */
	target: Schema.NullOr(Schema.String),
	/** The product the target is on, when it is another product's app. */
	brand: AccountBrand,
})
export type ClerkSignInProps = typeof ClerkSignInProps.Type

export const ClerkSignInModel = Schema.Struct({
	preview: Preview,
	accessKey: Schema.String,
	isKeyFocused: Schema.Boolean,
	isKeyTouched: Schema.Boolean,
	isSubmitting: Schema.Boolean,
	errorMessage: Schema.NullOr(Schema.String),
})
export type ClerkSignInModel = typeof ClerkSignInModel.Type

type H = Html.H<ClerkSignInMessage>

const KEY_FIELD: FieldIds = {
	control: "preview-access-key",
	label: "preview-access-key-label",
	error: "preview-access-key-error",
}

/** The shared reviewer's access key, traded for a Clerk sign-in ticket. */
const PreviewAccessForm = (h: H, model: ClerkSignInModel) => {
	const state: FieldState = {
		isInvalid: model.errorMessage !== null,
		isDirty: model.accessKey !== "",
		isFilled: model.accessKey !== "",
		isFocused: model.isKeyFocused,
		isTouched: model.isKeyTouched,
	}
	return h.form
		.class("mt-8 space-y-4 border-t border-border pt-6")
		.on("submit", ClerkSignInMessage.SubmittedPreviewSignIn())
		.children(
			h.div
				.class("space-y-1")
				.children(
					Typography(h, { size: "xs", mono: true, as: "p" }).children("PR preview"),
					AccountLede(h).children(
						"Sign in as the shared preview reviewer with the preview access key.",
					),
				),
			Field(h, { className: "items-stretch", state }).children(
				AccountFieldLabel(h, { ids: KEY_FIELD, state }).children("Access key"),
				FieldInput(h, { ids: KEY_FIELD, state })
					.attrs({ autocomplete: "off", required: "", type: "password" })
					.value(model.accessKey)
					.disabled(model.isSubmitting)
					.on("input", ({ value }) => ClerkSignInMessage.UpdatedAccessKey({ value }))
					.on("focus", ClerkSignInMessage.FocusedAccessKey())
					.on("blur", ClerkSignInMessage.BlurredAccessKey()),
				model.errorMessage !== null &&
					FieldError(h, { ids: KEY_FIELD, className: "font-mono", state })
						.attr("role", "alert")
						.children(model.errorMessage),
			),
			Button(
				h,
				{ type: "submit", variant: "outline", className: "w-full", isLoading: model.isSubmitting },
				["Sign in to preview"],
			),
		)
}

/** Nothing renders until the preview probe answers. */
export const ClerkSignInView = (
	h: H,
	model: ClerkSignInModel,
	target: string | null,
	brand: AccountBrand = null,
) =>
	model.preview === "Checking"
		? h.text("")
		: AccountLayout(
				h,
				[
					ClerkCard(h, "SignIn", target),
					...(model.preview === "Enabled" ? [PreviewAccessForm(h, model)] : []),
				],
				brand,
			)

const ClerkSignInDef = Html.component({
	name: "ClerkSignInPage",
	props: ClerkSignInProps,
	model: ClerkSignInModel,
	message: ClerkSignInMessage,
})

/** The screen with no requests wired: tests, labs and parity renders give its Commands fakes. */
export const ClerkSignInPageNoDeps = ClerkSignInDef.make({
	init: ($) =>
		$.set({
			preview: "Checking",
			accessKey: "",
			isKeyFocused: false,
			isKeyTouched: false,
			isSubmitting: false,
			errorMessage: null,
		}).run(CheckPreviewSignIn.make()),
	update: {
		CheckedPreviewSignIn: ($, { isEnabled }) => $.evolve({ preview: isEnabled ? "Enabled" : "Disabled" }),
		UpdatedAccessKey: ($, { value }) => $.evolve({ accessKey: value }),
		FocusedAccessKey: ($) => $.evolve({ isKeyFocused: true }),
		BlurredAccessKey: ($) => $.evolve({ isKeyFocused: false, isKeyTouched: true }),
		SubmittedPreviewSignIn: ($) =>
			$.model.isSubmitting
				? $.model
				: $.evolve({ isSubmitting: true, errorMessage: null }).run(
						RequestPreviewTicket.make({ key: Str.trim($.model.accessKey) }),
					),
		// The page reloads onto Clerk's card, which redeems the ticket; the form stays sending until then.
		SucceededRequestPreviewTicket: ($, { ticket }) =>
			$.run(LeaveForUrl.make({ url: ticketSignInUrl(ticket, $.props.target) })),
		FailedRequestPreviewTicket: ($, { message }) =>
			$.evolve({ isSubmitting: false, errorMessage: message }),
	},
	view: (h, model) => ClerkSignInView(h, model, h.props.target, h.props.brand),
})

export const ClerkSignInPage = ClerkSignInPageNoDeps.pipe(
	Component.provide([CheckPreviewSignIn.layer, RequestPreviewTicket.layer, LeaveForUrl.layer]),
)
