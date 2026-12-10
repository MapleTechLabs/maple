// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * Renders an Effect UI view or component to normalised HTML for tests. Test-only.
 */
import type { View } from "effect/ui"
import { Html, HtmlServer } from "effect/ui/html"
import { Array as Arr, Effect, type Layer, Option, Record as Rec, Schema, String as Str } from "effect"

/** Render bookkeeping: only comment markers (no attributes). */
const MARKERS = [/<!--[^>]*-->/g]

const START_TAG = /<([a-zA-Z][\w-]*)((?:\s+[^\s=>]+(?:="[^"]*")?)+)(\s*\/?)>/g
const ATTRIBUTE = /[^\s=>]+(?:="[^"]*")?/g

/** One start tag with its attributes sorted; bare boolean attributes are normalised. */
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

/** Render an Effect UI view fragment to normalised HTML. */
export const effectUiHtml = (view: (h: Html.H<unknown>) => View.Content<unknown>): Promise<string> => {
	const Probe = Html.component({
		name: "RenderProbe",
		model: Schema.Struct({}),
		message: Schema.Unknown,
	}).make({ init: () => ({}), update: ($) => $.model, view: (h) => view(h) })
	return Effect.runPromise(HtmlServer.renderToHtml(Probe, {}, { static: true })).then(({ html }) =>
		normalise(html),
	)
}

/**
 * Render an Effect UI component to normalised HTML with the provided layer (fake queries and
 * commands).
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
