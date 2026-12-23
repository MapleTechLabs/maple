import { Effect, Exit, Array as Arr, String as Str } from "effect"
import { describe, expect, it } from "vitest"
import { confirmedRecord, needsValidationRecord, plannedUnit } from "./__fixtures__/records"
import { coverageId, safeCoverageId, validateFindings, validateLedger } from "./validators"

it("coverageId", () => {
	// percent-encodes each canonical reference and joins them with ::
	expect
		.soft(
			coverageId({
				surface: "a/b.ts#GET /x",
				boundary: "auth",
				subsystem: "api",
				attack_class: "ATTACK-CLASSES.md#Injection",
			}),
		)
		.toBe("a%2Fb.ts%23GET%20%2Fx::auth::api::ATTACK-CLASSES.md%23Injection")

	// appends the lifecycle when the unit has one
	const id = coverageId({
		surface: "s",
		boundary: "b",
		subsystem: "x",
		attack_class: "c",
		lifecycle: "on delete",
	})
	expect.soft(Str.endsWith("::on%20delete")(id)).toBe(true)
})

describe("safeCoverageId", () => {
	it("answers undefined for a reference the skill's rules refuse, where the upstream helper throws", () => {
		const refs = { surface: " src/a.ts", boundary: "b", subsystem: "s", attack_class: "c" }
		expect([safeCoverageId(refs), safeCoverageId({ ...refs, surface: "src/a.ts" })]).toEqual([
			undefined,
			"src%2Fa.ts::b::s::c",
		])
	})
})

it("validateLedger", async () => {
	{
		// accepts a planned unit with empty evidence
		const ledger = await Effect.runPromise(validateLedger([plannedUnit]))
		expect(ledger[0]?.status).toBe("planned")
	}
	{
		// rejects a covered unit with no owner or checks, per the skill's state table
		const exit = await Effect.runPromiseExit(validateLedger([{ ...plannedUnit, status: "covered" }]))
		expect(Exit.isFailure(exit)).toBe(true)
	}
	{
		// rejects a unit whose coverage_id does not derive from its canonical references
		const exit = await Effect.runPromiseExit(validateLedger([{ ...plannedUnit, coverage_id: "made-up" }]))
		expect(Exit.isFailure(exit)).toBe(true)
	}
})

it("validateLedger, local checks without an output directory", async () => {
	const agent = "hunter-w1-1"
	const check = (artifact: string) => ({
		agent_id: agent,
		reviewed_paths: ["src/a.ts"],
		invariant: "holds",
		method: "local",
		result: "ran",
		artifact,
	})
	const covered = (index: number, artifact: string) => {
		const canonical_refs = { ...plannedUnit.canonical_refs, surface: `surface-${1000 + index}` }
		return {
			...plannedUnit,
			coverage_id: coverageId(canonical_refs),
			canonical_refs,
			surface: canonical_refs.surface,
			status: "covered",
			agent_id: agent,
			reviewed_paths: ["src/a.ts"],
			local_checks: [check(artifact)],
		}
	}
	const owned = (index: number) => `agents/${agent}/artifacts/${index}.txt`
	const failed = async (ledger: unknown) =>
		Exit.isFailure(await Effect.runPromiseExit(validateLedger(ledger)))
	expect(await failed([covered(0, owned(0))])).toBe(false)
	// Another agent's artifact is still refused.
	expect(await failed([covered(0, "agents/hunter-w1-2/artifacts/0.txt")])).toBe(true)
	// More local checks than the validator lists errors for: still valid, and a late break still shows.
	const many = Arr.makeBy(250, (index) => covered(index, owned(index)))
	expect(await failed(many)).toBe(false)
	expect(await failed([...many, covered(250, "agents/hunter-w1-2/artifacts/250.txt")])).toBe(true)
	expect(await failed([...many, covered(249, owned(249))])).toBe(true)
})

it("validateFindings", async () => {
	{
		// accepts confirmed and needs_validation records sorted by fingerprint
		const findings = await Effect.runPromise(
			validateFindings([{ ...needsValidationRecord, fingerprint: "keys/other" }, confirmedRecord]),
		)
		expect(Arr.map(findings, (f) => f.verdict)).toEqual(["needs_validation", "confirmed"])
	}
	{
		// rejects findings out of fingerprint order
		const exit = await Effect.runPromiseExit(
			validateFindings([confirmedRecord, { ...needsValidationRecord, fingerprint: "keys/other" }]),
		)
		expect(Exit.isFailure(exit)).toBe(true)
	}
	{
		// rejects severity on a needs_validation record
		const exit = await Effect.runPromiseExit(
			validateFindings([
				{
					...needsValidationRecord,
					severity: confirmedRecord.verdict === "confirmed" ? confirmedRecord.severity : null,
				},
			]),
		)
		expect(Exit.isFailure(exit)).toBe(true)
	}
	{
		// rejects a multi-step trace that does not begin at an entrypoint
		const [first, second] = confirmedRecord.trace
		const exit = await Effect.runPromiseExit(
			validateFindings([{ ...confirmedRecord, trace: [{ ...first, kind: "propagation" }, second] }]),
		)
		expect(Exit.isFailure(exit)).toBe(true)
	}
})
