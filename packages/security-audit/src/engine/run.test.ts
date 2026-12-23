import { describe, expect, it } from "vitest"
import { Option, Schema, Array as Arr, Record as Rec, String as Str } from "effect"
import { Findings, Ledger } from "../schema"
import { findingsErrors, ledgerErrors } from "../validators"
import {
	agentFailure,
	baseInput,
	confirmed,
	emptyCritic,
	estimate,
	EXPORT,
	FINGERPRINT,
	hunterAnswer,
	idOf,
	json,
	KEYS,
	keysCandidate,
	keysLead,
	leadRecord,
	lowered,
	rejectedRecord,
	runScripted,
	SEARCH,
	seed,
} from "./__fixtures__/harness"
import { SKILL_BLOCK_REFS } from "../skill"
import type { AgentInvocation, AuditEvent } from "./ports"
import { NO_UNITS_COVERED } from "./run"
import { isMaterial } from "./validate"

const ALL = Arr.map([KEYS, SEARCH, EXPORT], idOf)

const firstOf = <A>(items: ReadonlyArray<A>, predicate: (item: A) => boolean): A | undefined =>
	Option.getOrUndefined(Arr.findFirst(items, predicate))

/** A deep run where the first post-wave critic finds one missing unit and later critics find none. */
const happy =
	(overrides: { readonly record?: (i: AgentInvocation) => string } = {}) =>
	(i: AgentInvocation) => {
		switch (i.role) {
			case "recon":
				return `facts from ${i.agentId}`
			case "synthesis":
				return json({ architecture_md: "An API with org-scoped keys.", units: [KEYS, SEARCH] })
			case "hunter":
				return json(hunterAnswer(i, ALL))
			case "critic":
				return json(
					i.agentId === "critic-w1-post"
						? {
								...emptyCritic,
								missing_units: [{ ...EXPORT, reason: "export route unmapped" }],
								stop: false,
							}
						: emptyCritic,
				)
			case "candidate-verifier":
				return json({ decision: "confirmed", record: confirmed() })
			case "record-verifier":
				return overrides.record?.(i) ?? json({ decision: "verified", fingerprint: FINGERPRINT })
			case "formatter":
				return ""
		}
	}

const roles = (invocations: ReadonlyArray<AgentInvocation>) => Arr.map(invocations, (i) => i.agentId)

it("runAudit, deep profile", async () => {
	{
		// runs every phase in order and completes with a validated ledger and findings
		const { result, recorded } = await runScripted(baseInput(), happy())
		expect(roles(recorded.invocations)).toEqual([
			"recon-1a",
			"recon-1b",
			"recon-1c",
			"recon-1d",
			"synthesis-1",
			"hunter-w1-1",
			"hunter-w1-2",
			"critic-w1-post",
			// The claim is checked before the next wave spends on anything else.
			"verify-w1-1",
			"hunter-w2-1",
			"critic-w2-post",
			"critic-w2-final",
			"record-1-0",
		])
		expect(result.status).toBe("complete")
		expect(Arr.map(result.findings, (f) => [f.fingerprint, f.verdict])).toEqual([
			[FINGERPRINT, "confirmed"],
		])
		expect(Rec.fromEntries(Arr.map(result.ledger, (u) => [u.surface, u.status]))).toEqual({
			"POST /keys": "candidate",
			"POST /search": "covered",
			"POST /export": "covered",
		})
		expect(ledgerErrors(recorded.ledger)).toEqual([])
		expect(recorded.reports?.report).toContain("| high | Any org member can roll another org's API key |")
	}
	{
		// produces a ledger and findings that encode through the stored schemas
		const { result } = await runScripted(baseInput(), happy())
		const encoded = Schema.encodeUnknownSync(Ledger)(result.ledger)
		expect(Rec.fromEntries(Arr.map(encoded, (u) => [u.surface, u.priority ?? null]))).toEqual({
			"POST /keys": 1,
			"POST /search": 2,
			"POST /export": null,
		})
		expect(Arr.map(Schema.encodeUnknownSync(Findings)(result.findings), (f) => f.fingerprint)).toEqual([
			FINGERPRINT,
		])
	}
	{
		// hunts the highest-priority unit first
		const { recorded } = await runScripted(baseInput(), happy())
		const first = firstOf(recorded.invocations, (i) => i.agentId === "hunter-w1-1")
		expect(first?.prompt).toContain(`"coverage_id":"${idOf(KEYS)}"`)
	}
	{
		// re-hunts a unit with a fresh hunter when an answer cannot be read and could not be rescued
		const { result, recorded } = await runScripted(baseInput(), (i) =>
			i.agentId === "hunter-w1-2" ? "Done! Nothing to report." : happy()(i),
		)
		expect(recorded.events).toContainEqual(
			expect.objectContaining({ _tag: "Agent", agentId: "hunter-w1-2", outcome: "discarded" }),
		)
		const rehunt = Arr.filter(
			recorded.invocations,
			(i) => i.role === "hunter" && Str.includes(`"coverage_id":"${idOf(SEARCH)}"`)(i.prompt),
		)
		expect(Arr.map(rehunt, (i) => i.agentId)).toEqual(["hunter-w1-2", "hunter-w2-1"])
		expect(firstOf(result.ledger, (u) => u.surface === "POST /search")?.status).toBe("covered")
	}
	{
		// archives a reassigned unit's attempt and gives it to a fresh hunter
		const { result, recorded } = await runScripted(baseInput(), (i) =>
			i.agentId === "critic-w1-post"
				? json({ ...emptyCritic, reassign_ids: [idOf(SEARCH)], stop: false })
				: happy()(i),
		)
		const search = firstOf(result.ledger, (u) => u.coverage_id === idOf(SEARCH))
		expect(search && Arr.map(search.attempts, (a) => [a.agent_id, a.status, a.wave])).toEqual([
			["hunter-w1-2", "covered", 1],
		])
		expect([search?.agent_id, search?.wave]).toEqual(["hunter-w2-1", 2])
		expect(ledgerErrors(recorded.ledger)).toEqual([])
	}
	{
		// reassigns the unit a critic names by the id its ledger line shows
		const { result } = await runScripted(baseInput(), (i) => {
			if (i.agentId !== "critic-w1-post") return happy()(i)
			const line =
				firstOf(Str.split("\n")(i.prompt), (l) => Str.includes(`"surface":"POST /search"`)(l)) ?? ""
			const alias = /"id":"(U\d+)"/u.exec(line)?.[1] ?? "missing"
			return json({ ...emptyCritic, reassign_ids: [alias], stop: false })
		})
		const search = firstOf(result.ledger, (u) => u.coverage_id === idOf(SEARCH))
		expect(search && Arr.map(search.attempts, (a) => a.agent_id)).toEqual(["hunter-w1-2"])
		expect(search?.agent_id).toBe("hunter-w2-1")
	}
	{
		// refuses a critic's missing unit that names a block the skill does not define
		const bogus = {
			...EXPORT,
			ordinary_attack_class_block: "ATTACK-CLASSES.md#Export abuse",
			reason: "unmapped",
		}
		const { result } = await runScripted(baseInput(), (i) =>
			i.agentId === "critic-w1-post"
				? json({ ...emptyCritic, missing_units: [bogus], stop: false })
				: happy()(i),
		)
		expect(Arr.map(result.ledger, (u) => u.surface)).toEqual(expect.not.arrayContaining(["POST /export"]))
	}
	{
		// refuses a local check without a promoted artifact and returns the unit to planned
		const { recorded } = await runScripted(baseInput({ maxWaves: 1 }), (i) => {
			if (i.agentId !== "hunter-w1-2") return happy()(i)
			const answer = hunterAnswer(i, ALL)
			return json({
				...answer,
				units: Arr.map(answer.units, (u) => ({
					...u,
					checks: Arr.map(u.checks, (c) => ({
						...c,
						method: "local",
						artifact: "agents/hunter-w1-2/artifacts/x.txt",
					})),
				})),
			})
		})
		expect(firstOf(recorded.ledger, (u) => u.surface === "POST /search")?.status).toBe("deferred")
	}
})

