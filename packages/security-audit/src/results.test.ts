import { Array as Arr, Effect, Exit, String as Str } from "effect"
import { describe, expect, it } from "vitest"
import { confirmedRecord, needsValidationRecord } from "./__fixtures__/records"
import {
	type Candidate,
	candidateErrors,
	candidateRecord,
	CandidateVerdict,
	decodeAgentJson,
	HunterResult,
} from "./results"
import { findingsErrors } from "./validators"

const hunterJson = JSON.stringify({
	units: [
		{
			coverage_id: "u1",
			disposition: "covered",
			reviewed_paths: ["src/a.ts"],
			checks: [
				{
					agent_id: "hunter-1",
					reviewed_paths: ["src/a.ts"],
					invariant: "org scope",
					method: "source",
					result: "scoped",
					artifact: null,
				},
			],
			candidate_fingerprints: [],
			unresolved: [],
		},
	],
	candidates: [],
	hardening: [],
	uncovered: [],
})

it("decodeAgentJson", async () => {
	{
		// decodes exactly one JSON object
		const result = await Effect.runPromise(decodeAgentJson("hunter", HunterResult, hunterJson))
		expect(result.units[0]?.disposition).toBe("covered")
	}
	{
		// accepts the object inside a lone json fence
		const result = await Effect.runPromise(
			decodeAgentJson("hunter", HunterResult, `\`\`\`json\n${hunterJson}\n\`\`\``),
		)
		expect(result.units).toHaveLength(1)
	}
	{
		// reads the one object inside prose: the agent did the work, only its framing is off
		const result = await Effect.runPromise(
			decodeAgentJson("hunter", HunterResult, `Here is my result:\n${hunterJson}\nDone.`),
		)
		expect(result.units).toHaveLength(1)
	}
	{
		// mends slips with one reading: a raw newline, a stray backslash, a trailing comma
		const slips = `{"units":[{"coverage_id":"u1","disposition":"covered","reviewed_paths":["src/a.ts"],
			"checks":[{"agent_id":"hunter-1","reviewed_paths":["src/a.ts"],"invariant":"matches \\d+, ]","method":"source","result":"line one
line two"}],}],}`
		const result = await Effect.runPromise(decodeAgentJson("hunter", HunterResult, slips))
		expect(result.units[0]?.checks[0]).toMatchObject({
			invariant: "matches \\d+, ]",
			result: "line one\nline two",
			artifact: null,
		})
		// An optional key the agent left out reads as empty, as the skill asks.
		expect(result).toMatchObject({ candidates: [], hardening: [], uncovered: [] })
	}
	{
		// answers without an object, or cut off inside one, stay a failure
		const cut = Str.slice(0, 200)(hunterJson)
		const exits = await Promise.all(
			Arr.map(["All good.", cut], (text) =>
				Effect.runPromiseExit(decodeAgentJson("hunter", HunterResult, text)),
			),
		)
		expect(Arr.every(exits, Exit.isFailure)).toBe(true)
	}
	{
		// discards a result that breaks its contract
		const exit = await Effect.runPromiseExit(decodeAgentJson("hunter", HunterResult, '{"units": "none"}'))
		expect(Exit.isFailure(exit)).toBe(true)
	}
	{
		// requires a verifier's record to match the branch its decision names
		const mismatched = JSON.stringify({ decision: "rejected", record: confirmedRecord })
		const exit = await Effect.runPromiseExit(decodeAgentJson("verifier", CandidateVerdict, mismatched))
		expect(Exit.isFailure(exit)).toBe(true)
	}
})

describe("candidateErrors", () => {
	const { verdict: _verdict, ...fields } =
		confirmedRecord.verdict === "confirmed" ? confirmedRecord : (undefined as never)
	const candidate: Candidate = { proposed_verdict: "confirmed", ...fields }

	it("passes a candidate that is a well-formed confirmed record", () => {
		expect.soft(candidateErrors(candidate)).toEqual([])

		// reports a candidate whose fingerprint breaks the skill's pattern
		expect.soft(candidateErrors({ ...candidate, fingerprint: "has spaces" }).length).toBeGreaterThan(0)
	})
})

describe("candidateRecord", () => {
	const { verdict: _verdict, ...fields } = needsValidationRecord
	const estimated_severity = {
		likelihood: { score: "medium", reason: "any member reaches the route" },
		impact: { score: "high", reason: "cross-tenant key roll" },
		overall_severity: "high",
	} as const
	const lead: Candidate = { proposed_verdict: "needs_validation", ...fields, estimated_severity }

	it("leaves a lead's estimate out of the record the upstream validator checks", () => {
		expect(candidateRecord(lead)).toEqual(needsValidationRecord)
		expect(candidateErrors(lead)).toEqual([])
		// The upstream schema refuses fields it does not define, so the estimate must never reach it.
		const polluted = { ...needsValidationRecord, estimated_severity }
		expect(findingsErrors([polluted]).length).toBeGreaterThan(0)
	})
})
