import { String as Str } from "effect"

/**
 * Text an agent reported, as one line that is safe to show a person: no newlines, control or
 * format characters (bidi overrides, zero-width). Null when nothing is left.
 */
export const cleanLine = (text: string | null | undefined): string | null => {
	// Newlines and tabs are control characters too. They stay for the second step, so "a\nb" is two words.
	const visible = Str.replace(/(?!\s)[\p{Cc}\p{Cf}]/gu, "")(text ?? "")
	const trimmed = Str.trim(Str.replace(/\s+/g, " ")(visible))
	return trimmed === "" ? null : trimmed
}