it("runAudit, budget", async () => {
	{
		// launches no agent when the budget cannot fund reconnaissance, a hunter and the reserves
		// 8 covers reconnaissance, synthesis, two critics and a verifier, but no hunter.
		const { result, recorded } = await runScripted(baseInput({ budget: 8 }), happy())
		expect(recorded.invocations).toEqual([])
		expect(result.status).toBe("incomplete")
		expect(result.incompleteReasons).toEqual(["budget_cannot_fund_reconnaissance_and_reserves"])
	}
	{
		// defers what the allowance cannot reach and keeps the validation reserve for both reviews
		const { result, recorded } = await runScripted(baseInput({ budget: 9 }), happy())
		expect(
			Arr.map(
				Arr.filter(recorded.invocations, (i) => i.role === "hunter"),
				(i) => i.agentId,
			),
		).toEqual(["hunter-w1-1"])
		expect(firstOf(result.ledger, (u) => u.surface === "POST /search")?.unresolved).toEqual([
			"budget_cannot_reserve_critics_and_validation",
		])
		expect(recorded.invocations).toHaveLength(9)
		// No gap critic out of the validation reserve: the candidate gets its Phase 3 and Phase 5 reviews.
		expect(roles(recorded.invocations).slice(-2)).toEqual(["verify-w1-1", "record-1-0"])
		expect([result.status, Arr.map(result.findings, (f) => f.verdict)]).toEqual([
			"complete",
			["confirmed"],
		])
		expect(result.gaps).toContain("budget_cannot_reserve_critics_and_validation")
	}
})

describe("runAudit, disclosed coverage", () => {
	it("names every unit a budget-cut run did not audit in its report", async () => {
		const { result } = await runScripted(baseInput({ budget: 9 }), happy())
		const unaudited = Arr.filter(result.ledger, (u) => u.status !== "covered" && u.status !== "candidate")
		expect(unaudited.length).toBeGreaterThan(0)
		expect(result.reports.report).toContain(
			`Not covered by this run (${unaudited.length} ${unaudited.length === 1 ? "unit" : "units"}):`,
		)
		const unnamed = Arr.filter(
			unaudited,
			(unit) =>
				!Str.includes(`- ${unit.status}: ${unit.surface} / ${unit.attack_class}`)(
					result.reports.report,
				),
		)
		expect(unnamed).toEqual([])
	})
})

describe("runAudit, execution mode", () => {
	it("labels a source-only run in its report and in both needs-validation documents", async () => {
		const line =
			"Source-only review: no execution sandbox for Go yet; private dependencies detected, which cannot be installed without credentials (go.mod: replace directive to the local module ../shared)"
		const { result } = await runScripted(
			baseInput({
				executionProfile: {
					mode: "source_only",
					ecosystems: ["go"],
					privateDependencies: ["go.mod: replace directive to the local module ../shared"],
					reasons: [
						"no execution sandbox for Go yet",
						"private dependencies detected, which cannot be installed without credentials (go.mod: replace directive to the local module ../shared)",
					],
				},
			}),
			happy(),
		)
		const sections = Str.split("\n## ")(result.reports.report)
		expect([
			Option.exists(
				Arr.findFirst(sections, (s) => Str.startsWith("Run")(s)),
				Str.includes(`- ${line}.`),
			),
			Option.exists(
				Arr.findFirst(sections, (s) => Str.startsWith("NEEDS VALIDATION")(s)),
				Str.includes(`${line}. Leads whose deciding fact needs execution stay here.`),
			),
			Str.startsWith(`# Needs validation\n\n${line}.`)(result.reports.needsValidation),
		]).toEqual([true, true, true])
	})
})

describe("runAudit, local checks", () => {
	/** A hunter whose checks are all `local`, citing `artifact`, and whose host promoted `promoted`. */
	const localHunter =
		(artifact: (agentId: string) => string, promoted: (agentId: string) => ReadonlyArray<string>) =>
		(i: AgentInvocation) => {
			if (i.role !== "hunter") return happy()(i)
			const answer = hunterAnswer(i, ALL)
			return {
				text: json({
					...answer,
					units: Arr.map(answer.units, (unit) => ({
						...unit,
						checks: Arr.map(unit.checks, (check) => ({
							...check,
							method: "local",
							artifact: artifact(i.agentId),
						})),
					})),
				}),
				promoted: promoted(i.agentId),
			}
		}

	const available = { execution: { _tag: "Available" as const, limits: "no network" } }

	it("accepts a local check that cites a file the parent promoted for that agent", async () => {
		{
			const { result, recorded } = await runScripted(
				baseInput(available),
				localHunter(
					(id) => `agents/${id}/artifacts/poc/out.txt`,
					(id) => [`agents/${id}/artifacts/poc/out.txt`],
				),
			)
			const keys = firstOf(recorded.ledger, (unit) => unit.coverage_id === idOf(KEYS))
			expect([
				keys?.status,
				keys?.local_checks[0]?.method,
				ledgerErrors(Schema.decodeSync(Ledger)(recorded.ledger)),
			]).toEqual(["candidate", "local", []])
			expect(Arr.map(result.findings, (f) => f.verdict)).toEqual(["confirmed"])
			expect(
				Arr.some(
					recorded.events,
					(e) =>
						e._tag === "Note" &&
						Str.endsWith("promoted agents/hunter-w1-1/artifacts/poc/out.txt")(e.message),
				),
			).toBe(true)
		}
		{
			// reverts a unit whose local check cites anything the parent did not promote
			const { recorded } = await runScripted(
				baseInput({ ...available, profile: "quick" }),
				localHunter(
					(id) => `agents/${id}/artifacts/poc/claimed.txt`,
					(id) => [`agents/${id}/artifacts/poc/out.txt`],
				),
			)
			expect(firstOf(recorded.ledger, (unit) => unit.coverage_id === idOf(KEYS))?.status).not.toBe(
				"candidate",
			)
			expect(recorded.findings).toEqual([])
		}
	})
})

