// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { Schema } from "effect"
import { FieldLabel, type FieldIds, type FieldState } from "@maple/views/kit/Field"
import { Heading } from "@maple/views/kit/Heading"
import { Icon } from "@maple/views/kit/Icon"

// `AccountLayout` (Effect UI): `layout/account-layout`'s frame for the signed-out screens, with the
// intro and field label its forms share.

const WEBSITE_URL = "https://maple.dev"
const DOCS_URL = "https://maple.dev/docs"

/**
 * Another product whose app signs in here (its `redirect_url`): the screen carries its name and mark
 * instead of Maple's. Null on Maple's own sign-in.
 */
export const AccountBrand = Schema.NullOr(
	Schema.Struct({ name: Schema.String, appUrl: Schema.String, markUrl: Schema.NullOr(Schema.String) }),
)
export type AccountBrand = typeof AccountBrand.Type

const wordmark = <M>(h: Html.H<M>, className: string, size: number, brand: AccountBrand) =>
	brand === null
		? h.a
				.class(className)
				.attrs({ href: WEBSITE_URL, "aria-label": "Maple home" })
				.children(Icon(h, "MapleMark", { size }).attr("aria-hidden", "true"), h.span("Maple"))
		: h.a
				.class(className)
				.attrs({ href: brand.appUrl, "aria-label": `${brand.name} home` })
				.children(
					brand.markUrl === null
						? null
						: h.img.attrs({
								src: brand.markUrl,
								alt: "",
								width: String(size),
								height: String(size),
								"aria-hidden": "true",
							}),
					h.span(brand.name),
				)

const artCopy = <M>(h: Html.H<M>, brand: AccountBrand) =>
	brand === null
		? h.div
				.class("account-art-copy")
				.children(
					h.p.class("account-eyebrow").children("Open-source observability"),
					h.p.class("account-art-headline").children("Understand", h.br, "what's happening."),
					h.p("Traces, logs, and metrics.", h.br, "One place to see the whole picture."),
				)
		: h.div
				.class("account-art-copy")
				.children(
					h.p.class("account-art-headline").children(`Continue to ${brand.name}`),
					h.p(`Sign in to your ${brand.name} account.`),
				)

/** The account layout: artwork left, form right; `brand` names another product's app returned to. */
export const AccountLayout = <M>(
	h: Html.H<M>,
	children: ReadonlyArray<View.Content<M>>,
	brand: AccountBrand = null,
) =>
	h.main.class("account-layout dark").children(
		h.aside
			.class("account-art")
			.children(
				h.img
					.class("account-art-image")
					.attrs({ src: "/art/maple-auth-arch.webp", alt: "", fetchpriority: "high" }),
				wordmark(h, "account-wordmark", 30, brand),
				artCopy(h, brand),
			),
		h.section
			.class("account-content")
			.attr("aria-label", `Your ${brand === null ? "Maple" : brand.name} account`)
			.children(
				h.header.class("account-header").children(
					wordmark(h, "account-mobile-wordmark", 26, brand),
					h.a
						.class("account-back")
						.attr("href", brand === null ? WEBSITE_URL : brand.appUrl)
						.children(brand === null ? "Back to website" : `Back to ${brand.name}`),
				),
				h.div.class("account-form").children(children),
				h.footer
					.class("account-footer")
					.children(
						h.span("Built on OpenTelemetry."),
						h.a.attr("href", DOCS_URL).children("Documentation"),
					),
			),
	)

/** A line of account-screen prose, as under the title. */
export const AccountLede = <M>(h: Html.H<M>) =>
	h.p.class("font-display text-muted-foreground text-sm leading-relaxed")

/** The account screen's title and the line under it. */
export const AccountIntro = <M>(h: Html.H<M>, options: Readonly<{ title: string; lede: string }>) =>
	h.div
		.class("space-y-2")
		.children(
			Heading(h, { level: 1, variant: "display" }).children(options.title),
			AccountLede(h).children(options.lede),
		)

/** An account form field's label: small mono type, as the secret and key fields draw it. */
export const AccountFieldLabel = <M>(h: Html.H<M>, options: Readonly<{ ids: FieldIds; state: FieldState }>) =>
	FieldLabel(h, { ...options, className: "font-mono text-xs sm:text-xs" })
