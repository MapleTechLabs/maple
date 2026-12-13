// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { Html } from "effect/ui/html"
import { indexOfFrom } from "@maple/strings"
import { Number as Num, Array as Arr, String as Str } from "effect"

// The active search marked in a log's text (Effect UI), as `../../ui/logs/highlight`.

const MAX_MATCHES = 40

type Segment = Readonly<{ text: string; match: boolean }>

/** Occurrences of `query` in `text`: one case-insensitive substring, like the backend's `Body ILIKE`. */
const splitOnMatches = (text: string, query: string): ReadonlyArray<Segment> => {
	const needle = Str.toLowerCase(Str.trim(query))
	if (needle === "") return [{ text, match: false }]
	const haystack = Str.toLowerCase(text)
	const step = (
		cursor: number,
		found: number,
		segments: ReadonlyArray<Segment>,
	): readonly [number, ReadonlyArray<Segment>] => {
		if (found >= MAX_MATCHES) return [cursor, segments]
		const at = indexOfFrom(haystack, needle, cursor)
		if (at === -1) return [cursor, segments]
		const before: ReadonlyArray<Segment> =
			at > cursor ? [{ text: Str.slice(cursor, at)(text), match: false }] : []
		return step(Num.sum(at, needle.length), Num.increment(found), [
			...segments,
			...before,
			{ text: Str.slice(at, Num.sum(at, needle.length))(text), match: true },
		])
	}
	const [cursor, segments] = step(0, 0, [])
	if (segments.length === 0) return [{ text, match: false }]
	return cursor < text.length ? [...segments, { text: Str.slice(cursor)(text), match: false }] : segments
}

/** The text with every match of the active search marked; spread it into the parent's children. */
export const HighlightedText = <M>(h: Html.H<M>, text: string, query: string | undefined) =>
	query === undefined || query === ""
		? [text]
		: Arr.map(splitOnMatches(text, query), (segment) =>
				segment.match
					? h.mark
							.attr(
								"class",
								"rounded-xs bg-primary-a3 px-px text-foreground [text-decoration:inherit]",
							)
							.children(segment.text)
					: segment.text,
			)