it("runAudit, record verification", async () => {
	{
		// applies a material replacement only after a fresh verifier agrees
		const { result, recorded } = await runScripted(
			baseInput(),
			happy({
				record: (i) =>
					i.agentId === "record-1-0"
						? json({ decision: "replace", reason: "impact overstated", record: lowered() })
						: json({ decision: "verified", fingerprint: FINGERPRINT }),
			}),
		)
		expect(Arr.filter(roles(recorded.invocations), (id) => Str.startsWith("record-")(id))).toEqual([
			"record-1-0",
			"record-1-1",
		])
		const finding = result.findings[0]
		expect(finding?.verdict === "confirmed" ? finding.severity.overall_severity : undefined).toBe(
			"medium",
		)
	}
	{
		// keeps a record its re-checkers cannot agree on as first decided, and discloses it
		const { result } = await runScripted(
			baseInput(),
			happy({
				record: (i) =>
					json({
						decision: "replace",
						reason: "keeps changing",
						record: Str.includes('"overall_severity":"high"')(i.prompt) ? lowered() : confirmed(),
					}),
			}),
		)
		expect(result.findings).toEqual([confirmed()])
		expect(result.status).toBe("complete")
		expect(Arr.some(result.gaps, Str.includes("its verifiers did not agree"))).toBe(true)
	}
	{
		// keeps a rejected candidate as a rejected record without a second review
		const { result, recorded } = await runScripted(baseInput(), (i) =>
			i.role === "candidate-verifier"
				? json({ decision: "rejected", record: rejectedRecord })
				: happy()(i),
		)
		expect(Arr.map(result.findings, (f) => f.verdict)).toEqual(["rejected"])
		expect(Arr.some(recorded.invocations, (i) => i.role === "record-verifier")).toBe(false)
	}
})

describe("runAudit, prior runs", () => {
	const priorRun = async () => (await runScripted(baseInput(), happy())).result

	it("carries an unchanged confirmed record to a verifier instead of a hunter", async () => {
		{
			const prior = await priorRun()
			const { result, recorded } = await runScripted(
				baseInput({
					runId: "run-2",
					prior: {
						runId: "run-1",
						sourceRef: "abc123",
						ledger: prior.ledger,
						findings: prior.findings,
					},
				}),
				happy(),
			)
			const keysId = idOf(KEYS)
			expect(
				Arr.filter(
					recorded.invocations,
					(i) => i.role === "hunter" && Str.includes(`"coverage_id":"${keysId}"`)(i.prompt),
				),
			).toEqual([])
			const keys = firstOf(result.ledger, (u) => u.coverage_id === keysId)
			expect([keys?.prior_status, keys?.status, keys?.agent_id]).toEqual([
				"prior_confirmed_same_source",
				"candidate",
				"verify-1",
			])
			expect(Arr.map(result.findings, (f) => f.verdict)).toEqual(["confirmed"])
		}
		{
			// hunts a confirmed record's unit again when its source changed
			const prior = await priorRun()
			const { result, recorded } = await runScripted(
				baseInput({
					runId: "run-2",
					prior: {
						runId: "run-1",
						sourceRef: "abc123",
						ledger: prior.ledger,
						findings: prior.findings,
					},
					changedSincePrior: (paths) => Arr.some(paths, (p) => Str.includes("keys")(p)),
				}),
				happy(),
			)
			expect(
				Arr.some(
					recorded.invocations,
					(i) => i.role === "hunter" && Str.includes(`"coverage_id":"${idOf(KEYS)}"`)(i.prompt),
				),
			).toBe(true)
			expect(firstOf(result.ledger, (u) => u.coverage_id === idOf(KEYS))?.prior_status).toBe(
				"prior_confirmed_changed_source",
			)
		}
	})
})

describe("runAudit, quick profile", () => {
	it("runs one wave and one final critic, defers what the critic accepts, and skips Phase 5", async () => {
		const { result, recorded } = await runScripted(baseInput({ profile: "quick" }), happy())
		expect(
			Arr.map(
				Arr.filter(recorded.invocations, (i) => i.role === "critic"),
				(i) => i.agentId,
			),
		).toEqual(["critic-w1-post"])
		expect(Arr.some(recorded.invocations, (i) => i.role === "record-verifier")).toBe(false)
		expect(firstOf(result.ledger, (u) => u.surface === "POST /export")?.unresolved).toEqual([
			"quick_profile_final_critic",
		])
		expect(recorded.reports?.report).toContain("This is a partial pass.")
	})
})

