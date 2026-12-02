// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * The chat parity tests' helpers: each view held to the HTML its Foldkit original drew, stored per
 * case (`__parity__/kit/<name>-<i>.html`) before the Foldkit views were removed.
 */
import { effectUiHtml, firstDifference } from "@maple/views/parity/render"
import { Array as Arr, Order, String as Str } from "effect"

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

/** One state of a piece: its view's HTML, rendered on demand. */
export type Rendered = Readonly<{ got: () => Promise<string> }>

export const rendered = (effectUi: Parameters<typeof effectUiHtml>[0]): Rendered => ({
	got: () => effectUiHtml(effectUi),
})

// The Foldkit views' HTML, written with each class attribute's tokens sorted (and the Streamdown
// glyph's unread `size="14"` dropped, which the port never drew).
const BASELINES: Record<string, string> = import.meta.glob("./__parity__/kit/*.html", {
	query: "?raw",
	import: "default",
	eager: true,
})

/** Each case's HTML held to its stored baseline: `null` where they match. */
export const held = (name: string, cases: ReadonlyArray<Rendered>): Promise<ReadonlyArray<string | null>> =>
	Promise.all(
		Arr.map(cases, async ({ got }, index) => {
			const file = `./__parity__/kit/${name}-${index}.html`
			const baseline = BASELINES[file]
			return baseline === undefined
				? `no baseline ${file}`
				: firstDifference(baseline, sortedClasses(await got()))
		}),
	)

export const nulls = (count: number) => Arr.makeBy(count, () => null)
