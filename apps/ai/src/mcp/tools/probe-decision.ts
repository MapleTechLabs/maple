import { Array as Arr, Number as Num, String as Str } from "effect"
import type { InvestigationProbe } from "@maple/domain/http/probes"

interface Observation {
	readonly trace_id: string
	readonly operation: string
	readonly parent: string
	readonly status: string
	readonly duration_ms: number
}

const normalize = (text: string) => Str.replace(/[^\p{L}\p{N}]+/gu, "")(Str.toLowerCase(text))
const normal = (span: Observation) => span.status === "Unset" || span.status === "Ok"

// A pilot is deliberately conservative. A target on a successful sibling is
// insufficient even if its name sounds related to the reported failure.
export function decisionBlocker(
	probe: InvestigationProbe,
	rows: ReadonlyArray<Observation>,
): string | undefined {
	const { comparison, reference_trace_id } = probe
	if (
		!normalize(probe.question) ||
		!normalize(probe.if_supported) ||
		!normalize(probe.if_refuted) ||
		normalize(probe.if_supported) === normalize(probe.if_refuted)
	)
		return "State the missing fact and two different next actions."
	if (!comparison && reference_trace_id) return "Specify the comparison for the reference trace."
	// probeBasisQuery returns only roots and matching targets. Reject overflow
	// before inspecting individual traces, regardless of which rows arrived first.
	if (rows.length > (comparison ? 4 : 2))
		return "Each cited trace must have one unambiguous root and one matching target span."
	const sample = (id: string) => {
		const spans = Arr.filter(rows, (row) => row.trace_id === id)
		const roots = Arr.filter(spans, (row) => row.parent === "")
		const targets = Arr.filter(spans, (row) => row.operation === probe.span_name)
		const root = roots[0]
		const target = targets[0]
		if (
			roots.length !== 1 ||
			targets.length !== 1 ||
			!root ||
			!target ||
			root.operation !== probe.root_operation
		)
			return
		return { root, target }
	}
	const affected = sample(probe.trace_id)
	if (!affected)
		return "The affected trace needs an unambiguous root and target span in this service and environment."
	if (
		(!comparison || comparison.kind === "error") &&
		(affected.root.status !== "Error" || affected.target.status !== "Error")
	)
		return "Both the request and the selected operation must have recorded an error."
	if (!comparison) return
	if (!reference_trace_id || reference_trace_id === probe.trace_id)
		return "Cite a different reference trace for this comparison."
	const reference = sample(reference_trace_id)
	if (!reference || !normal(reference.root) || !normal(reference.target))
		return "The reference needs the same root and target operation without recorded errors."
	if (comparison.kind === "error") return
	if (
		!normal(affected.root) ||
		!normal(affected.target) ||
		reference.root.duration_ms >= comparison.threshold_ms ||
		affected.root.duration_ms < comparison.threshold_ms
	)
		return "The cited requests must straddle the latency threshold without errors."
	const delay = Num.subtract(affected.root.duration_ms, reference.root.duration_ms)
	const contribution = Num.subtract(affected.target.duration_ms, reference.target.duration_ms)
	if (!(contribution >= Num.divideUnsafe(delay, 2)))
		return "The selected operation does not account for at least half the extra request time."
	return undefined
}