describe("runAudit, review regressions", () => {
	const priorOf = async () => {
		const { result } = await runScripted(baseInput(), happy())
		return { runId: "run-1", sourceRef: "abc123", ledger: result.ledger, findings: result.findings }
	}

	it("hunts only in-scope prior units in a scoped run and records the rest out of scope", async () => {
		{
			const prior = await priorOf()
			const { result, recorded } = await runScripted(
				baseInput({
					runId: "run-2",
					prior,
					scopePaths: ["src/routes/search.ts"],
					changedSincePrior: () => true,
				}),
				happy(),
			)
			const hunted = Arr.filter(recorded.invocations, (i) => i.role === "hunter")
			expect(Arr.some(hunted, (i) => Str.includes(`"coverage_id":"${idOf(EXPORT)}"`)(i.prompt))).toBe(
				false,
			)
			expect(firstOf(result.ledger, (u) => u.coverage_id === idOf(EXPORT))?.status).toBe("out_of_scope")
		}
		{
			// never reuses an agent id when the last wave's final-clean critic still finds work
			const { recorded } = await runScripted(baseInput({ maxWaves: 1 }), (i) =>
				i.agentId === "critic-w1-post"
					? json(emptyCritic)
					: i.agentId === "critic-w1-final"
						? json({
								...emptyCritic,
								missing_units: [{ ...EXPORT, reason: "unmapped" }],
								stop: false,
							})
						: happy()(i),
			)
			const ids = roles(recorded.invocations)
			expect(new Set(ids).size).toBe(ids.length)
		}
		{
			// validates a carried record a hunter raised again once, with the hunter's claim
			const prior = await priorOf()
			const { recorded } = await runScripted(
				baseInput({
					runId: "run-2",
					prior,
					changedSincePrior: (paths) => Arr.some(paths, (p) => Str.includes("search")(p)),
				}),
				(i) => {
					if (i.role !== "hunter") return happy()(i)
					// The re-hunted search unit raises the carried keys fingerprint again.
					const answer = hunterAnswer(i, ALL)
					return json({
						...answer,
						units: Arr.map(answer.units, (u) => ({
							...u,
							disposition: "candidate",
							candidate_fingerprints: [FINGERPRINT],
						})),
						candidates: [keysCandidate],
					})
				},
			)
			expect(Arr.filter(recorded.invocations, (i) => i.role === "candidate-verifier")).toHaveLength(1)
		}
		{
			// defers a quick run's units whose hunter failed instead of leaving them planned
			const { result } = await runScripted(baseInput({ profile: "quick" }), (i) =>
				i.agentId === "hunter-w1-2" ? "not json" : happy()(i),
			)
			expect(Arr.filter(result.ledger, (u) => u.status === "planned")).toEqual([])
		}
		{
			// does not count synthesis re-proposing a prior unit as lost coverage
			const prior = await priorOf()
			const { result } = await runScripted(baseInput({ runId: "run-2", prior }), happy())
			expect(result.gaps).toEqual([])
		}
	})

	it("treats a prior candidate that never got a verdict as open work", async () => {
		{
			const prior = await priorOf()
			const { result } = await runScripted(
				baseInput({ runId: "run-2", prior: { ...prior, findings: [] } }),
				happy(),
			)
			expect(firstOf(result.ledger, (u) => u.coverage_id === idOf(KEYS))?.prior_status).toBe(
				"prior_deferred",
			)
		}
		{
			// validates a rejected fingerprint again when its new trace reaches other files
			const prior = await priorOf()
			const { recorded } = await runScripted(
				baseInput({ runId: "run-2", prior: { ...prior, findings: [rejectedRecord] } }),
				(i) => {
					if (i.role !== "hunter") return happy()(i)
					const answer = hunterAnswer(i, ALL)
					const moved = {
						...keysCandidate,
						evidence: [{ file: "src/services/other.ts", line: 3, description: "new path" }],
					}
					return json({ ...answer, candidates: answer.candidates.length === 0 ? [] : [moved] })
				},
			)
			expect(Arr.some(recorded.invocations, (i) => i.role === "candidate-verifier")).toBe(true)
		}
		{
			// does not validate a candidate whose unit result was refused
			const { recorded } = await runScripted(baseInput({ maxWaves: 1 }), (i) => {
				if (i.role !== "hunter") return happy()(i)
				const answer = hunterAnswer(i, ALL)
				// The keys unit's check claims another agent's ownership, so that unit result is refused.
				return json({
					...answer,
					units: Arr.map(answer.units, (u) => ({
						...u,
						checks: Arr.map(u.checks, (c) => ({ ...c, agent_id: "someone-else" })),
					})),
				})
			})
			expect(Arr.some(recorded.invocations, (i) => i.role === "candidate-verifier")).toBe(false)
		}
	})
})

describe("runAudit, carrying several records on one unit", () => {
	it("carries every unchanged record a prior unit links and reports each of them", async () => {
		const second = confirmed({
			fingerprint: "keys/second-root-cause",
			title: "Key list leaks other orgs' keys",
		})
		// Verifiers answer for the record their prompt carries.
		const twoRecords = (i: AgentInvocation) => {
			const isSecond = Str.includes("keys/second-root-cause")(i.prompt)
			if (i.role === "candidate-verifier")
				return json({ decision: "confirmed", record: isSecond ? second : confirmed() })
			if (i.role === "record-verifier")
				return json({
					decision: "verified",
					fingerprint: isSecond ? "keys/second-root-cause" : FINGERPRINT,
				})
			return happy()(i)
		}
		const { result: first } = await runScripted(baseInput(), (i) => {
			if (i.role === "hunter") {
				const answer = hunterAnswer(i, ALL)
				const { verdict: _v, ...fields } =
					second.verdict === "confirmed" ? second : (undefined as never)
				return json({
					...answer,
					units: Arr.map(answer.units, (u) =>
						u.disposition === "candidate"
							? { ...u, candidate_fingerprints: [FINGERPRINT, "keys/second-root-cause"] }
							: u,
					),
					candidates:
						answer.candidates.length === 0
							? []
							: [...answer.candidates, { proposed_verdict: "confirmed", ...fields }],
				})
			}
			return twoRecords(i)
		})
		const prior = { runId: "run-1", sourceRef: "abc123", ledger: first.ledger, findings: first.findings }
		const { result } = await runScripted(baseInput({ runId: "run-2", prior }), twoRecords)
		expect(Arr.map(result.findings, (f) => f.fingerprint)).toEqual([
			"keys/roll-missing-org-scope",
			"keys/second-root-cause",
		])
		expect(ledgerErrors(result.ledger)).toEqual([])
	})
})

describe("runAudit, third review regressions", () => {
	it("hunts a unit carried last run once its record's source changes", async () => {
		const { result: first } = await runScripted(baseInput(), happy())
		const second = await runScripted(
			baseInput({
				runId: "run-2",
				prior: { runId: "run-1", sourceRef: "a", ledger: first.ledger, findings: first.findings },
			}),
			happy(),
		)
		const third = await runScripted(
			baseInput({
				runId: "run-3",
				prior: {
					runId: "run-2",
					sourceRef: "b",
					ledger: second.result.ledger,
					findings: second.result.findings,
				},
				changedSincePrior: (paths) => Arr.some(paths, (p) => Str.includes("keys")(p)),
			}),
			happy(),
		)
		expect(
			Arr.some(
				third.recorded.invocations,
				(i) => i.role === "hunter" && Str.includes(`"coverage_id":"${idOf(KEYS)}"`)(i.prompt),
			),
		).toBe(true)
	})
})

