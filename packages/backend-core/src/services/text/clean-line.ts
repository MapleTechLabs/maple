import { String as Str } from "effect"

/**
 * Text an agent reported, as one line that is safe to show a person: no newlines, control or
 * format characters (bidi overrides, zero-width). Null when nothing is left.
 */
export const cleanLine = (text: string | null | undefined): string | null => {
	// Whitespace (newlines included) becomes one space first, so "a\nb" stays two words.
	const spaced = Str.replace(/\s+/g, " ")(text ?? "")
	const trimmed = Str.trim(Str.replace(/[\p{Cc}\p{Cf}]/gu, "")(spaced))
	return trimmed === "" ? null : trimmed
}
