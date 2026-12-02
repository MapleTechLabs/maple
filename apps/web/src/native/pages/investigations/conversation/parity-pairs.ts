// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The chat parity tests' helpers: a Foldkit view beside its port, compared as HTML. */
import { effectUiHtml, firstDifference, foldkitHtml } from "@maple/views/parity/render"
import { Array as Arr, String as Str } from "effect"

// Foldkit's Streamdown glyph also carried `size="14"`, which no SVG reads; the port drops it.
const withoutGlyphSize = (html: string) => Str.replaceAll(' size="14"', "")(html)

type Pair = readonly [Parameters<typeof foldkitHtml>[0], Parameters<typeof effectUiHtml>[0]]

/** One state of a piece: its Foldkit view and its port. */
export const pair = (foldkit: Pair[0], effectUi: Pair[1]): Pair => [foldkit, effectUi]

/** Each pair's Foldkit and Effect UI HTML compared: `null` where they match. */
export const differences = (pairs: ReadonlyArray<Pair>): Promise<ReadonlyArray<string | null>> =>
	Promise.all(
		Arr.map(pairs, async ([foldkit, effectUi]) => {
			const [want, got] = await Promise.all([foldkitHtml(foldkit), effectUiHtml(effectUi)])
			return firstDifference(withoutGlyphSize(want), got)
		}),
	)

export const nulls = (count: number) => Arr.makeBy(count, () => null)