it("runAudit, fourth review regressions", async () => {
	{
		// decides every unit that carries the same prior record with one verifier
		const searchId = idOf(SEARCH)
		// Run 1: the search unit's hunter raises the keys record too, so both units link it.
		const { result: first } = await runScripted(baseInput(), (i) => {
			if (i.role !== "hunter") return happy()(i)
			const answer = hunterAnswer(i, ALL)
			const owned = Arr.some(answer.units, (u) => u.coverage_id === searchId)
			return json({
				...answer,
				units: Arr.map(answer.units, (u) =>
					u.coverage_id === searchId
						? { ...u, disposition: "candidate", candidate_fingerprints: [FINGERPRINT] }
						: u,
				),
				candidates: owned && answer.candidates.length === 0 ? [keysCandidate] : answer.candidates,
			})
		})
		const prior = { runId: "run-1", sourceRef: "abc123", ledger: first.ledger, findings: first.findings }
		const { result, recorded } = await runScripted(baseInput({ runId: "run-2", prior }), happy())
		const status = (id: string) => firstOf(result.ledger, (u) => u.coverage_id === id)?.status
		expect([status(idOf(KEYS)), status(searchId)]).toEqual(["candidate", "candidate"])
		expect(Arr.filter(recorded.invocations, (i) => i.role === "candidate-verifier")).toHaveLength(1)
		expect(result.status).toBe("complete")
		expect(ledgerErrors(result.ledger)).toEqual([])
	}
	{
		// reports a run whose budget leaves no hunter for its planned units as incomplete
		const prior = await runScripted(baseInput(), happy())
		const { result, recorded } = await runScripted(
			baseInput({
				runId: "run-2",
				budget: 9,
				prior: {
					runId: "run-1",
					sourceRef: "abc123",
					ledger: prior.result.ledger,
					findings: prior.result.findings,
				},
			}),
			happy(),
		)
		expect(Arr.some(recorded.invocations, (i) => i.role === "hunter")).toBe(false)
		expect(result.status).toBe("incomplete")
		expect(result.incompleteReasons).toContain("budget_cannot_fund_a_hunter")
	}
	{
		// does not treat a reworded reason as a material replacement
		const reworded = confirmed({
			severity: {
				likelihood: { score: "medium", reason: "an attacker needs a valid key id" },
				impact: { score: "high", reason: "writes across tenants" },
				overall_severity: "high",
			},
			confidence: { score: "medium", reason: "the full source trace was read" },
		})
		expect.soft(isMaterial(confirmed(), reworded)).toBe(false)
		expect.soft(isMaterial(confirmed(), lowered())).toBe(true)
	}
	{
		// logs only where a discarded result broke its contract
		const { recorded } = await runScripted(baseInput(), (i) =>
			i.agentId === "hunter-w1-2" ? json({ units: "token-ABC123-do-not-log" }) : happy()(i),
		)
		const discarded = firstOf(
			recorded.events,
			(e) => e._tag === "Agent" && e.agentId === "hunter-w1-2" && e.outcome === "discarded",
		)
		const message = discarded?._tag === "Agent" ? discarded.message : undefined
		expect(message).toContain("at: units")
		expect(message).not.toContain("ABC123")
	}
})

describe("runAudit, fifth review regressions", () => {
	const priorOf = async () => {
		const { result } = await runScripted(baseInput(), happy())
		return { runId: "run-1", sourceRef: "abc123", ledger: result.ledger, findings: result.findings }
	}

	it("marks a carried unit resolved when a critic resolves its prior lead, and keeps the mark", async () => {
		{
			const prior = await priorOf()
			const { result } = await runScripted(baseInput({ runId: "run-2", prior }), (i) =>
				i.agentId === "critic-w1-post"
					? json({ ...emptyCritic, resolved_prior_leads: [FINGERPRINT] })
					: happy()(i),
			)
			const keys = firstOf(result.ledger, (u) => u.coverage_id === idOf(KEYS))
			expect(keys?.resolved_prior_leads).toEqual([FINGERPRINT])
			expect(ledgerErrors(result.ledger)).toEqual([])
		}
		{
			// lists candidates and uncovered surfaces to the critic in a stable order, not hunter order
			const searchFp = "a-search/injection"
			const { recorded } = await runScripted(baseInput({ concurrency: 4 }), (i) => {
				if (i.role !== "hunter") return happy()(i)
				const answer = hunterAnswer(i, ALL)
				const ownsSearch = Str.includes(`"coverage_id":"${idOf(SEARCH)}"`)(i.prompt)
				const uncovered = {
					surface: ownsSearch ? "GET /a-first" : "GET /z-last",
					boundary: "none",
					subsystem: "services",
					attack_class: "Injection",
					starting_paths: ["src/routes/other.ts"],
					reason: "unmapped",
				}
				if (!ownsSearch) return json({ ...answer, uncovered: [uncovered] })
				return json({
					...answer,
					units: Arr.map(answer.units, (u) => ({
						...u,
						disposition: "candidate",
						candidate_fingerprints: [searchFp],
					})),
					candidates: [{ ...keysCandidate, fingerprint: searchFp }],
					uncovered: [uncovered],
				})
			})
			const critic = firstOf(recorded.invocations, (i) => i.agentId === "critic-w1-post")?.prompt ?? ""
			const at = (text: string) => Option.getOrElse(Str.indexOf(text)(critic), () => -1)
			expect(at(searchFp)).toBeGreaterThan(-1)
			expect(at(`"fingerprint":"${searchFp}"`)).toBeLessThan(at(`"fingerprint":"${FINGERPRINT}"`))
			expect(at("GET /a-first")).toBeGreaterThan(-1)
			expect(at("GET /a-first")).toBeLessThan(at("GET /z-last"))
		}
		{
			// stores every valid record and discloses the one that fails validation
			const prior = await priorOf()
			const broken = { ...rejectedRecord, reason: "" }
			const { result, recorded } = await runScripted(
				baseInput({
					runId: "run-2",
					prior: {
						...prior,
						findings: [...prior.findings, { ...broken, fingerprint: "search/old" }],
					},
				}),
				(i) => {
					if (i.role !== "hunter" || !Str.includes(`"coverage_id":"${idOf(SEARCH)}"`)(i.prompt))
						return happy()(i)
					// The search hunter raises the unchanged rejected claim again, so it is reported.
					const answer = hunterAnswer(i, ALL)
					return json({
						...answer,
						units: Arr.map(answer.units, (u) => ({
							...u,
							disposition: "candidate",
							candidate_fingerprints: ["search/old"],
						})),
						candidates: [{ ...keysCandidate, fingerprint: "search/old" }],
					})
				},
			)
			expect(Arr.map(result.findings, (f) => f.fingerprint)).toEqual([FINGERPRINT, "search/old"])
			expect(Arr.map(recorded.findings, (f) => f.fingerprint)).toEqual([FINGERPRINT])
			expect(result.status).toBe("incomplete")
			expect(Arr.some(result.gaps, (gap) => Str.includes("search/old")(gap))).toBe(true)
		}
	})
})

describe("runAudit, record verifier failures", () => {
	it("keeps a record whose final re-check failed and marks it not re-checked", async () => {
		const { result, recorded } = await runScripted(baseInput(), (i) =>
			i.agentId === "record-1-0"
				? agentFailure(i)
				: i.agentId === "record-1-0-r1"
					? "I could not finish the review."
					: happy()(i),
		)
		expect(Arr.map(result.findings, (f) => [f.fingerprint, f.verdict])).toEqual([
			[FINGERPRINT, "confirmed"],
		])
		expect(Arr.map(recorded.findings, (f) => f.fingerprint)).toEqual([FINGERPRINT])
		const keys = firstOf(result.ledger, (u) => u.coverage_id === idOf(KEYS))
		expect(keys?.not_rechecked).toEqual([FINGERPRINT])
		expect(ledgerErrors(result.ledger)).toEqual([])
		expect(Schema.decodeSync(Ledger)(Schema.encodeSync(Ledger)(result.ledger))).toEqual(result.ledger)
		// The record had one independent verifier already: a missing second look is a disclosed gap.
		expect([result.status, result.incompleteReasons]).toEqual(["complete", []])
		expect(
			Arr.some(result.gaps, (gap) =>
				Str.includes(`${FINGERPRINT} kept as confirmed without its final re-check`)(gap),
			),
		).toBe(true)
	})
})

