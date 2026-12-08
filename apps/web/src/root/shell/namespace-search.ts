/** The org switcher's namespace list: when it earns a search row, and what a query shows. */
import { Option, Array as Arr, String as Str } from "effect"

/** The namespace list's search: it only earns its row once the list is this long. */
export const SEARCH_THRESHOLD = 8

export const hasNamespaceSearch = (observed: ReadonlyArray<string>): boolean =>
	observed.length >= SEARCH_THRESHOLD

const trimmedOf = (query: string) => Str.toLowerCase(Str.trim(query))

/** The observed namespaces the query matches (all of them for a blank query). */
export const matchingNamespaces = (observed: ReadonlyArray<string>, query: string): ReadonlyArray<string> => {
	const trimmed = trimmedOf(query)
	return trimmed === ""
		? observed
		: Arr.filter(observed, (name) => Str.includes(trimmed)(Str.toLowerCase(name)))
}

/** What the list shows for a query: "All namespaces" only unfiltered, the unseen pin while it matches. */
export const namespaceRows = (
	observed: ReadonlyArray<string>,
	pinned: Option.Option<string>,
	query: string,
) => {
	const trimmed = trimmedOf(query)
	const matches = matchingNamespaces(observed, query)
	const unseenPin = Option.filter(
		pinned,
		(name) =>
			!observed.includes(name) && (trimmed === "" || Str.includes(trimmed)(Str.toLowerCase(name))),
	)
	return {
		isFiltered: trimmed !== "",
		matches,
		unseenPin,
		isNoMatch: matches.length === 0 && trimmed !== "",
	}
}
