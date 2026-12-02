// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The chat parity tests' helpers: a Foldkit view beside its port, compared as HTML. */
import { effectUiHtml, firstDifference, foldkitHtml } from "@maple/views/parity/render"
import { Array as Arr, Order, String as Str } from "effect"

// Foldkit's Streamdown glyph also carried `size="14"`, which no SVG reads; the port drops it.
const withoutGlyphSize = (html: string) => Str.replaceAll(' size="14"', "")(html)

// Where lint moves a type or flex class into a kit option or stack, the class tokens come out in
// another order; the browser reads a class attribute as a set, so tokens are compared sorted.
const sortTokens = (classes: string): string =>
	Arr.join(
		Arr.sort(
			Arr.filter(Str.split(" ")(classes), (token) => token !== ""),
			Order.String,
		),
		" ",
	)

/** The markup with each class attribute's tokens sorted. */
export const sortedClasses = (html: string): string =>
	Arr.join(
		Arr.map(Str.split(/class="([^"]*)"/)(html), (piece, index) =>
			index % 2 === 1 ? `class="${sortTokens(piece)}"` : piece,
		),
		"",
	)

type Pair = readonly [Parameters<typeof foldkitHtml>[0], Parameters<typeof effectUiHtml>[0]]

/** One state of a piece: its Foldkit view and its port. */
export const pair = (foldkit: Pair[0], effectUi: Pair[1]): Pair => [foldkit, effectUi]

/** Each pair's Foldkit and Effect UI HTML compared: `null` where they match. */
export const differences = (pairs: ReadonlyArray<Pair>): Promise<ReadonlyArray<string | null>> =>
	Promise.all(
		Arr.map(pairs, async ([foldkit, effectUi]) => {
			const [want, got] = await Promise.all([foldkitHtml(foldkit), effectUiHtml(effectUi)])
			return firstDifference(sortedClasses(withoutGlyphSize(want)), sortedClasses(got))
		}),
	)

export const nulls = (count: number) => Arr.makeBy(count, () => null)