describe("runAudit, answers without a tool call", () => {
	const unread = { text: "I'll start by mapping the repository structure.", toolCalls: 0 }

	it("retries a reconnaissance agent that answered without reading, and uses the retry's facts", async () => {
		{
			const { result, recorded } = await runScripted(baseInput(), (i) =>
				i.agentId === "recon-1c"
					? unread
					: i.agentId === "recon-1c-r1"
						? { text: "entry surfaces: POST /keys", toolCalls: 7 }
						: happy()(i),
			)
			const retry = firstOf(recorded.invocations, (i) => i.agentId === "recon-1c-r1")
			expect(retry?.prompt).toContain("without reading the repository")
			const synthesis = firstOf(recorded.invocations, (i) => i.role === "synthesis")?.prompt ?? ""
			expect(synthesis).toContain("entry surfaces: POST /keys")
			expect(synthesis).not.toContain(unread.text)
			expect(result.gaps).toEqual([])
		}
		{
			// records a gap when the retry also answers without reading
			const { result, recorded } = await runScripted(baseInput(), (i) =>
				Str.startsWith("recon-1c")(i.agentId) ? unread : happy()(i),
			)
			expect(
				Arr.map(
					Arr.filter(recorded.invocations, (i) => Str.startsWith("recon-1c")(i.agentId)),
					(i) => i.agentId,
				),
			).toEqual(["recon-1c", "recon-1c-r1"])
			expect(firstOf(recorded.invocations, (i) => i.role === "synthesis")?.prompt).not.toContain(
				unread.text,
			)
			expect(result.gaps).toContain("recon-1c answered twice without reading the repository")
		}
	})
})

describe("runAudit, synthesis retry", () => {
	it("asks a second synthesis for a smaller plan without exploring when the first fails", async () => {
		const { result, recorded } = await runScripted(baseInput(), (i) =>
			i.agentId === "synthesis-1" ? agentFailure(i) : happy()(i),
		)
		const prompts = Arr.filter(recorded.invocations, (i) => i.role === "synthesis")
		expect(Arr.map(prompts, (i) => i.agentId)).toEqual(["synthesis-1", "synthesis-2"])
		expect(prompts[0]?.prompt).toContain("Seed at most 40 units")
		expect(prompts[1]?.prompt).toContain("Seed at most 20 units")
		expect(prompts[1]?.prompt).toContain("Do not explore the repository again")
		expect(result.status).toBe("complete")
	})
})

describe("runAudit, critic repair", () => {
	const broken = json({ ...emptyCritic, missing_units: "secret-XYZ789" })

	it("gives a critic whose JSON breaks its contract one repair turn naming where it broke", async () => {
		{
			const { result, recorded } = await runScripted(baseInput(), (i) =>
				i.agentId === "critic-w1-post" ? broken : happy()(i),
			)
			const repair = firstOf(recorded.invocations, (i) => i.agentId === "critic-w1-post-r1")
			expect(repair?.prompt).toContain("broke its contract at: missing_units")
			expect(repair?.prompt).not.toContain("XYZ789")
			expect(result.status).toBe("complete")
		}
		{
			// a critic lost twice is a disclosed gap: the run still validates what it found
			const { result } = await runScripted(baseInput(), (i) =>
				Str.startsWith("critic-w1-post")(i.agentId) ? broken : happy()(i),
			)
			expect(result.status).toBe("complete")
			expect(Arr.some(result.gaps, Str.includes("post-wave critic after wave 1"))).toBe(true)
			expect(Arr.map(result.findings, (f) => f.verdict)).toEqual(["confirmed"])
		}
	})
})

describe("runAudit, repository layout", () => {
	it("gives hunters and critics the run's directory tree", async () => {
		const tree = "src/\n  routes/\n  services/"
		const { recorded } = await runScripted(baseInput({ repoTree: tree }), happy())
		const prompts = Arr.filter(recorded.invocations, (i) => i.role === "hunter" || i.role === "critic")
		expect(prompts.length).toBeGreaterThan(0)
		expect(Arr.every(prompts, (i) => Str.includes(tree)(i.prompt))).toBe(true)
	})
})

