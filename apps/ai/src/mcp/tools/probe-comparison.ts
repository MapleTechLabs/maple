import { probeOutcome, type ProbeComparison, type ProbePair } from "@maple/domain/http/probes"

type Capture = ProbePair["reference"] & {
	readonly argument_group: string
	readonly operation: string
}

// ClickHouse checks root uniqueness before selecting two rows. Recheck the
// outcome split here and keep both the operation and value ranks out of chat.
export function compareCaptures(
	comparison: ProbeComparison,
	captures: ReadonlyArray<Capture>,
): ProbePair | undefined {
	const [a, b] = captures
	if (
		!a ||
		!b ||
		!a.operation ||
		a.operation !== b.operation ||
		a.trace_id === b.trace_id ||
		!a.argument_group ||
		!b.argument_group ||
		!a.root_span_id ||
		!b.root_span_id
	)
		return
	const [reference, affected] = probeOutcome(comparison, a) === "reference" ? [a, b] : [b, a]
	if (
		probeOutcome(comparison, reference) !== "reference" ||
		probeOutcome(comparison, affected) !== "affected"
	)
		return
	return {
		reference: sample(reference),
		affected: sample(affected),
		argument_equal: reference.argument_group === affected.argument_group,
	}
}

function sample({ trace_id, span_id, root_span_id, root_status, root_duration_ms }: Capture) {
	return { trace_id, span_id, root_span_id, root_status, root_duration_ms }
}
