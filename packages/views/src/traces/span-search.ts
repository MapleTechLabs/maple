import { Array as Arr, Number as Num, Option, Record as Rec, String as Str } from "effect"
import type { SpanNodeData } from "./trace-data"

// Span search inside one trace, shared by the timeline and the waterfall. It reads only what the
// trace's rows carry: name, service, span id and the trimmed span and resource attributes.

const attributesMatch = (attributes: Readonly<Record<string, string>>, q: string): boolean =>
	Rec.some(attributes, (value, key) => Str.includes(q)(Str.toLowerCase(`${key}=${value}`)))

/** Whether the span matches `q`, an already lowercased query: a key, a value or `key=value`. */
export const spanMatches = (span: SpanNodeData, q: string): boolean =>
	Str.includes(q)(Str.toLowerCase(span.spanName)) ||
	Str.includes(q)(Str.toLowerCase(span.serviceName)) ||
	Str.includes(q)(Str.toLowerCase(span.spanId)) ||
	attributesMatch(span.spanAttributes, q) ||
	attributesMatch(span.resourceAttributes, q)

/** The matching span ids in row order (depth first), and the same ids as a set. */
export type SpanMatches = Readonly<{ ids: ReadonlyArray<string>; set: ReadonlySet<string> }>

const NO_MATCHES: SpanMatches = { ids: [], set: new Set() }

const matchingIds = (nodes: ReadonlyArray<SpanNodeData>, q: string): ReadonlyArray<string> =>
	Arr.flatMap(nodes, (node) => [
		...(spanMatches(node, q) ? [node.spanId] : []),
		...matchingIds(node.children, q),
	])

const lastSearch = new WeakMap<ReadonlyArray<SpanNodeData>, { query: string; matches: SpanMatches }>()

/**
 * Every span of the trace matching `query`, folded subtrees included; reused while the tree and
 * the query are the same. A blank query matches nothing.
 */
export const searchSpans = (rootSpans: ReadonlyArray<SpanNodeData>, query: string): SpanMatches => {
	if (Str.trim(query) === "") return NO_MATCHES
	const last = lastSearch.get(rootSpans)
	if (last !== undefined && last.query === query) return last.matches
	const ids = matchingIds(rootSpans, Str.toLowerCase(query))
	const matches: SpanMatches = { ids, set: new Set(ids) }
	lastSearch.set(rootSpans, { query, matches })
	return matches
}

/**
 * Enter / Shift+Enter over `count` matches: the next 1-based cursor, wrapping at both ends. A
 * cursor past `count` (the trace was read again with fewer matches) steps from the last match.
 */
export const stepMatchCursor = (cursor: number, count: number, isShift: boolean): number => {
	if (count === 0) return 0
	const direction = isShift ? -1 : 1
	if (cursor === 0) return isShift ? count : 1
	const at = Num.ReducerMin.combine(cursor, count)
	return Num.increment(Num.remainder(Num.sum(Num.sum(Num.decrement(at), direction), count), count))
}

/** The match the cursor is on, if any. */
export const matchAt = (matches: SpanMatches, cursor: number): Option.Option<string> =>
	cursor > 0 ? Arr.get(matches.ids, Num.decrement(cursor)) : Option.none()
