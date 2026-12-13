import { Number as Num, Array as Arr, String as Str } from "effect"

// Framework-free state, ids and helpers the Effect UI kit reads.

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
		const end = Num.sum(token.start, token.text.length)
		if (error === null || end <= error.from || token.start >= error.to)
			return [{ ...token, isError: false }]
		const cuts = Arr.dedupe([
			token.start,
			Num.ReducerMax.combine(token.start, error.from),
			Num.ReducerMin.combine(end, error.to),
			end,
		])
		const spans = Arr.makeBy(Num.decrement(cuts.length), (index): readonly [number, number] => [
			cuts[index] ?? 0,
			cuts[Num.increment(index)] ?? 0,
		])
		return Arr.flatMap(spans, ([from, to]) =>
			from === to
				? []
				: [
						{
							...token,
							text: Str.slice(
								Num.subtract(from, token.start),
								Num.subtract(to, token.start),
							)(token.text),
							start: from,
							isError: from >= error.from && to <= error.to,
						},
					],
		)
	})
