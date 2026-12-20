// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * Renders a page body with Effect UI's static server render and wraps it in a full document with
 * the compiled CSS inlined. No state script: nothing hydrates, links do the navigation.
 */
import type { View } from "effect/ui"
import { Head } from "effect/ui"
import { Html, HtmlHead, HtmlServer } from "effect/ui/html"
import { Array as Arr, Effect, Schema, String as Str } from "effect"
import { STYLES } from "./styles.generated"

export type H = Html.H<never>
export type Child = View.Content<never> | string | false | null | undefined

/** Effect UI's render bookkeeping comments; escaped text can never contain a raw `<!--`. */
const MARKER = /<!--[^>]*-->/g

export const renderDocument = (title: string, body: (h: H) => Child): Effect.Effect<string> => {
	const Page = Html.component({
		name: "InternalPage",
		model: Schema.Struct({}),
		message: Schema.Never,
	}).make({
		init: () => ({}),
		update: ($) => $.model,
		head: () => [Head.title(title), HtmlHead.lang("en")],
		view: (h) => h.div.class("min-h-dvh").children(body(h)),
	})
	return HtmlServer.renderToHtml(Page, {}, { static: true, budget: 0 }).pipe(
		Effect.map((rendered) =>
			Arr.join(
				[
					"<!DOCTYPE html>",
					`<html ${rendered.htmlAttributes}><head>`,
					'<meta charset="utf-8">',
					'<meta name="viewport" content="width=device-width, initial-scale=1">',
					'<meta name="color-scheme" content="light dark">',
					'<meta name="robots" content="noindex, nofollow">',
					rendered.head,
					`<style>${STYLES}</style>`,
					rendered.bodyAttributes === ""
						? "</head><body>"
						: `</head><body ${rendered.bodyAttributes}>`,
					Str.replace(MARKER, "")(rendered.html),
					"</body></html>",
				],
				"",
			),
		),
	)
}
