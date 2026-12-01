// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { Html } from "@effect/ui/html"
import { Array as Arr, Option, Record as Rec, String as Str } from "effect"
import { highlightCode, isHighlighterReady, type Lang } from "../../lib/highlight"

// `highlightCode`'s markup as Effect UI nodes. Foldkit set it as `innerHTML`; Effect UI has no raw
// HTML, so the highlighter's flat token spans are read back into spans with the same attributes.

const ENTITIES: ReadonlyMap<string, string> = new Map([
	["amp", "&"],
	["lt", "<"],
	["gt", ">"],
	["quot", '"'],
	["apos", "'"],
	["#39", "'"],
])

const decode = (text: string): string =>
	// oxlint-disable-next-line effecttsgo/prefer-effect-string -- a replacer callback, which effect/String.replace does not take
	text.replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, (entity: string, name: string) => {
		const named = ENTITIES.get(name)
		if (named !== undefined) return named
		const code = Str.startsWith("#x")(Str.toLowerCase(name))
			? Number.parseInt(Str.slice(2)(name), 16)
			: Str.startsWith("#")(name)
				? Number(Str.slice(1)(name))
				: Number.NaN
		return Number.isFinite(code) ? String.fromCodePoint(code) : entity
	})

const TOKEN = /<span((?:\s+[\w-]+="[^"]*")*)>([^<]*)<\/span>|([^<]+)/g
const ATTRIBUTE = /([\w-]+)="([^"]*)"/g

type Piece = Readonly<{ attributes: Readonly<Record<string, string>> | undefined; text: string }>

/** The highlighter's output as flat pieces: a span's attributes and text, or bare text. */
export const highlightPieces = (html: string): ReadonlyArray<Piece> =>
	Arr.map(Arr.fromIterable(Str.matchAll(TOKEN)(html)), (match): Piece => {
		const bare = match[3]
		if (bare !== undefined) return { attributes: undefined, text: decode(bare) }
		const attributes = Arr.map(
			Arr.fromIterable(Str.matchAll(ATTRIBUTE)(match[1] ?? "")),
			(pair) => [pair[1] ?? "", decode(pair[2] ?? "")] as const,
		)
		return { attributes: Rec.fromEntries(attributes), text: decode(match[2] ?? "") }
	})

/**
 * The `<code>` with highlighted children. Keyed by whether the highlighter has loaded: the loader
 * recolours the pending span in place, so a later render replaces the whole element, never that span.
 */
export const HighlightedCode = <M>(h: Html.H<M>, code: string, lang: Lang) =>
	h.code.key(isHighlighterReady() ? "highlighted" : "pending").children(
		Arr.map(highlightPieces(highlightCode(code, lang)), (piece) =>
			Option.match(Option.fromNullishOr(piece.attributes), {
				onNone: () => piece.text,
				onSome: (attributes) => h.span.attrs(attributes).children(piece.text),
			}),
		),
	)
