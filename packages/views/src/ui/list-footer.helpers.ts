import { String as Str } from "effect"

// The framework-free part of `./list-footer`: what Effect UI code takes from it.

const count = (value: number) => value.toLocaleString("en-US")

/** The count line, or `null` without a count or noun. */
export const countText = (
	options: Readonly<{
		shown?: number | undefined
		total?: number | undefined
		noun?: string | undefined
		singular?: string | undefined
		isCapped?: boolean | undefined
		hasMore?: boolean | undefined
	}>,
): string | null => {
	const { shown, total, noun } = options
	if (shown === undefined || noun === undefined || noun === "") return null
	const one =
		options.singular ??
		(/[^s]s$/.test(noun) && !Str.endsWith("ies")(noun) ? Str.slice(0, -1)(noun) : noun)
	const nounFor = (n: number) => (n === 1 ? one : noun)
	// An unbounded total (Infinity) says "more", never "∞".
	if (total !== undefined && total > shown && !Number.isFinite(total))
		return `Showing ${count(shown)} ${nounFor(shown)}, more available`
	if (total !== undefined && total > shown)
		return `Showing ${count(shown)} of ${count(total)} ${nounFor(total)}`
	if (options.isCapped === true)
		return `Showing first ${count(shown)} ${nounFor(shown)}, narrow the filters to see more`
	if (options.hasMore === true) return `Showing ${count(shown)} ${nounFor(shown)}, more available`
	return `${count(shown)} ${nounFor(shown)}`
}
