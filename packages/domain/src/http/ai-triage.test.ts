import { describe, expect, it } from "vitest"
import { Schema } from "effect"
import { AiTriageSubmission, normalizeTriageSubmission } from "./ai-triage"

const decode = Schema.decodeUnknownSync(AiTriageSubmission)

describe("normalizeTriageSubmission", () => {
	it("keeps a complete submission intact and reports nothing filled", () => {
		const { report, filled } = normalizeTriageSubmission(
			decode({
				headline: "Hyperdrive stalls the pool's first dial",
				summary: "Every 5xx in the window is a connection timeout.",
				suspectedCause: "The Hyperdrive config stalls on dial, so the pool never hands out a client.",
				severityAssessment: "high",
				affectedScope: "maple-api, all DB-backed routes",
				evidence: [
					{
						traceIds: ["t1"],
						logPatterns: ["CONNECT_TIMEOUT"],
						relatedServices: ["maple-api"],
						note: "n",
					},
				],
				suggestedActions: ["Recreate the Hyperdrive config"],
				confidence: "high",
				ruledOut: ["Deploy: service.version unchanged across the window"],
			}),
		)
		expect(filled).toEqual([])
		expect(report.confidence).toBe("high")
		expect(report.severityAssessment).toBe("high")
		expect(report.evidence[0]?.logPatterns).toEqual(["CONNECT_TIMEOUT"])
	})
})

it("drops a blank trace id from the evidence", () => {
	const { report } = normalizeTriageSubmission(
		decode({ summary: "s", evidence: [{ traceIds: ["", " a1b2", " "], note: "n" }] }),
	)
	expect(report.evidence[0]?.traceIds).toEqual(["a1b2"])
})

/** The shapes prod models sent where a list belongs; each one used to end the turn. */
describe("AiTriageSubmission list leniency", () => {
	it("reads a bare string in evidence as one entry's note", () => {
		expect
			.soft(decode({ evidence: "p99 tripled at 14:02" }).evidence)
			.toEqual([{ note: "p99 tripled at 14:02" }])

		// still rejects a value that is no list shape at all
		expect(() => decode({ suggestedActions: 42 })).toThrow()
	})

	describe("suspectCommit", () => {
		const suspect = (suspectCommit: unknown) =>
			normalizeTriageSubmission(decode({ summary: "s", suspectCommit })).report.suspectCommit

		it("takes a bare short sha, and a GitHub URL as the repo", () => {
			expect(suspect("8f21c4a")).toEqual({ sha: "8f21c4a" })
			expect(suspect({ sha: "8f21c4a", repo: "https://github.com/acme/checkout.git" })).toEqual({
				sha: "8f21c4a",
				repo: "acme/checkout",
			})
		})
	})
})
