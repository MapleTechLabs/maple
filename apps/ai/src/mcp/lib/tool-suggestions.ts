import { rankNameSuggestions } from "@maple/strings"
import { Array as Arr, String as Str } from "effect"

/** Verbs every other tool starts with: sharing one says nothing about which tool was meant. */
const VERBS: ReadonlySet<string> = new Set(["get", "list", "find", "search", "show", "fetch", "v2"])

/** `GET /v2/uptime_monitors` -> `["uptime", "monitor"]`: lower-case words, plurals folded. */
const words = (name: string): ReadonlyArray<string> =>
	Arr.map(
		Arr.filter(Str.split(/[^a-z0-9]+/)(Str.toLowerCase(name)), (word) => word.length > 1),
		(word) => (word.length > 3 && Str.endsWith("s")(word) ? Str.slice(0, -1)(word) : word),
	)

/**
 * The tools a caller most likely meant by a name that does not exist: shared words first
 * (`uptime_monitors` -> `list_uptime_monitors`), then close spellings (`serch_traces`).
 */
export const suggestToolNames = (name: string, available: ReadonlyArray<string>): ReadonlyArray<string> => {
	const asked = Arr.filter(words(name), (word) => !VERBS.has(word))
	return rankNameSuggestions({ text: Str.toLowerCase(name), words: asked }, available, (candidate) => ({
		text: candidate,
		words: words(candidate),
	}))
}

/** What a model reads for an unknown tool name: the likely tools, and where the full list is. */
export const unknownToolMessage = (name: string, available: ReadonlyArray<string>): string => {
	const suggestions = suggestToolNames(name, available)
	const listed = Arr.map(suggestions, (suggestion) => `\`${suggestion}\``)
	return suggestions.length === 0
		? `Unknown tool \`${name}\`. Call tools/list to see the available tools.`
		: `Unknown tool \`${name}\`. Did you mean ${Arr.join(listed, ", ")}? tools/list has every tool.`
}