describe("runAudit, estimated severity", () => {
	/** The happy run where the keys hunter proposes a lead and its verifier keeps it at `verified`. */
	const leads =
		(verified: (i: AgentInvocation) => string | undefined = () => undefined) =>
		(i: AgentInvocation) => {
			if (i.role === "hunter") return json(hunterAnswer(i, ALL, keysLead))
			if (i.role === "candidate-verifier")
				return (
					verified(i) ??
					json({
						decision: "needs_validation",
						record: leadRecord,
						estimated_severity: estimate("medium"),
					})
				)
			return happy()(i)
		}

	it("stores the verifier's revised estimate beside a lead whose record stays the skill's shape", async () => {
		{
			const { result, recorded } = await runScripted(baseInput(), leads())
			const verifier = firstOf(recorded.invocations, (i) => i.agentId === "verify-w1-1")
			// The hunter's estimate reaches its verifier inside the candidate it checks.
			expect(verifier?.prompt).toContain('"overall_severity":"high"')
			expect(recorded.findings).toEqual([leadRecord])
			expect(findingsErrors(recorded.findings)).toEqual([])
			expect(recorded.estimates.get(FINGERPRINT)).toEqual(estimate("medium"))
			expect(result.estimates.get(FINGERPRINT)?.overall_severity).toBe("medium")
			expect(recorded.reports?.needsValidation).toContain("Estimated severity: medium (unverified;")
		}
		{
			// keeps a hunter's lead that has no estimate, unscored, without re-hunting its unit
			const { estimated_severity: _dropped, ...bare } = keysLead
			const { recorded } = await runScripted(baseInput(), (i) =>
				i.agentId === "hunter-w1-1"
					? json({ ...hunterAnswer(i, ALL, keysLead), candidates: [bare] })
					: leads((v) =>
							v.agentId === "verify-w1-1"
								? json({ decision: "needs_validation", record: leadRecord })
								: undefined,
						)(i),
			)
			expect(
				Arr.map(
					Arr.filter(
						recorded.invocations,
						(i) => i.role === "hunter" && Str.includes(`"coverage_id":"${idOf(KEYS)}"`)(i.prompt),
					),
					(i) => i.agentId,
				),
			).toEqual(["hunter-w1-1"])
			expect(recorded.findings).toEqual([leadRecord])
			expect(recorded.estimates.get(FINGERPRINT) ?? null).toBeNull()
		}
		{
			// keeps the hunter's estimate when the verifier gives none
			const { recorded } = await runScripted(
				baseInput(),
				leads((i) =>
					i.agentId === "verify-w1-1"
						? json({ decision: "needs_validation", record: leadRecord })
						: undefined,
				),
			)
			expect(Arr.filter(roles(recorded.invocations), (id) => Str.startsWith("verify-")(id))).toEqual([
				"verify-w1-1",
			])
			expect(recorded.estimates.get(FINGERPRINT)?.overall_severity).toBe("high")
		}
		{
			// keeps a lead whose estimate is malformed, unscored, without re-hunting its unit
			const { recorded } = await runScripted(baseInput(), (i) =>
				i.agentId === "hunter-w1-1"
					? json({
							...hunterAnswer(i, ALL, keysLead),
							candidates: [
								{ ...keysLead, estimated_severity: { overall_severity: "moderate" } },
							],
						})
					: leads((v) =>
							v.agentId === "verify-w1-1"
								? json({
										decision: "needs_validation",
										record: leadRecord,
										estimated_severity: "very high",
									})
								: undefined,
						)(i),
			)
			expect(
				Arr.map(
					Arr.filter(
						recorded.invocations,
						(i) => i.role === "hunter" && Str.includes(`"coverage_id":"${idOf(KEYS)}"`)(i.prompt),
					),
					(i) => i.agentId,
				),
			).toEqual(["hunter-w1-1"])
			expect(recorded.findings).toEqual([leadRecord])
			expect(recorded.estimates.get(FINGERPRINT) ?? null).toBeNull()
		}
		{
			// a lead carried from the last run keeps its level when its re-check gives no estimate
			const { result: first } = await runScripted(baseInput(), leads())
			const noEstimate = leads((i) =>
				i.role === "candidate-verifier"
					? json({ decision: "needs_validation", record: leadRecord })
					: undefined,
			)
			const { recorded } = await runScripted(
				baseInput({
					runId: "run-2",
					prior: {
						runId: "run-1",
						sourceRef: "abc123",
						ledger: first.ledger,
						findings: first.findings,
						estimates: new Map([[FINGERPRINT, "medium"]]),
					},
				}),
				(i) => (i.role === "hunter" ? happy()(i) : noEstimate(i)),
			)
			const verifier = firstOf(recorded.invocations, (i) => i.role === "candidate-verifier")
			expect(verifier?.prompt).toContain(
				"The previous run estimated this lead at `medium` (unverified).",
			)
			expect(recorded.estimates.get(FINGERPRINT)?.overall_severity).toBe("medium")
		}
	})

	it("a lead a hunter raises again without an estimate keeps the last run's level", async () => {
		{
			const { estimated_severity: _dropped, ...bare } = keysLead
			const { recorded } = await runScripted(
				baseInput({
					prior: {
						runId: "run-0",
						sourceRef: "abc123",
						ledger: [],
						findings: [],
						estimates: new Map([[FINGERPRINT, "critical"]]),
					},
				}),
				(i) =>
					i.agentId === "hunter-w1-1"
						? json({ ...hunterAnswer(i, ALL, keysLead), candidates: [bare] })
						: leads((v) =>
								v.agentId === "verify-w1-1"
									? json({ decision: "needs_validation", record: leadRecord })
									: undefined,
							)(i),
			)
			expect(recorded.estimates.get(FINGERPRINT)?.overall_severity).toBe("critical")
		}
		{
			// applies a record verifier's revised estimate directly: it is not a material change
			const { recorded } = await runScripted(baseInput(), (i) =>
				i.role === "record-verifier"
					? json({
							decision: "replace",
							reason: "the estimate overstates impact",
							record: leadRecord,
							estimated_severity: estimate("low"),
						})
					: leads()(i),
			)
			const record = firstOf(recorded.invocations, (i) => i.agentId === "record-1-0")
			expect(record?.prompt).toContain(JSON.stringify(estimate("medium")))
			expect(Arr.filter(roles(recorded.invocations), (id) => Str.startsWith("record-")(id))).toEqual([
				"record-1-0",
			])
			expect(recorded.estimates.get(FINGERPRINT)).toEqual(estimate("low"))
		}
		{
			// drops the estimate when a verifier confirms the lead
			const { recorded } = await runScripted(
				baseInput(),
				leads(() => json({ decision: "confirmed", record: confirmed() })),
			)
			expect(Arr.map(recorded.findings, (f) => f.verdict)).toEqual(["confirmed"])
			expect(recorded.estimates.size).toBe(0)
		}
	})
})

