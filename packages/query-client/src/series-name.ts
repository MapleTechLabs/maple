import { Number as Num } from "effect"

// Series and metadata share the same row. Current, previous and derived columns
// must claim distinct keys, even when a group already looks like a generated name.
export const claimSeriesName = (used: Set<string>, base: string): string => {
	let name = base
	let suffix = 2
	while (name === "bucket" || name === "partial" || name === "__proto__" || used.has(name)) {
		name = `${base} (${suffix})`
		suffix = Num.increment(suffix)
	}
	used.add(name)
	return name
}
