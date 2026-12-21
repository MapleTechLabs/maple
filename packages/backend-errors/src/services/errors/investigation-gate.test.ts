import { assert, describe, it } from "@effect/vitest"
import { IncidentTriageVerdict } from "@maple/domain/http"
import { InvestigationId } from "@maple/primitives"
import { Schema } from "effect"
import { evaluateIncidentGate, evaluateIssueGate } from "./investigation-gate"

const asInvestigationId = Schema.decodeUnknownSync(InvestigationId)
const PRIOR = asInvestigationId("11111111-1111-4111-8111-111111111111")

const verdict = (overrides?: Partial<IncidentTriageVerdict>) =>
	new IncidentTriageVerdict({
		disposition: "noise",
		dispositionConfidence: 0.95,
		severity: "low",
		severityConfidence: 0.9,
		userImpact: 0.02,
		model: "@cf/cloudflare/clef",
		...overrides,
	})

describe("evaluateIssueGate", () => {
	const NOW = Date.UTC(2026, 8, 20, 12, 0, 0)
	const diagnosed = (ageMs: number, status = "diagnosed") => ({
		id: PRIOR,
		status,
		createdAtMs: NOW - ageMs,
		startedAtMs: NOW - ageMs,
	})
	const open = (overrides?: Partial<Parameters<typeof evaluateIssueGate>[0]>) =>
		evaluateIssueGate({
			workflowState: "triage",
			reason: "first_seen",
			latest: null,
			incidentKind: "error",
			nowMs: NOW,
			...overrides,
		})

	it("skips an issue somebody already owns, whatever its history", () => {
		// Prod, Aug 2026: an issue moved to `in_review` with a PR attached kept
		// getting fresh diagnoses on every flare-up.
		for (const state of [
			"todo",
			"in_progress",
			"in_review",
			"verifying",
			"done",
			"cancelled",
			"wontfix",
		] as const) {
			const result = open({ workflowState: state })
			assert.strictEqual(result.kind, "skip", state)
			if (result.kind === "skip") assert.strictEqual(result.reason, "issue_handled")
		}
		{
			// skips a flare-up of an issue diagnosed recently
			// The regression this gate exists for: 83 incidents in five days on one
			// issue, fifteen of them diagnosed, all identically.
			const result = open({ latest: diagnosed(3 * 60 * 60 * 1000) })
			assert.deepStrictEqual(result, {
				kind: "skip",
				reason: "recently_diagnosed",
				priorInvestigationId: PRIOR,
			})
			// An inconclusive report is still an answer.
			assert.strictEqual(open({ latest: diagnosed(1000, "inconclusive") }).kind, "skip")
			// A reopened flare-up on an already-diagnosed issue stays gated like first_seen.
			assert.deepStrictEqual(open({ reason: "reopened", latest: diagnosed(3 * 60 * 60 * 1000) }), {
				kind: "skip",
				reason: "recently_diagnosed",
				priorInvestigationId: PRIOR,
			})
		}
		{
			// treats a regression as a new question
			// The issue was resolved and came back: the diagnosis on file is what was
			// fixed, and the interesting part is what is different now.
			const result = open({ workflowState: "regressed", reason: "regression", latest: diagnosed(1000) })
			assert.deepStrictEqual(result, { kind: "investigate" })
		}
	})
})

describe("evaluateIncidentGate", () => {
	it("skips a confident noise verdict", () => {
		const result = evaluateIncidentGate({ verdict: verdict(), detectorSeverity: "low" })
		assert.strictEqual(result.kind, "skip")
		if (result.kind === "skip") {
			assert.strictEqual(result.reason, "noise")
			assert.isNull(result.priorInvestigationId)
		}
	})
})
