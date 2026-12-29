/**
 * The command palette's entries for a query: browse mode for an empty one, the trace for a pasted
 * trace ID, the fuzzy top matches otherwise. Pure; `native/shell/CommandPalette` draws them.
 */
import { fuzzySearch, type FuzzyOptions } from "@maple/strings"
import { Array as Arr, Number as Num, Option, Order, String as Str } from "effect"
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
	traceEntryFor,
} from "./palette-entries"

/** The palette dialog's id. */
export const PALETTE_ID = "command-palette"

/** What the entries read from the shell (the palette's own services read is in its Model). */
export type Context = Omit<EntryInputs, "serviceNames" | "resources">

export type Shown = Readonly<{ entries: ReadonlyArray<PaletteEntry>; isSearch: boolean }>

/** Title-weighted, threshold 0.35. */
const SEARCH_OPTIONS: FuzzyOptions<SearchEntry> = {
	keys: [
		{ get: (entry) => entry.title, weight: 0.7 },
		{ get: (entry) => entry.keywords, weight: 0.3 },
	],
	threshold: 0.35,
}

const queryTokensOf = (query: string): ReadonlyArray<string> =>
	Arr.filter(Str.split(/\s+/u)(Str.toLowerCase(query)), Str.isNonEmpty)

/** Whether `text` has a word starting with `needle` ("serv" in "Service Map", not in "Overview"). */
const hasWordStart = (text: string, needle: string): boolean => {
	const lowered = Str.toLowerCase(text)
	return (
		Str.startsWith(needle)(lowered) ||
		Arr.some(Str.split(/[\s\-_./:]+/u)(lowered), (word) => Str.startsWith(needle)(word))
	)
}

/** Every query token starts a word in the entry's title or keywords. */
const isWordStartMatch = (entry: SearchEntry, tokens: ReadonlyArray<string>): boolean =>
	tokens.length > 0 &&
	Arr.every(tokens, (token) => hasWordStart(entry.title, token) || hasWordStart(entry.keywords, token))

/**
 * The search over the entries the viewer can be shown, best first.
 *
 * Word-start candidates are gathered across all visible entries (covering cross-field multi-word
 * queries whose tokens span title and keywords) and ordered by `fuzzySearch`'s title-weighted rank
 * first, then by title-token match count. When no entry has a word-start match, fuzzy results act
 * as the typo fallback.
 */
const rankedIds = (entries: ReadonlyArray<PaletteEntry>, query: string): ReadonlyArray<string> => {
	const searchEntries = searchEntriesOf(entries)
	const fuzzyItems = Arr.map(fuzzySearch(searchEntries, query, SEARCH_OPTIONS), ({ item }) => item)
	const tokens = queryTokensOf(query)
	const wordStartEntries = Arr.filter(searchEntries, (item) => isWordStartMatch(item, tokens))
	if (wordStartEntries.length === 0) return Arr.map(fuzzyItems, (item) => item.id)

	const fuzzyRank = new Map(Arr.map(fuzzyItems, (item, index) => [item.id, index] as const))
	const titleHitsOf = (entry: SearchEntry): number =>
		Arr.filter(tokens, (token) => hasWordStart(entry.title, token)).length
	const byWordStartRank = Order.combineAll<SearchEntry>([
		Order.mapInput(Order.Number, (entry) => fuzzyRank.get(entry.id) ?? Number.POSITIVE_INFINITY),
		Order.mapInput(Order.Number, (entry) => Num.multiply(-1, titleHitsOf(entry))),
	])
	return Arr.map(Arr.sort(wordStartEntries, byWordStartRank), (item) => item.id)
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
	const trace = traceEntryFor(query)
	if (Option.isSome(trace)) return { entries: [trace.value], isSearch: true }
	const byId = new Map(Arr.map(entries, (entry) => [entry.id, entry] as const))
	const ranked = Arr.flatMap(rankedIds(entries, query), (id) => Arr.fromNullishOr(byId.get(id))).slice(
		0,
		MAX_RESULTS,
	)
	return { entries: ranked, isSearch: true }
}

const sameItems = <A>(a: ReadonlyArray<A>, b: ReadonlyArray<A>) =>
	a === b || (a.length === b.length && Arr.every(a, (item, index) => item === b[index]))

export type ShownInputs = Readonly<{ query: string }> &
	Pick<EntryInputs, "serviceNames" | "resources"> &
	Context &
	Readonly<{ visibleFlagged: ReadonlyArray<string>; audience: NavAudience }>

const sameLastApiTrace = (a: ShownInputs["lastApiTrace"], b: ShownInputs["lastApiTrace"]): boolean => {
	const left = a ?? null
	const right = b ?? null
	if (left === right) return true
	if (left === null || right === null) return false
	return (
		left.traceId === right.traceId &&
		left.method === right.method &&
		left.path === right.path &&
		left.durationMs === right.durationMs &&
		left.status === right.status
	)
}

const sameInputs = (a: ShownInputs, b: ShownInputs) =>
	a.query === b.query &&
	a.theme === b.theme &&
	sameItems(a.serviceNames, b.serviceNames) &&
	a.resources === b.resources &&
	sameItems(a.dashboards, b.dashboards) &&
	sameItems(a.favorites, b.favorites) &&
	sameItems(a.visibleFlagged, b.visibleFlagged) &&
	a.audience === b.audience &&
	sameLastApiTrace(a.lastApiTrace, b.lastApiTrace)

/** Every render rebuilds the context, so the last answer is kept by its inputs, not by reference. */
let lastShown: { inputs: ShownInputs; shown: Shown } | null = null

/** The entries shown for a query and what the shell passes, kept while those inputs stay the same. */
export const shownFor = (inputs: ShownInputs): Shown => {
	if (lastShown !== null && sameInputs(lastShown.inputs, inputs)) return lastShown.shown
	const shown = computeShownEntries(inputs)
	lastShown = { inputs, shown }
	return shown
}
