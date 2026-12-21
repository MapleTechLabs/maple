import { Array as Arr } from "effect"
import { describe, expect, it } from "vitest"
import { decisionBlocker } from "./probe-decision"

const proposal = {
	service: "checkout",
	environment: "test",
	target: "charge",
	parameter: "provider",
	span_name: "charge",
	root_operation: "POST /checkout",
	trace_id: "a".repeat(32),
	reference_trace_id: "b".repeat(32),
	comparison: { kind: "latency", threshold_ms: 50 },
	question: "Is one provider slower?",
	if_supported: "Inspect provider latency.",
	if_refuted: "Review connection pooling.",
} as const
const affected = {
	trace_id: proposal.trace_id,
	operation: proposal.root_operation,
	parent: "",
	status: "Unset",
	duration_ms: 100,
}
const reference = { ...affected, trace_id: proposal.reference_trace_id, duration_ms: 20 }
const child = { ...affected, operation: proposal.span_name, parent: "root", duration_ms: 50 }
const healthy = { ...child, trace_id: reference.trace_id, duration_ms: 10 }
const pair = [affected, child, reference, healthy]
describe("evidence for a probe proposal", () => {
	it("requires an actionable difference and unambiguous traces", () => {
		expect(decisionBlocker(proposal, pair)).toBeUndefined()
		expect(decisionBlocker({ ...proposal, if_refuted: " INSPECT provider latency! " }, pair)).toContain(
			"different next actions",
		)
		expect(decisionBlocker({ ...proposal, reference_trace_id: affected.trace_id }, pair)).toContain(
			"different reference",
		)
		expect(decisionBlocker(proposal, [...pair, child])).toContain("unambiguous")
		expect(decisionBlocker({ ...proposal, root_operation: "GET /other" }, pair)).toContain("unambiguous")
		expect(decisionBlocker(proposal, [affected, child, reference])).toContain("reference")
	})
	it("requires the operation to account for at least half the request slowdown", () => {
		expect(
			decisionBlocker(proposal, [affected, { ...child, duration_ms: 49 }, reference, healthy]),
		).toContain("half")
		expect(
			decisionBlocker(proposal, [{ ...affected, status: "Error" }, child, reference, healthy]),
		).toContain("without errors")
		expect(
			decisionBlocker(proposal, [affected, child, { ...reference, duration_ms: 50 }, healthy]),
		).toContain("threshold")
	})
	it("rejects every five-row subset of ambiguous traces with the same reason", () => {
		const ambiguous = [...pair, child, healthy]
		for (const omitted of ambiguous.keys()) {
			const rows = Arr.filter(ambiguous, (_, index) => index !== omitted)
			expect(decisionBlocker(proposal, rows)).toBe(
				"Each cited trace must have one unambiguous root and one matching target span.",
			)
		}
	})
	it("a single capture still requires a failed request and a failing operation", () => {
		const { comparison, reference_trace_id, ...single } = proposal
		const failed = { ...affected, status: "Error" }
		expect(decisionBlocker(single, [failed, child])).toContain("recorded an error")
		expect(decisionBlocker(single, [failed, { ...child, status: "Error" }])).toBeUndefined()
		expect(decisionBlocker(single, [failed, child, child])).toContain("unambiguous")
		expect(decisionBlocker({ ...single, comparison }, pair)).toContain("different reference")
		expect(decisionBlocker({ ...single, reference_trace_id }, pair)).toBe(
			"Specify the comparison for the reference trace.",
		)
		expect(
			decisionBlocker({ ...single, reference_trace_id }, [failed, { ...child, status: "Error" }]),
		).toContain("Specify")
	})
})
