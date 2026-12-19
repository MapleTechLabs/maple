import { Array as Arr, Option } from "effect"
import { probeOutcome, type ProbeComparison, type ProbePair } from "@maple/domain/http/probes"

interface Capture {
	readonly trace_id: string
	readonly span_id: string
	readonly argument_group: string
}

interface Root {
	readonly trace_id: string
	readonly root_span_id: string
	readonly operation: string
	readonly root_status: string
	readonly root_duration_ms: number
}

// A partial root set cannot establish uniqueness. Apply the operation constraint
// only after checking all in-scope roots, including those with a different name.
export function matchingCaptures<A extends { readonly trace_id: string }>(
	captures: ReadonlyArray<A>,
	roots: ReadonlyArray<Root>,
	operation: string,
) {
	if (roots.length > 100) return []
	return Arr.filter(captures, (capture) => {
		const matches = Arr.filter(roots, (root) => root.trace_id === capture.trace_id)
		return matches.length === 1 && matches[0]?.operation === operation
	})
}

// Choose by outcome alone. Looking for a particular argument, or even preferring
// pairs where it differs, would bias the observation we are trying to make.
export function compareCaptures(
	comparison: ProbeComparison,
	captures: ReadonlyArray<Capture>,
	roots: ReadonlyArray<Root>,
): ProbePair | undefined {
	if (roots.length > 100) return undefined
	const samples = Arr.flatMap(captures, (capture) => {
		const matches = Arr.filter(roots, (root) => root.trace_id === capture.trace_id)
		const root = matches[0]
		if (!root || matches.length !== 1 || !root.operation || !capture.argument_group) return []
		const outcome = probeOutcome(comparison, root)
		if (!outcome) return []
		return [
			{
				affected: outcome === "affected",
				operation: root.operation,
				group: capture.argument_group,
				sample: {
					trace_id: capture.trace_id,
					span_id: capture.span_id,
					root_span_id: root.root_span_id,
					root_status: root.root_status,
					root_duration_ms: root.root_duration_ms,
				},
			},
		]
	})
	for (const reference of samples) {
		if (reference.affected) continue
		const affected = Arr.findFirst(
			samples,
			(entry) =>
				entry.affected &&
				entry.operation === reference.operation &&
				entry.sample.trace_id !== reference.sample.trace_id,
		)
		if (Option.isSome(affected))
			return {
				reference: reference.sample,
				affected: affected.value.sample,
				argument_equal: reference.group === affected.value.group,
			}
	}
	return undefined
}
