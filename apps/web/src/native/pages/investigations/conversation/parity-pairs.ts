// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The chat parity tests' helpers: a Foldkit view beside its port, compared as HTML. */
import { effectUiHtml, firstDifference, foldkitHtml } from "@maple/views/parity/render"
import { Array as Arr, Order, String as Str } from "effect"
import type { Html as FoldkitHtml, HtmlBuilder } from "foldkit/html"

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

/** One state of a piece: its Foldkit view's HTML and its port's, rendered on demand. */
export type Pair = Readonly<{ want: () => Promise<string>; got: () => Promise<string> }>

export const pair = <M>(
	foldkit: (h: HtmlBuilder<M>) => FoldkitHtml,
	effectUi: Parameters<typeof effectUiHtml>[0],
): Pair => ({ want: () => foldkitHtml(foldkit), got: () => effectUiHtml(effectUi) })

// The Foldkit views' HTML, normalised as compared, stored once per case (`__parity__/kit/<name>-<i>.html`).
const BASELINES: Record<string, string> = import.meta.glob("./__parity__/kit/*.html", {
	query: "?raw",
	import: "default",
	eager: true,
})

/**
 * Each pair's Effect UI HTML held to its stored Foldkit baseline: `null` where they match. With
 * `WRITE_KIT_BASELINES=1` the Foldkit side is written as the baseline first.
 */
export const held = (name: string, pairs: ReadonlyArray<Pair>): Promise<ReadonlyArray<string | null>> =>
	Promise.all(
		Arr.map(pairs, async ({ want, got }, index) => {
			const file = `./__parity__/kit/${name}-${index}.html`
			if (process.env["WRITE_KIT_BASELINES"] === "1") {
				const { mkdir, writeFile } = await import("node:fs/promises")
				const target = new URL(file, import.meta.url)
				await mkdir(new URL("./__parity__/kit/", import.meta.url), { recursive: true })
				await writeFile(target, sortedClasses(withoutGlyphSize(await want())))
				return null
			}
			const baseline = BASELINES[file]
			return baseline === undefined ? `no baseline ${file}` : firstDifference(baseline, sortedClasses(await got()))
		}),
	)

/** Each pair's Foldkit and Effect UI HTML compared: `null` where they match. */
export const differences = (pairs: ReadonlyArray<Pair>): Promise<ReadonlyArray<string | null>> =>
	Promise.all(
		Arr.map(pairs, async ({ want, got }) => {
			const [foldkit, effectUi] = await Promise.all([want(), got()])
			return firstDifference(sortedClasses(withoutGlyphSize(foldkit)), sortedClasses(effectUi))
		}),
	)

export const nulls = (count: number) => Arr.makeBy(count, () => null)
