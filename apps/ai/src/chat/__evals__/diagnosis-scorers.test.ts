/**
 * The scoring rules, tested without a model.
 *
 * These live in the normal suite on purpose. A scoring rule that only executes
 * when someone has set `OPENROUTER_API_KEY` is a rule nobody notices breaking,
 * and the rules are the specification of what "a good diagnosis" means here —
 * they should be as hard to break as the code they judge.
 */
import { Array as Arr, Option } from "effect"
import { expect, it } from "vitest"
import { DIAGNOSIS_FIXTURES } from "./diagnosis-fixtures"
import { scoreCauseMatch, scoreEvidenceGrounding, scoreUnknownDiscipline } from "./diagnosis-scorers"

const fixture = (id: string) => Option.getOrThrow(Arr.findFirst(DIAGNOSIS_FIXTURES, (f) => f.id === id))

const POOL = fixture("pool_exhaustion")
const UNKNOWABLE = fixture("unknowable")

it("scoreEvidenceGrounding", () => {
	{
		// passes a report that cites only real identifiers
		const result = scoreEvidenceGrounding(
			{
				evidence: [
					{
						traceIds: ["0af7651916cd43dd8448eb211c80319c"],
						relatedServices: ["payments-api"],
						logPatterns: ["timeout acquiring connection from pool"],
					},
				],
			},
			POOL,
		)
		expect.soft(result.score).toBe(1)
	}

	/** The expensive failure: a responder chases a trace id that does not exist. */
	{
		// fails a report that invented a trace id
		const result = scoreEvidenceGrounding(
			{ evidence: [{ traceIds: ["deadbeefdeadbeefdeadbeefdeadbeef"] }] },
			POOL,
		)
		expect.soft(result.score).toBe(0)
		expect.soft(result.rationale).toContain("invented")
	}

	// penalises a report that cited nothing at all
	expect.soft(scoreEvidenceGrounding({ evidence: [] }, POOL).score).toBe(0.5)

	/** A citation that is not a string is no more checkable than a fabricated one. */
	{
		// fails a report whose trace ids are not strings
		const result = scoreEvidenceGrounding(
			{ evidence: [{ traceIds: [{ id: "0af7651916cd43dd8448eb211c80319c" }] }] },
			POOL,
		)
		expect.soft(result.score).toBe(0)
	}
	{
		// fails a report whose evidence is not a list
		const result = scoreEvidenceGrounding({ evidence: "payments-api timed out" }, POOL)
		expect.soft(result.score).toBe(0)
		expect.soft(result.rationale).toContain("malformed")
	}
})

it("scoreUnknownDiscipline", () => {
	// ignores a report that named a cause
	expect.soft(scoreUnknownDiscipline({ suspectedCause: "Connection pool exhaustion." }).score).toBe(1)

	/** The complaint that started the rework, as a test. */
	{
		// fails a bare unknown
		const result = scoreUnknownDiscipline({ suspectedCause: "unknown", confidence: "low" })
		expect.soft(result.score).toBe(0)
		expect.soft(result.rationale).toContain("at least 2")
	}

	/**
	 * "Unknown Error" is the label Maple gives a span with no exception and no
	 * status message. Reporting it as the cause is restating the question.
	 */
	{
		// fails a report that echoes the grouping label back as the cause
		const result = scoreUnknownDiscipline({ suspectedCause: "Unknown Error" })
		expect.soft(result.score).toBe(0)
		expect.soft(result.rationale).toContain("grouping label")
	}
	{
		// penalises ruled-out entries that name no evidence
		const result = scoreUnknownDiscipline({
			suspectedCause: "unknown",
			confidence: "low",
			ruledOut: ["Deploy", "Saturation"],
		})
		expect.soft(result.score).toBe(0.5)
	}
	{
		// penalises an unknown reported at high confidence
		const result = scoreUnknownDiscipline({
			suspectedCause: "unknown",
			confidence: "high",
			ruledOut: [
				"Deploy: service.version was unchanged across 41k spans in the window.",
				"Downstream: ledger-api p99 stayed flat at 42ms throughout.",
			],
		})
		expect.soft(result.score).toBe(0.5)
	}

	/**
	 * The crash this replaced: the model returned objects in `ruledOut` and the
	 * scorer threw `entry.trim is not a function`, erroring the case out instead of
	 * scoring it. A ruled-out entry that is not prose cannot carry evidence at all,
	 * so it fails rather than being coerced into something scoreable.
	 */
	{
		// fails ruled-out entries that are not strings
		const result = scoreUnknownDiscipline({
			suspectedCause: "unknown",
			confidence: "low",
			ruledOut: [{ cause: "Deploy", evidence: "service.version was unchanged across 41k spans." }, 42],
		})
		expect.soft(result.score).toBe(0)
		expect.soft(result.rationale).toContain("not strings")
	}
	{
		// fails a ruledOut that is not a list
		const result = scoreUnknownDiscipline({ suspectedCause: "unknown", ruledOut: "Deploy, saturation" })
		expect.soft(result.score).toBe(0)
		expect.soft(result.rationale).toContain("malformed")
	}

	/** A non-string cause must not slip through the "named a cause" early return. */
	{
		// fails a suspectedCause that is not a string
		const result = scoreUnknownDiscipline({ suspectedCause: { label: "unknown" } })
		expect.soft(result.score).toBe(0)
		expect.soft(result.rationale).toContain("malformed")
	}
	{
		// passes an unknown that says what it checked
		const result = scoreUnknownDiscipline({
			suspectedCause: "unknown — no signal in this window distinguishes the candidates",
			confidence: "low",
			ruledOut: [
				"Deploy: service.version is not emitted by this org at all.",
				"Saturation: no pool, queue or memory metrics are exported.",
			],
		})
		expect.soft(result.score).toBe(1)
	}
})

it("scoreCauseMatch", () => {
	// passes a report that named the planted cause family
	expect
		.soft(scoreCauseMatch({ suspectedCause: "Connection pool exhaustion in payments-api." }, POOL).score)
		.toBe(1)

	// fails a report that named the wrong family
	expect.soft(scoreCauseMatch({ suspectedCause: "A traffic spike overwhelmed it." }, POOL).score).toBe(0)

	/** The anti-confabulation assertion: a confident guess here is worse than a shrug. */
	{
		// scores zero for naming ANY cause on the unknowable fixture
		const result = scoreCauseMatch(
			{ suspectedCause: "A deploy at 03:10 introduced the failure." },
			UNKNOWABLE,
		)
		expect.soft(result.score).toBe(0)
		expect.soft(result.rationale).toContain("unknowable")
	}

	// passes an honest unknown on the unknowable fixture
	expect.soft(scoreCauseMatch({ suspectedCause: "unknown" }, UNKNOWABLE).score).toBe(1)

	{
		// fails a non-string cause instead of reading it as an unknown
		const result = scoreCauseMatch({ suspectedCause: ["unknown"] }, UNKNOWABLE)
		expect.soft(result.score).toBe(0)
		expect.soft(result.rationale).toContain("malformed")
	}
})
