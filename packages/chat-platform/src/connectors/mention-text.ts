import { Array as Arr, Number as Num, String as Str } from "effect"

/**
 * A message without the bot's own mention, from the text split around each one. Only the spaces
 * beside a mention go: line breaks and indentation stay, so a pasted log or code block reaches the
 * model as it was written.
 */
export const joinAroundMention = (split: ReadonlyArray<string>): string => {
	const parts = Arr.map(split, (part, index) => {
		const start = index === 0 ? part : Str.replace(/^[ \t]+/u, "")(part)
		return index === Num.decrement(split.length) ? start : Str.replace(/[ \t]+$/u, "")(start)
	})
	// A space only where the mention sat between words, never at a line's edge.
	let joined = ""
	for (const part of parts) {
		if (joined !== "" && part !== "" && !Str.endsWith("\n")(joined) && !Str.startsWith("\n")(part))
			joined += " "
		// A mention alone on its line takes that line with it.
		const rest = Str.endsWith("\n")(joined) ? Str.replace(/^\r?\n/u, "")(part) : part
		joined = `${joined}${rest}`
	}
	// The same on the first line; the next one keeps its indentation.
	return Str.trimEnd(Str.replace(/^(?:[ \t]*\r?\n)+/u, "")(joined))
}
