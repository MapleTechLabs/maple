// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import { FieldLabel, type FieldIds, type FieldState } from "@maple/views/kit/Field"
import { Heading } from "@maple/views/kit/Heading"
import { Icon } from "@maple/views/kit/Icon"
import { brandMark } from "../../platform/brand"
import { ACCOUNT_BRAND as BRAND } from "../../platform/clerk-satellite"

// `AccountLayout` (Effect UI): `layout/account-layout`'s frame for the signed-out screens, with the
// intro and field label its forms share.

const WEBSITE_URL = BRAND.websiteUrl
const DOCS_URL = BRAND.docsUrl

const wordmark = <M>(h: Html.H<M>, className: string, size: number) =>
	h.a
		.class(className)
		.attrs({ href: WEBSITE_URL, "aria-label": `${BRAND.name} home` })
		.children(Icon(h, brandMark(BRAND).icon, { size }).attr("aria-hidden", "true"), h.span(BRAND.name))

/** The account layout: artwork left, form right. */
export const AccountLayout = <M>(h: Html.H<M>, children: ReadonlyArray<View.Content<M>>) =>
	h.main.class("account-layout dark").children(
		h.aside
			.class("account-art")
			.children(
				...(BRAND.account.art === null
					? []
					: [
							h.img
								.class("account-art-image")
								.attrs({ src: BRAND.account.art, alt: "", fetchpriority: "high" }),
						]),
				wordmark(h, "account-wordmark", 30),
				h.div
					.class("account-art-copy")
					.children(
						h.p.class("account-eyebrow").children(BRAND.account.eyebrow),
						h.p
							.class("account-art-headline")
							.children(BRAND.account.headline[0], h.br, BRAND.account.headline[1]),
						h.p(BRAND.account.body[0], h.br, BRAND.account.body[1]),
					),
			),
		h.section
			.class("account-content")
			.attr("aria-label", `Your ${BRAND.name} account`)
			.children(
				h.header
					.class("account-header")
					.children(
						wordmark(h, "account-mobile-wordmark", 26),
						h.a.class("account-back").attr("href", WEBSITE_URL).children("Back to website"),
					),
				h.div.class("account-form").children(children),
				h.footer
					.class("account-footer")
					.children(
						h.span(BRAND.account.footnote),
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
