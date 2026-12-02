// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * Renders an Effect UI view to normalised HTML, so a test can hold it to a stored baseline (the
 * markup the Foldkit original drew, `./baseline`): equal markup under the same stylesheet is an
 * equal page. Test-only.
 */
import type { View } from "@effect/ui"
import { Html, HtmlServer } from "@effect/ui/html"
import { Array as Arr, Effect, type Layer, Option, Record as Rec, Schema, String as Str } from "effect"

/** Render bookkeeping: only comment markers (no attributes). */
const MARKERS = [/<!--[^>]*-->/g]

const START_TAG = /<([a-zA-Z][\w-]*)((?:\s+[^\s=>]+(?:="[^"]*")?)+)(\s*\/?)>/g
const ATTRIBUTE = /[^\s=>]+(?:="[^"]*")?/g

/**
 * One start tag with its attributes sorted; a bare boolean (`disabled`) is the same DOM as `disabled=""`,
 * and `&gt;` in a quoted value (Effect UI escapes it, the stored Foldkit markup does not) the same value as `>`.
 */
const sortedStartTag = (tag: string, attributes: string, end: string): string => {
	const list = Arr.map(
		Option.getOrElse(Str.match(ATTRIBUTE)(attributes), () => []),
		(attribute) =>
			Str.includes("=")(attribute) ? Str.replaceAll("&gt;", ">")(attribute) : `${attribute}=""`,
	)
	return `<${tag} ${Arr.join(Arr.sort(list, Str.Order), " ")}${end}>`
}

const normalise = (html: string): string =>
	// oxlint-disable-next-line effecttsgo/prefer-effect-string -- a replacer callback, which effect/String.replace does not take
	Arr.reduce(MARKERS, html, (text, marker) => Str.replace(marker, "")(text)).replace(
		START_TAG,
		(_all: string, tag: string, attributes: string, end: string) => sortedStartTag(tag, attributes, end),
	)

/** The Effect UI view's HTML. */
export const effectUiHtml = (view: (h: Html.H<unknown>) => View.Content<unknown>): Promise<string> => {
	const Probe = Html.component({
		name: "ParityProbe",
		model: Schema.Struct({}),
		// Any value is a message, so a view under test can carry a handler's message.
		message: Schema.Unknown,
	}).make({ init: () => ({}), update: ($) => $.model, view: (h) => view(h) })
	return Effect.runPromise(HtmlServer.renderToHtml(Probe, {}, { static: true })).then(({ html }) =>
		normalise(html),
	)
}

/**
 * Long decimals rounded to 6 places. Math results can differ in the last digit between platforms
 * (a laptop and CI), so markup that stores computed coordinates is compared at this precision.
 */
export const withStableNumbers = (html: string): string =>
	Arr.join(
		Arr.map(Str.split(/(\d+\.\d{7,})/)(html), (part, index) =>
			index % 2 === 1 ? String(Math.round(Number(part) * 1e6) / 1e6) : part,
		),
		"",
	)

/** Where two renders first differ, with some markup around it, or `null` when they are equal. */
export const firstDifference = (want: string, got: string): string | null => {
	if (want === got) return null
	const at = Option.getOrElse(
		Arr.findFirstIndex(Arr.range(0, want.length), (index) => want[index] !== got[index]),
		() => want.length,
	)
	const from = Math.max(0, at - 80)
	return `at ${at}\n  want: …${Str.slice(from, at + 80)(want)}\n  got:  …${Str.slice(from, at + 80)(got)}`
}

/**
 * A whole Effect UI component's HTML, rendered on the server with `layer` (fake queries and
 * Commands): the server waits for the queries, so the page shows what the fakes answer.
 */
export const componentHtml = <Name extends string, Props, Model, Msg, Events, R>(
	component: Parameters<
		typeof HtmlServer.renderToHtml<Name, Props, Model, Msg, Events, R, Html.Elements>
	>[0],
	props: Props,
	layer: Layer.Layer<R>,
): Promise<string> =>
	Effect.runPromise(
		HtmlServer.renderToHtml(component, Effect.succeed(props), { static: true }).pipe(
			Effect.provide(layer),
		),
	).then(({ html }) => normalise(html))

/** `T` with each field that may be `undefined` made optional instead, as exact optional property types want. */
export type Defined<T> = { [K in keyof T as undefined extends T[K] ? never : K]: T[K] } & {
	[K in keyof T as undefined extends T[K] ? K : never]?: Exclude<T[K], undefined>
}

/** The object without its `undefined` fields: test cases list options a call site leaves out as `undefined`. */
export const definedFields = <T extends object>(value: T): Defined<T> =>
	// SAFETY: the same fields minus the undefined ones, which is what `Defined<T>` describes.
	Rec.filter(value as Record<string, unknown>, (field) => field !== undefined) as Defined<T>
