/** The Ingestion tab's rule list helpers: moving a rule a step. */
import type { V2IngestRule } from "@maple/domain/http/v2"
import { Number as Num, Array as Arr, Option } from "effect"

/** Every rule id in the new order, with one rule moved one step; `[]` when it cannot move. */
export const moved = (rules: ReadonlyArray<V2IngestRule>, id: string, step: -1 | 1) => {
	const found = Arr.findFirstIndex(rules, (rule) => rule.id === id)
	if (Option.isNone(found)) return []
	const index = found.value
	const target = Num.sum(index, step)
	if (target < 0 || target >= rules.length) return []
	return Arr.flatMap(rules, (rule, position) => {
		const next = position === index ? rules[target] : position === target ? rules[index] : rule
		return next === undefined ? [] : [next.id]
	})
}
