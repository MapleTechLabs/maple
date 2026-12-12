import { rankNameSuggestions } from "@maple/strings"
import { Array as Arr, String as Str } from "effect"

/** `Organization_Memberships` -> `["organization", "membership"]`: lower-case words, plurals folded. */
export const words = (text: string): ReadonlyArray<string> =>
	Arr.map(
		Arr.filter(Str.split(/[^a-z0-9]+/)(Str.toLowerCase(text)), (word) => word.length > 1),
		(word) =>
			word.length > 3 && Str.endsWith("s")(word) && !Str.endsWith("ss")(word)
				? Str.slice(0, -1)(word)
				: word,
	)

export { editDistance } from "@maple/strings"

const nameParts = (text: string) => ({ text: Str.toLowerCase(text), words: words(text) })

export const suggestNames = (asked: string, available: ReadonlyArray<string>): ReadonlyArray<string> =>
	rankNameSuggestions(nameParts(asked), available, nameParts)

/** "Did you mean `a` or `b`?" or the empty string. */
export const didYouMean = (asked: string, available: ReadonlyArray<string>): string => {
	const suggestions = suggestNames(asked, available)
	return suggestions.length === 0
		? ""
		: ` Did you mean ${Arr.join(
				Arr.map(suggestions, (s) => `\`${s}\``),
				" or ",
			)}?`
}