describe("runAudit, skill block references", () => {
	const BEARER = "WEB-PROTOCOL-AND-AUTH.md#Bearer tokens"
	const REVOCATION = "DATA-ISOLATION-AND-LIFECYCLE.md#Revocation and retention"
	const FIREWALL = "CLOUD-AND-DEPLOYMENT.md#Firewall and tunnel"
	const notes = (events: ReadonlyArray<AuditEvent>) =>
		Arr.flatMap(events, (e) => (e._tag === "Note" ? [e.message] : []))

	it("asks the critic once more, listing the refused and valid references, and admits the repair", async () => {
		{
			const invented = { ...EXPORT, ordinary_attack_class_block: BEARER, reason: "unmapped" }
			const { result, recorded } = await runScripted(baseInput(), (i) =>
				i.agentId === "critic-w1-post"
					? json({ ...emptyCritic, missing_units: [invented], stop: false })
					: i.agentId === "critic-w1-post-r1"
						? json({
								...emptyCritic,
								missing_units: [{ ...EXPORT, reason: "unmapped" }],
								stop: false,
							})
						: happy()(i),
			)
			const repairs = Arr.filter(recorded.invocations, (i) =>
				Str.startsWith("critic-w1-post-")(i.agentId),
			)
			expect(Arr.map(repairs, (i) => i.agentId)).toEqual(["critic-w1-post-r1"])
			const lines = new Set(Str.split("\n")(repairs[0]?.prompt ?? ""))
			expect(lines.has(`- ${BEARER}: not a block of the skill`)).toBe(true)
			expect(Arr.filter(SKILL_BLOCK_REFS, (ref) => !lines.has(ref))).toEqual([])
			expect(firstOf(result.ledger, (u) => u.surface === "POST /export")?.status).toBe("covered")
			expect(result.status).toBe("complete")
		}
		{
			// keeps the first critic answer when the repair turn answers unusably
			const invented = { ...EXPORT, ordinary_attack_class_block: BEARER, reason: "unmapped" }
			const { result } = await runScripted(baseInput(), (i) =>
				i.agentId === "critic-w1-post"
					? json({ ...emptyCritic, missing_units: [invented], stop: false })
					: i.agentId === "critic-w1-post-r1"
						? "not json"
						: happy()(i),
			)
			expect(Arr.map(result.ledger, (u) => u.surface)).toEqual(
				expect.not.arrayContaining(["POST /export"]),
			)
			expect(result.gaps).toContain("critic-w1-post proposed 1 of 1 units the ledger refused")
		}
		{
			// keeps the first critic answer when the repair admits fewer units
			const invented = { ...EXPORT, ordinary_attack_class_block: BEARER, reason: "unmapped" }
			const extra = { ...seed("audit", "Injection"), reason: "unmapped" }
			const { result } = await runScripted(baseInput(), (i) =>
				i.agentId === "critic-w1-post"
					? json({ ...emptyCritic, missing_units: [invented, extra], stop: false })
					: i.agentId === "critic-w1-post-r1"
						? json({ ...emptyCritic, missing_units: [], stop: false })
						: happy()(i),
			)
			expect(Arr.map(result.ledger, (u) => u.surface)).toContain("POST /audit")
		}
		{
			// gives a gap critic no repair turn: what it accepts is only deferred
			const invented = { ...EXPORT, ordinary_attack_class_block: BEARER, reason: "unmapped" }
			const extra = { ...seed("audit", "Injection"), reason: "unmapped" }
			// The post-wave critic accepts work at the wave cap, so the gap critic records it.
			const { recorded } = await runScripted(baseInput({ maxWaves: 1 }), (i) =>
				i.role === "critic"
					? json({ ...emptyCritic, missing_units: [extra, invented], stop: false })
					: happy()(i),
			)
			const critics = Arr.map(
				Arr.filter(recorded.invocations, (i) => i.role === "critic"),
				(i) => i.agentId,
			)
			expect(critics).toEqual(["critic-w1-post", "critic-w1-post-r1", "critic-w1-gap"])
		}
		{
			// admits a unit whose unknown excluded and companion references are dropped, without a repair
			const unit = {
				...EXPORT,
				selected_companion_blocks: [
					BEARER,
					"data-isolation-and-lifecycle.md#export, backup, restore, and migration attack classes",
				],
				excluded_blocks: [
					{ block: REVOCATION, reason: "no deletion path" },
					{ block: FIREWALL, reason: "no ingress config" },
				],
				reason: "unmapped",
			}
			const { result, recorded } = await runScripted(baseInput(), (i) =>
				i.agentId === "critic-w1-post"
					? json({ ...emptyCritic, missing_units: [unit], stop: false })
					: happy()(i),
			)
			expect(Arr.some(recorded.invocations, (i) => i.agentId === "critic-w1-post-r1")).toBe(false)
			const exported = firstOf(result.ledger, (u) => u.surface === "POST /export")
			expect(exported?.selected_companion_blocks).toEqual([
				"DATA-ISOLATION-AND-LIFECYCLE.md#Export, backup, restore, and migration attack classes",
			])
			expect(exported?.excluded_blocks).toEqual([])
			expect(notes(recorded.events)).toContain(
				`critic unit kept: POST /export / Feature abuse and data leakage: dropped 3 unknown block references (${BEARER}, ${REVOCATION}, ${FIREWALL})`,
			)
			expect(result.status).toBe("complete")
		}
	})

	it("keeps the first critic answer when the repair swaps new work for a unit the ledger holds", async () => {
		{
			const invented = {
				...seed("audit", "Injection"),
				ordinary_attack_class_block: BEARER,
				reason: "unmapped",
			}
			const { result } = await runScripted(baseInput(), (i) =>
				i.agentId === "critic-w1-post"
					? json({
							...emptyCritic,
							missing_units: [{ ...EXPORT, reason: "unmapped" }, invented],
							stop: false,
						})
					: i.agentId === "critic-w1-post-r1"
						? json({
								...emptyCritic,
								missing_units: [{ ...KEYS, reason: "unmapped" }],
								stop: false,
							})
						: happy()(i),
			)
			expect(firstOf(result.ledger, (u) => u.surface === "POST /export")?.status).toBe("covered")
		}
		{
			// does not count attempts archived by an earlier run as this run's coverage
			// Run 1: a critic reopens the search unit, so its covered attempt is archived.
			const { result: first } = await runScripted(baseInput(), (i) =>
				i.agentId === "critic-w1-post"
					? json({ ...emptyCritic, reassign_ids: [idOf(SEARCH)], stop: false })
					: happy()(i),
			)
			// Run 2 is scoped away from search, and its one in-scope hunter never answers usably.
			const { result } = await runScripted(
				baseInput({
					runId: "run-2",
					prior: { runId: "run-1", sourceRef: "a", ledger: first.ledger, findings: first.findings },
					scopePaths: ["src/routes/export.ts"],
					changedSincePrior: () => true,
				}),
				(i) => (i.role === "hunter" ? "not json" : happy()(i)),
			)
			const search = firstOf(result.ledger, (u) => u.coverage_id === idOf(SEARCH))
			expect(search && [search.status, Arr.map(search.attempts, (a) => a.status)]).toEqual([
				"out_of_scope",
				["covered"],
			])
			expect(result.status).toBe("incomplete")
			expect(result.incompleteReasons).toContain(NO_UNITS_COVERED)
		}
		{
			// ends a run whose every proposal is refused incomplete with no_units_covered, one note per unit
			const invent = (unit: typeof KEYS) => ({ ...unit, ordinary_attack_class_block: BEARER })
			const { result, recorded } = await runScripted(baseInput(), (i) =>
				i.role === "synthesis"
					? json({ architecture_md: "An API.", units: [invent(KEYS), invent(SEARCH)] })
					: i.role === "critic"
						? json({ ...emptyCritic, missing_units: [{ ...invent(EXPORT), reason: "unmapped" }] })
						: happy()(i),
			)
			expect(result.ledger).toEqual([])
			expect(result.status).toBe("incomplete")
			expect(result.incompleteReasons).toEqual([NO_UNITS_COVERED])
			const refusedNotes = Arr.filter(notes(recorded.events), (m) => Str.includes(" unit refused: ")(m))
			expect(refusedNotes).toContain(
				`seed unit refused: POST /keys / Access control: unknown ordinary attack-class block: ${BEARER}`,
			)
			expect(Arr.filter(refusedNotes, (m) => Str.startsWith("seed unit ")(m))).toHaveLength(2)
			// Each critic and its one repair turn: no critic is asked a third time.
			const critics = Arr.map(
				Arr.filter(recorded.invocations, (i) => i.role === "critic"),
				(i) => i.agentId,
			)
			expect(critics).toEqual([
				"critic-w1-post",
				"critic-w1-post-r1",
				"critic-w1-final",
				"critic-w1-final-r1",
			])
		}
	})
})
