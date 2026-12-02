import { Array as Arr, String as Str } from "effect"

// The framework-free part of `./code-editor`: what Effect UI code takes from it.

// `CodeEditor`: a textarea with syntax colouring drawn under it and an optional suggestion list
// (the where-clause and query editors).

/** A coloured run of an editor's text: `start` is its offset, `className` its colour (none is plain). */
export type CodeToken = Readonly<{ text: string; start: number; className?: string }>

/** One completion: what the list shows, its kind tag, and an optional signature and one-line doc. */
export type CodeSuggestion = Readonly<{ label: string; kind: string; detail?: string; doc?: string }>

/** The tokens cut at the error's edges, so the marked span is its own runs. */
export const markedTokens = (
	tokens: ReadonlyArray<CodeToken>,
	error: Readonly<{ from: number; to: number }> | null,
): ReadonlyArray<CodeToken & { isError: boolean }> =>
	Arr.flatMap(tokens, (token) => {
		const end = token.start + token.text.length
		if (error === null || end <= error.from || token.start >= error.to)
			return [{ ...token, isError: false }]
		const cuts = Arr.dedupe([
			token.start,
			Math.max(token.start, error.from),
			Math.min(end, error.to),
			end,
		])
		const spans = Arr.makeBy(cuts.length - 1, (index): readonly [number, number] => [
			cuts[index] ?? 0,
			cuts[index + 1] ?? 0,
		])
		return Arr.flatMap(spans, ([from, to]) =>
			from === to
				? []
				: [
						{
							...token,
							text: Str.slice(from - token.start, to - token.start)(token.text),
							start: from,
							isError: from >= error.from && to <= error.to,
						},
					],
		)
	})
