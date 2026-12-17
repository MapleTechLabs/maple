// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { tokenFallback } from "@maple/ui/lib/colors"
import { Effect, Queue, Schema, Stream, Array as Arr, Record as Rec, String as Str } from "effect"
import { UiSchema } from "effect/ui"

/**
 * Design tokens resolved to literal colours, keyed by custom property name (`--chart-1`).
 * Canvas cannot read `var()`, so charts take literals; reading them is DOM work, done by a Mount.
 */
export const ThemeColors = Schema.Record(Schema.String, Schema.String)
export type ThemeColors = typeof ThemeColors.Type

export const ThemeMessage = UiSchema.TaggedEnum({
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

/** A plot colour token against a resolved snapshot. Normalizes Tailwind's `--color-*` alias so
 * `var(--color-severity-error)` and `var(--severity-error)` hit the same resolved entry. */
export const resolveColor = (
	colors: ThemeColors,
	token: string,
	fallback: string = tokenFallback(token),
): string => {
	const property = tokenProperty(token)
	if (property === undefined) return token
	const direct = colors[property]
	if (direct !== undefined && direct !== "") return direct
	// Identity hues are theme-independent. Keep the assigned colour even when a chart
	// supplies a generic fallback and has not mounted the identity tokens.
	if (Str.startsWith("--identity-")(property)) return tokenFallback(property)
	if (Str.startsWith("--color-")(property)) {
		const base = colors[`--${Str.slice("--color-".length)(property)}`]
		if (base !== undefined && base !== "") return base
	}
	return fallback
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
