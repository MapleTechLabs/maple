// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { Html } from "@effect/ui/html"
import { typographyClass, type TypographyOptions as FoldkitTypographyOptions } from "../ui/typography"

// `Typography` (Effect UI): a run of text on the type scale, the classes of `../ui/typography`.
// It returns the element's builder: the caller adds attributes, handlers and children.

export type { TypographyHoverTone, TypographySize, TypographyTone, TypographyWeight } from "../ui/typography"

export type TypographyOptions = Omit<FoldkitTypographyOptions<never>, "attributes">

const element = <M>(h: Html.H<M>, as: NonNullable<TypographyOptions["as"]>) => {
	switch (as) {
		case "span":
			return h.span
		case "p":
			return h.p
		case "div":
			return h.div
	}
}

/** A `span` (or `p`, `div`) carrying the size, tone and weight tokens. */
export const Typography = <M>(h: Html.H<M>, options: TypographyOptions) =>
	element(h, options.as ?? "span").class(typographyClass(options))
