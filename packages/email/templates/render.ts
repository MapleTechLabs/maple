// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * Renders a template unit to markup with Effect UI's static server render.
 *
 * Build-time only: nothing under `templates/` is imported by `src/`, so the
 * Worker runtime never loads Effect UI.
 */
import type { View } from "effect/ui"
import { Html, HtmlServer } from "effect/ui/html"
import { Number as Num, Effect, Array as Arr, Schema, String as Str } from "effect"

export type H = Html.H<never>

/** What an element accepts as a child. */
export type Child = View.Content<never> | string

/** A unit's root nodes: one element, or a run of siblings. */
export type Unit = (h: H) => ReadonlyArray<Child>

/**
 * A `[[#name]]` hole where the grammar only allows rows or cells. Text there
 * would be foster-parented out of the table in a mail client's parser, so the
 * hole renders as an empty element that {@link renderUnit} swaps back for the token.
 */
export const rowsSlot = (h: H, name: string) => h.tr.attr("data-slot", name)
export const cellsSlot = (h: H, name: string) => h.td.attr("data-slot", name)

const SLOT_ELEMENT = /<(tr|td) data-slot="([A-Za-z0-9_]+)"><\/\1>/g

/** Effect UI's render bookkeeping: instance and text-boundary comments. */
const MARKER = /<!--[^>]*-->/g

const START_TAG = /<([a-zA-Z][\w-]*)((?:\s+[^\s=>]+(?:="[^"]*")?)+)(\s*\/?)>/g
const ATTRIBUTE = /(\s+)([^\s=>]+)(="[^"]*")?/g

/** Effect UI writes an empty value bare (`alt`); the emails keep `alt=""`, as react-email wrote it. */
const quoteBareAttributes = (html: string): string =>
	// oxlint-disable-next-line effecttsgo/prefer-effect-string -- replacer callbacks, which effect/String.replace does not take
	html.replace(START_TAG, (_all: string, tag: string, attributes: string, end: string) => {
		// oxlint-disable-next-line effecttsgo/prefer-effect-string -- as above
		const quoted = attributes.replace(
			ATTRIBUTE,
			(_attribute: string, space: string, name: string, value: string | undefined) =>
				`${space}${name}${value ?? '=""'}`,
		)
		return `<${tag}${quoted}${end}>`
	})

const OPEN = "<div>"
const CLOSE = "</div>"

/** Renders the unit inside one `<div>` (the root takes one node) and cuts the carrier off again. */
export function renderUnit(unit: Unit): Promise<string> {
	const Carrier = Html.component({
		name: "EmailUnit",
		model: Schema.Struct({}),
		message: Schema.Never,
	}).make({ init: () => ({}), update: ($) => $.model, view: (h) => h.div.children(unit(h)) })
	return Effect.runPromise(HtmlServer.renderToHtml(Carrier, {}, { static: true })).then(({ html }) => {
		const markup = quoteBareAttributes(Str.replace(MARKER, "")(html))
		if (!Str.startsWith(OPEN)(markup) || !Str.endsWith(CLOSE)(markup)) {
			return Promise.reject(new Error("Rendered unit is not wrapped in its carrier"))
		}
		return Str.replace(
			SLOT_ELEMENT,
			"[[#$2]]",
		)(Str.slice(OPEN.length, Num.subtract(markup.length, CLOSE.length))(markup))
	})
}

/** The product's hosted mark, filled per email (`src/brand.ts`). */
const MARK_SRC = "[[markSrc]]"

/** Doctype and head around a page body, as react-email used to emit them. */
export function documentShell(body: string): string {
	return Arr.join(
		[
			'<!DOCTYPE html PUBLIC "-//W3C//DTD XHTML 1.0 Transitional//EN" "http://www.w3.org/TR/xhtml1/DTD/xhtml1-transitional.dtd">',
			'<html dir="ltr" lang="en"><head>',
			'<meta content="text/html; charset=UTF-8" http-equiv="Content-Type" />',
			'<meta name="x-apple-disable-message-reformatting" />',
			`<link rel="preload" as="image" href="${MARK_SRC}" />`,
			'</head><body style="background-color:#141210;margin:0;padding:0;">',
			body,
			"</body></html>",
		],
		"",
	)
}

export { MARK_SRC }
