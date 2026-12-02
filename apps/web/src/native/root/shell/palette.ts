/**
 * The command palette's entries for a query: browse mode for an empty one, the fuzzy top matches
 * otherwise. Pure; `native/shell/CommandPalette` draws them.
 */
import { fuzzySearch, type FuzzyOptions } from "@maple/strings"
import { Array as Arr, String as Str } from "effect"
import type { NavAudience } from "./nav"
import {
	browseEntries,
	entriesFor,
	type EntryInputs,
	MAX_RESULTS,
	type PaletteEntry,
	paletteEntries,
	type SearchEntry,
	searchEntriesOf,
} from "./palette-entries"

/** The palette dialog's id. */
export const PALETTE_ID = "command-palette"

/** What the entries read from the shell (the palette's own services read is in its Model). */
export type Context = Omit<EntryInputs, "serviceNames">

export type Shown = Readonly<{ entries: ReadonlyArray<PaletteEntry>; isSearch: boolean }>

/** Title-weighted, threshold 0.35. */
const SEARCH_OPTIONS: FuzzyOptions<SearchEntry> = {
	keys: [
		{ get: (entry) => entry.title, weight: 0.7 },
		{ get: (entry) => entry.keywords, weight: 0.3 },
	],
	threshold: 0.35,
}

/** A title with a word starting with the query ("serv" in "Service Map", not in "Overview"). */
const isWordStartMatch = (title: string, query: string): boolean => {
	const needle = Str.toLowerCase(query)
	const lowered = Str.toLowerCase(title)
	return (
		Str.startsWith(needle)(lowered) ||
		Arr.some(Str.split(/[\s\-_./:]+/)(lowered), (word) => Str.startsWith(needle)(word))
	)
}

/**
 * The fuzzy search over the entries the viewer can be shown, best first. When some titles have
 * a word starting with the query, the fuzzy mid-word hits drop out; a typo still falls back to them.
 */
const rankedIds = (entries: ReadonlyArray<PaletteEntry>, query: string): ReadonlyArray<string> => {
	const items = Arr.map(fuzzySearch(searchEntriesOf(entries), query, SEARCH_OPTIONS), ({ item }) => item)
	const prefixed = Arr.filter(items, (item) => isWordStartMatch(item.title, query))
	return Arr.map(prefixed.length > 0 ? prefixed : items, (item) => item.id)
}

/** Browse mode for an empty query; otherwise the fuzzy top matches, ranked in render as cmdk does. */
const computeShownEntries = (inputs: ShownInputs): Shown => {
	const all = entriesFor(paletteEntries(inputs), inputs.audience)
	const entries = Arr.filter(
		all,
		(entry) => entry.flaggedBy === undefined || inputs.visibleFlagged.includes(entry.flaggedBy),
	)
	const query = Str.trim(inputs.query)
	if (query === "") return { entries: browseEntries(entries), isSearch: false }
	const byId = new Map(Arr.map(entries, (entry) => [entry.id, entry] as const))
	const ranked = Arr.flatMap(rankedIds(entries, query), (id) => Arr.fromNullishOr(byId.get(id))).slice(
		0,
		MAX_RESULTS,
	)
	return { entries: ranked, isSearch: true }
}

const sameItems = <A>(a: ReadonlyArray<A>, b: ReadonlyArray<A>) =>
	a === b || (a.length === b.length && Arr.every(a, (item, index) => item === b[index]))

export type ShownInputs = Readonly<{ query: string; serviceNames: ReadonlyArray<string> }> &
	Context &
	Readonly<{ visibleFlagged: ReadonlyArray<string>; audience: NavAudience }>

const sameInputs = (a: ShownInputs, b: ShownInputs) =>
	a.query === b.query &&
	a.theme === b.theme &&
	a.brand === b.brand &&
	sameItems(a.serviceNames, b.serviceNames) &&
	sameItems(a.dashboards, b.dashboards) &&
	sameItems(a.favorites, b.favorites) &&
	sameItems(a.visibleFlagged, b.visibleFlagged) &&
	a.audience === b.audience

/** Every render rebuilds the context, so the last answer is kept by its inputs, not by reference. */
let lastShown: { inputs: ShownInputs; shown: Shown } | null = null

/** The entries shown for a query and what the shell passes, kept while those inputs stay the same. */
export const shownFor = (inputs: ShownInputs): Shown => {
	if (lastShown !== null && sameInputs(lastShown.inputs, inputs)) return lastShown.shown
	const shown = computeShownEntries(inputs)
	lastShown = { inputs, shown }
	return shown
}
