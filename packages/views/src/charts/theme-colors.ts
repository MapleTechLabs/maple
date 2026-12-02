import { tokenFallback } from "@maple/ui/lib/colors"
import { Effect, Queue, Schema, Stream, Array as Arr, Record as Rec, String as Str } from "effect"
import { Mount } from "foldkit"
import { defineMessageUnion } from "foldkit/message"

/**
 * Design tokens resolved to literal colours, keyed by custom property name (`--chart-1`).
 * Canvas cannot read `var()`, so charts take literals; reading them is DOM work, done by a Mount.
 */
export const ThemeColors = Schema.Record(Schema.String, Schema.String)
export type ThemeColors = typeof ThemeColors.Type

export const ThemeMessage = /* @__PURE__ */ defineMessageUnion({
	ResolvedThemeColors: { colors: ThemeColors },
})
export type ThemeMessage = typeof ThemeMessage.Type

/** The custom property a token names, or `undefined` for a literal colour. */
export const tokenProperty = (token: string): string | undefined => {
	const inner =
		Str.startsWith("var(")(token) && Str.endsWith(")")(token) ? Str.trim(Str.slice(4, -1)(token)) : token
	const name = Str.includes(",")(inner) ? token : inner
	return Str.startsWith("--")(name) ? name : undefined
}

/** A plot colour token against a resolved snapshot. */
export const resolveColor = (
	colors: ThemeColors,
	token: string,
	fallback: string = tokenFallback(token),
): string => {
	const property = tokenProperty(token)
	if (property === undefined) return token
	const value = colors[property]
	return value === undefined || value === "" ? fallback : value
}

const readTokens = (element: Element, tokens: ReadonlyArray<string>): ThemeColors => {
	const style = getComputedStyle(element)
	return Rec.fromEntries(
		Arr.flatMap(tokens, (token) => {
			const property = tokenProperty(token)
			return property === undefined ? [] : [[property, Str.trim(style.getPropertyValue(property))]]
		}),
	)
}

/**
 * Reads `tokens` off the element (custom properties inherit from `<html>`) now and again on every
 * light/dark flip of the `<html>` class, like `usePlotColors` re-resolving on `useTheme`.
 */
export const ResolveThemeColors = /* @__PURE__ */ Mount.defineStream("ResolveThemeColors", {
	args: { tokens: Schema.Array(Schema.String) },
	messages: [ThemeMessage.ResolvedThemeColors],
	execute: ({ element, tokens }) => themeColorsStream(element, tokens),
})

/** The theme Mount's body, for either framework's Mount. */
export const themeColorsStream = (
	element: Element,
	tokens: ReadonlyArray<string>,
): Stream.Stream<ThemeMessage> =>
	Stream.callback<ThemeMessage>((queue) =>
		Effect.acquireRelease(
			Effect.sync(() => {
				const emit = () =>
					Queue.offerUnsafe(
						queue,
						ThemeMessage.ResolvedThemeColors({ colors: readTokens(element, tokens) }),
					)
				emit()
				const observer = new MutationObserver(emit)
				observer.observe(document.documentElement, {
					attributes: true,
					attributeFilter: ["class"],
				})
				return observer
			}),
			(observer) => Effect.sync(() => observer.disconnect()),
		).pipe(Effect.flatMap(() => Effect.never)),
	)
