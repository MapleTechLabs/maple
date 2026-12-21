import { MAPLE_NATIVE_SESSION_ID_ATTR } from "@maple/domain/gen-ai"
import { Effect, String as Str } from "effect"
import { assert, describe, it } from "vitest"
import { type CompletionRun, SUBMIT_DIAGNOSIS } from "./completion"
import { diagnosisCompletion, type SubmitDiagnosis } from "./investigation"
import { makeRunUsage } from "./usage"

const SESSION_ATTRIBUTES = { [MAPLE_NATIVE_SESSION_ID_ATTR]: "session-1" }

const runFor = (partial = false): CompletionRun => ({
	turnId: "msg-1",
	usage: makeRunUsage(),
	modelName: "@cf/test/model",
	partial,
	sessionAttributes: SESSION_ATTRIBUTES,
	content: "record",
})

const submitDiagnosis: SubmitDiagnosis = () => Effect.undefined

const sampleSubmission = () => ({
	summary: "Checkout latency doubled after the 14:00 deploy.",
	suspectedCause: "Regression in the payments client connection pool",
	severityAssessment: "high",
	affectedScope: "checkout-api, p95 across all regions",
	evidence: [{ traceIds: ["abc123def456"], note: "Pool saturation in the failing traces" }],
	suggestedActions: ["Roll back the 14:00 deploy"],
	confidence: "high",
})

describe("diagnosisCompletion", () => {
	it("retains a diagnosis on malformed suggestions and emits at most one valid proposal", async () => {
		const proposed: unknown[] = []
		const probe = {
			service: "api",
			environment: "prod",
			target: "charge",
			parameter: "provider",
			span_name: "payments.charge",
			root_operation: "POST /checkout",
			trace_id: "0123456789abcdef0123456789abcdef",
			if_supported: "Investigate provider latency.",
			if_refuted: "Review the retry policy.",
			question: "Which path is slow?",
			comparison: { kind: "latency", threshold_ms: 40 },
		}
		const completion = diagnosisCompletion({ kind: "autonomous" }, submitDiagnosis, (input) =>
			Effect.sync(() => {
				proposed.push(input)
			}),
		)?.(runFor())
		assert.isDefined(completion)
		const submit = (value: unknown) =>
			Effect.runPromise(completion.handlers[SUBMIT_DIAGNOSIS]({ ...sampleSubmission(), probe: value }))
		await submit({ bad: true })
		await submit({ ...probe, comparison: { kind: "latency" } })
		await submit({ ...probe, question: Str.repeat(321)("x") })
		assert.isTrue(completion.submitted())
		assert.lengthOf(proposed, 0)
		await submit(probe)
		await submit(probe)
		assert.deepEqual(proposed, [probe])
	})
})
