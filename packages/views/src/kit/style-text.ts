// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Array as Arr, Record as Rec, String as Str } from "effect"

/** A Foldkit `h.Style` object as CSS text, `fontSize` written `font-size`, for `.attr("style", ...)`. */
export const styleText = (style: Readonly<Record<string, string>>): string =>
	Arr.join(
		Arr.map(
			Rec.toEntries(style),
			([property, value]) => `${Str.snakeToKebab(Str.camelToSnake(property))}: ${value}`,
		),
		"; ",
	)
