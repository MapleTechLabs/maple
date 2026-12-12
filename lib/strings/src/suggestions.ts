import { Array as Arr, Order } from "effect"

/** Levenshtein distance with a single working row. */
export const editDistance = (a: string, b: string): number => {
	const previous = Arr.makeBy(b.length + 1, (index) => index)
	for (let i = 1; i <= a.length; i++) {
		let diagonal = previous[0] ?? 0
		previous[0] = i
		for (let j = 1; j <= b.length; j++) {
			const above = previous[j] ?? 0
			const left = previous[j - 1] ?? 0
			previous[j] = Math.min(above + 1, left + 1, diagonal + (a[i - 1] === b[j - 1] ? 0 : 1))
			diagonal = above
		}
	}
	return previous[b.length] ?? 0
}

interface Scored {
	readonly name: string
	readonly shared: number
	readonly distance: number
}

const byRelevance = Order.combine(
	Order.mapInput(Order.flip(Order.Number), (scored: Scored) => scored.shared),
	Order.mapInput(Order.Number, (scored: Scored) => scored.distance),
)

interface NameParts {
	readonly text: string
	readonly words: ReadonlyArray<string>
}

/** Prefer shared words, then close spellings. Each caller chooses how to normalize a name. */
export const rankNameSuggestions = (
	asked: NameParts,
	available: ReadonlyArray<string>,
	describe: (name: string) => NameParts,
): ReadonlyArray<string> => {
	const scored = Arr.flatMap(available, (candidate): ReadonlyArray<Scored> => {
		const parts = describe(candidate)
		const shared = Arr.filter(asked.words, (word) => parts.words.includes(word)).length
		const distance = editDistance(asked.text, parts.text)
		const close = distance <= Math.max(2, Math.floor(candidate.length / 4))
		return shared > 0 || close ? [{ name: candidate, shared, distance }] : []
	})
	return Arr.map(Arr.take(Arr.sort(scored, byRelevance), 3), (item) => item.name)
}
