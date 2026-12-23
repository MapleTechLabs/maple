/**
 * Phases 3 to 5: every unique candidate (and every carried prior record) goes to a fresh verifier
 * that did not hunt it, as soon as the units raising it are settled; the records are checked with the upstream findings validator; then, outside
 * `quick`, a second fresh verifier checks each final confirmed and needs_validation record, and a
 * material replacement only applies after yet another fresh verifier agrees.
 */
import { Number as Num, Effect, Ref, Schema, Array as Arr, type Record as Rec } from "effect"
import { candidateVerifierPrompt, companionFileOf, recordVerifierPrompt } from "../prompts"
import {
	type Candidate,
	candidateEstimate,
	CandidateVerdict,
	RecordVerdict,
	verdictEstimate,
} from "../results"
import type { EstimatedSeverity, Finding } from "../schema"
import { findingsErrors } from "../validators"
import { type Claim, openClaims } from "./claims"
import type { LedgerUnit } from "./ledger"
import type { AuditStoreError } from "./ports"
import { type Engine, type EngineState, withEstimate } from "./state"

const MAX_MATERIAL_CHAIN = 3
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))

/** The hunter's estimate for a proposed lead, else the level the lead was last stored at. */
const claimEstimate = (engine: Engine, claim: Candidate | Finding): EstimatedSeverity | null => {
	const proposed = "proposed_verdict" in claim ? candidateEstimate(claim) : null
	if (proposed !== null) return proposed
	// A carried lead, or one a hunter raised again without an estimate, keeps its last level.
	const level = engine.input.prior?.estimates?.get(claim.fingerprint)
	if (level === undefined) return null
	const carried = { score: level, reason: "Carried from the previous run's estimate." }
	return { likelihood: carried, impact: carried, overall_severity: level }
}

const files = (record: Finding): ReadonlyArray<string> => [
	...new Set([...Arr.map(record.trace, (t) => t.file), ...Arr.map(record.evidence, (e) => e.file)]),
]

const linkedUnits = (ledger: ReadonlyArray<LedgerUnit>, fingerprint: string) =>
	Arr.filter(
		ledger,
		(unit) => unit.result_fingerprints.includes(fingerprint) || unit.carried_fingerprint === fingerprint,
	)

const validationBlocks = (units: ReadonlyArray<LedgerUnit>): ReadonlyArray<string> => [
	...new Set(
		Arr.flatMap(units, (unit) =>
			Arr.map(unit.selected_companion_blocks, (ref) => `${companionFileOf(ref)}#Validation rules`),
		),
	),
]

/**
 * Concurrent verifiers only when nothing is rationed: under a finite budget, who gets the last
 * invocation must not depend on completion order, or a replay would spend differently.
 */
const validationConcurrency = (engine: Engine) =>
	engine.input.budget === null ? (engine.input.concurrency ?? 4) : 1

/** Records a decision on every linked unit; a carried unit's re-check becomes its first check. */
const recordDecision = (
	s: EngineState,
	item: Claim,
	record: Finding,
	estimate: EstimatedSeverity | null,
	verifierId: string,
): EngineState => {
	const ledger = Arr.map(s.ledger, (unit): LedgerUnit => {
		const carries = item.carriedUnits.includes(unit.coverage_id)
		if (carries && unit.status === "candidate" && unit.agent_id !== null) {
			// A unit carrying several records: each later decision adds its own check and fingerprint.
			const check = {
				agent_id: verifierId,
				reviewed_paths: [...files(record)].sort(),
				invariant: record.title,
				method: "source" as const,
				result: `re-verified the carried record against current source: ${record.verdict}`,
				artifact: null,
			}
			return {
				...unit,
				reviewed_paths: [...new Set([...unit.reviewed_paths, ...check.reviewed_paths])].sort(),
				local_checks: [...unit.local_checks, check],
				result_fingerprints: [...new Set([...unit.result_fingerprints, record.fingerprint])],
				decisions: { ...unit.decisions, [record.fingerprint]: record.verdict },
			}
		}
		if (carries) {
			return {
				...unit,
				status: "candidate",
				agent_id: verifierId,
				reviewed_paths: [...files(record)].sort(),
				local_checks: [
					{
						agent_id: verifierId,
						reviewed_paths: [...files(record)].sort(),
						invariant: record.title,
						method: "source",
						result: `re-verified the carried record against current source: ${record.verdict}`,
						artifact: null,
					},
				],
				result_fingerprints: [record.fingerprint],
				decisions: { ...unit.decisions, [record.fingerprint]: record.verdict },
			}
		}
		return unit.result_fingerprints.includes(record.fingerprint)
			? { ...unit, decisions: { ...unit.decisions, [record.fingerprint]: record.verdict } }
			: unit
	})
	return {
		...s,
		ledger,
		findings: new Map(s.findings).set(record.fingerprint, record),
		estimates: withEstimate(s.estimates, record.fingerprint, estimate),
		decidedAt: new Map(s.decidedAt).set(record.fingerprint, item.proposals),
	}
}

const validateOne = (engine: Engine, item: Claim, id: string, isLastPass: boolean) =>
	Effect.gen(function* () {
		const attempt = (suffix: string) =>
			Effect.gen(function* () {
				if ((yield* engine.remaining) < 1) return { _tag: "budget" } as const
				const s = yield* Ref.get(engine.state)
				const linked = linkedUnits(s.ledger, item.fingerprint)
				const agentId = `${id}${suffix}`
				const prompt = candidateVerifierPrompt(
					{
						candidate: item.claim,
						linkedChecks: Arr.flatMap(linked, (unit) => unit.local_checks),
						architectureFacts: s.architectureMd,
						companionValidationBlocks: validationBlocks(linked),
						priorRecords: Arr.filter(
							engine.input.prior?.findings ?? [],
							(r) => r.fingerprint === item.fingerprint,
						),
						priorEstimate: engine.input.prior?.estimates?.get(item.fingerprint) ?? null,
						includeRecordChecks: engine.input.profile === "quick",
					},
					engine.context(agentId),
				)
				const outcome = yield* engine.invokeRescuing(
					"candidate-verifier",
					agentId,
					prompt,
					CandidateVerdict,
				)
				if (outcome._tag === "Held") return { _tag: "budget" } as const
				if (outcome._tag !== "Decoded") return { _tag: "unusable" } as const
				const verdict = outcome.value
				// A different fingerprint would be a new root cause needing its own validation: not taken here.
				if (verdict.record.fingerprint !== item.fingerprint)
					return { _tag: "other-root-cause" } as const
				if (findingsErrors([verdict.record]).length > 0) return { _tag: "unusable" } as const
				// The verifier's estimate replaces the hunter's; without one, the hunter's stands.
				return {
					_tag: "decided",
					record: verdict.record,
					estimate:
						verdict.decision === "needs_validation"
							? (verdictEstimate(verdict) ?? claimEstimate(engine, item.claim))
							: null,
					agentId,
				} as const
			})
		// A malformed result is discarded and re-run once with a fresh verifier when the budget permits.
		const first = yield* attempt("")
		const decided = first._tag === "decided" || first._tag === "budget" ? first : yield* attempt("-r1")
		if (decided._tag !== "decided") {
			// The last pass tries it once more; only a claim without a verdict then is a gap in the run.
			if (!isLastPass) return
			const reason =
				decided._tag === "budget"
					? "validation_budget_exhausted"
					: decided._tag === "other-root-cause"
						? "verifier_named_a_different_root_cause"
						: "verifier_result_unusable"
			yield* engine.fail(
				reason === "validation_budget_exhausted" ? reason : "candidate_validation_failed",
			)
			// The skill: an unvalidated candidate stays a ledger candidate with its unresolved reason.
			yield* engine.mutate((s) => [
				undefined,
				{
					...s,
					ledger: Arr.map(s.ledger, (unit) =>
						unit.result_fingerprints.includes(item.fingerprint) ||
						item.carriedUnits.includes(unit.coverage_id)
							? { ...unit, unresolved: [...unit.unresolved, `${item.fingerprint}: ${reason}`] }
							: unit,
					),
				},
			])
			return
		}
		yield* engine.mutate((s) => [
			undefined,
			recordDecision(s, item, decided.record, decided.estimate, decided.agentId),
		])
	})

const LIVE: ReadonlySet<string> = new Set(["planned", "in_progress"])

/** Gives each of `claims` its verdict and saves what the run holds, so a run that dies keeps it. */
const validateClaims = Effect.fn("SecurityAudit.validateClaims")(function* (
	engine: Engine,
	claims: ReadonlyArray<Claim>,
	prefix: string,
	isLastPass: boolean,
) {
	yield* Effect.annotateCurrentSpan("maple.security_audit.claims", claims.length)
	yield* Effect.forEach(
		claims,
		(claim, index) => validateOne(engine, claim, `${prefix}${Num.increment(index)}`, isLastPass),
		{ concurrency: validationConcurrency(engine), discard: true },
	)
})

/**
 * Phase 3 while hunting goes on: the claims whose units are all settled, which is when the skill says
 * to start their verifier. A claim that fails here is tried again by the last pass.
 */
export const validateReadyClaims = (engine: Engine, wave: number) =>
	Effect.gen(function* () {
		const s = yield* Ref.get(engine.state)
		const ready = Arr.filter(openClaims(engine.input, s), (claim) =>
			Arr.every(linkedUnits(s.ledger, claim.fingerprint), (unit) => !LIVE.has(unit.status)),
		)
		if (ready.length === 0) return
		yield* engine.event({
			_tag: "Phase",
			phase: `validation-w${wave}`,
			detail: `${ready.length} ${ready.length === 1 ? "claim" : "claims"} to check`,
			total: ready.length,
		})
		yield* validateClaims(engine, ready, `verify-w${wave}-`, false)
		yield* engine.persist
		yield* saveCurrentFindings(engine)
	})

/** Phase 3's last pass: every claim still without a verdict, and the carried records. */
export const runCandidateValidation = (engine: Engine) =>
	Effect.gen(function* () {
		const s = yield* Ref.get(engine.state)
		const work = openClaims(engine.input, s)
		yield* engine.event({
			_tag: "Phase",
			phase: "candidate-validation",
			detail: `${work.length} ${work.length === 1 ? "claim" : "claims"} to check`,
			total: work.length,
		})
		yield* validateClaims(engine, work, "verify-", true)
		// A carried unit no verifier decided is still unassigned work, deferred with its verifier's reason.
		yield* engine.mutate((c) => [
			undefined,
			{
				...c,
				ledger: Arr.map(c.ledger, (unit) =>
					unit.status === "planned" && unit.carried_fingerprint !== undefined
						? {
								...unit,
								status: "deferred",
								unresolved:
									unit.unresolved.length > 0
										? unit.unresolved
										: ["carried_record_not_validated"],
							}
						: unit,
				),
			},
		])
		yield* engine.persist
		yield* saveCurrentFindings(engine)
	})

/** The trace's structure: step kinds, files and scopes, without line numbers or prose. */
const tracePath = (record: Finding) => Arr.map(record.trace, ({ kind, file, scope }) => [kind, file, scope])

/** A record's material fields; prose reasons and descriptions are wording, not meaning. */
const materialView = (record: Finding) => {
	switch (record.verdict) {
		case "confirmed":
			return {
				root_cause: record.root_cause,
				conditions: Arr.map(record.conditions, (c) => c.kind),
				payloads: record.execution.payloads,
				instructions: record.execution.instructions,
				likelihood: record.severity.likelihood.score,
				impact: record.severity.impact.score,
				overall: record.severity.overall_severity,
				confidence: record.confidence.score,
			}
		case "needs_validation":
		case "rejected":
			return { root_cause: record.claimed_root_cause }
	}
}

/**
 * The skill's material change: verdict, root cause, trace (beyond line numbers), execution input,
 * impact or severity. Rewording a reason or description is not material.
 */
export const isMaterial = (before: Finding, after: Finding): boolean =>
	before.verdict !== after.verdict ||
	encodeJson(tracePath(before)) !== encodeJson(tracePath(after)) ||
	encodeJson(materialView(before)) !== encodeJson(materialView(after))

/** A record with the estimate that travels beside it (null unless it is needs_validation). */
interface Estimated {
	readonly record: Finding
	readonly estimate: EstimatedSeverity | null
}

/**
 * The final record, or why there is none: `verifier` when a verifier failed or its answer was
 * unusable twice, `unfunded` for the budget, `unsettled` when replacements never converged.
 */
type RecordCheck =
	| ({ readonly _tag: "Final" } & Estimated)
	| {
			readonly _tag: "Unchecked"
			readonly reason: "verifier" | "unfunded" | "unsettled"
			/** The last answer that contradicted the record's verdict, else the last one asked for. */
			readonly disputed?: Estimated
	  }

/**
 * What stands when a verifier contradicted the record's verdict and nobody could settle it: an open
 * lead, never the confirmation it disputed. Undefined when only the wording was in question.
 */
const disputedLead = (decided: Estimated, disputed: Estimated): Estimated | undefined => {
	const [a, b] = [decided.record, disputed.record]
	if (a.verdict === b.verdict) return undefined
	if (a.verdict === "needs_validation") return decided
	if (b.verdict === "needs_validation") return disputed
	if (a.verdict !== "confirmed" || b.verdict !== "rejected") return undefined
	const lead: Finding = {
		verdict: "needs_validation",
		fingerprint: a.fingerprint,
		title: a.title,
		description: a.description,
		trace: a.trace,
		evidence: a.evidence,
		claimed_root_cause: a.root_cause,
		blockers: [`Two independent verifiers disagreed. One rejected it: ${b.reason}`],
		validation_plan: { local: "Trace the claim again and settle which verifier is right." },
	}
	return findingsErrors([lead]).length === 0 ? { record: lead, estimate: a.severity } : undefined
}

const NOT_RECHECKED: Rec.ReadonlyRecord<"verifier" | "unfunded" | "unsettled", string> = {
	verifier: "the record verifier failed",
	unfunded: "the budget was spent",
	unsettled: "its verifiers did not agree on a final wording",
}

const markNotRechecked = (ledger: ReadonlyArray<LedgerUnit>, fingerprint: string) =>
	Arr.map(ledger, (unit) =>
		unit.result_fingerprints.includes(fingerprint) || unit.carried_fingerprint === fingerprint
			? { ...unit, not_rechecked: Arr.dedupe([...(unit.not_rechecked ?? []), fingerprint]) }
			: unit,
	)

const verifyRecord = (engine: Engine, start: Estimated, index: number) =>
	Effect.gen(function* () {
		const step = (
			current: Estimated,
			depth: number,
			retried: boolean,
			contradiction?: Estimated,
		): Effect.Effect<RecordCheck, AuditStoreError> =>
			Effect.gen(function* () {
				const unchecked = (reason: "verifier" | "unfunded" | "unsettled"): RecordCheck =>
					depth === 0
						? { _tag: "Unchecked", reason }
						: { _tag: "Unchecked", reason, disputed: contradiction ?? current }
				if ((yield* engine.remaining) < 1) return unchecked("unfunded")
				if (depth > MAX_MATERIAL_CHAIN) return unchecked("unsettled")
				const agentId = `record-${Num.increment(index)}-${depth}${retried ? "-r1" : ""}`
				const outcome = yield* engine.invokeRescuing(
					"record-verifier",
					agentId,
					recordVerifierPrompt(current.record, engine.context(agentId), current.estimate),
					RecordVerdict,
				)
				if (outcome._tag === "Held") return unchecked("unfunded")
				const verdict = outcome._tag === "Decoded" ? outcome.value : undefined
				const usable =
					verdict !== undefined &&
					(verdict.decision === "verified"
						? verdict.fingerprint === current.record.fingerprint
						: verdict.record.fingerprint === current.record.fingerprint &&
							findingsErrors([verdict.record]).length === 0)
				if (!usable)
					return retried ? unchecked("verifier") : yield* step(current, depth, true, contradiction)
				if (verdict.decision === "verified") return { _tag: "Final", ...current } as const
				// A revised estimate alone is not material: it is Maple's, outside the skill's record.
				const next = {
					record: verdict.record,
					estimate:
						verdict.record.verdict === "needs_validation"
							? (verdictEstimate(verdict) ?? current.estimate)
							: null,
				}
				return isMaterial(current.record, verdict.record)
					? yield* step(
							next,
							Num.increment(depth),
							false,
							next.record.verdict === start.record.verdict ? contradiction : next,
						)
					: ({ _tag: "Final", ...next } as const)
			})
		return yield* step(start, 0, false)
	})

/** The state with a record as its verifiers left it: the finding, its estimate, its units' decisions. */
const settleRecord = (s: EngineState, { record, estimate }: Estimated): EngineState => ({
	...s,
	findings: new Map(s.findings).set(record.fingerprint, record),
	estimates: withEstimate(s.estimates, record.fingerprint, estimate),
	ledger: Arr.map(s.ledger, (unit) =>
		unit.result_fingerprints.includes(record.fingerprint)
			? { ...unit, decisions: { ...unit.decisions, [record.fingerprint]: record.verdict } }
			: unit,
	),
})

/** Phase 5; skipped by `quick`, whose Phase 3 verifier already did these checks. */
export const runRecordVerification = (engine: Engine) =>
	Effect.gen(function* () {
		if (engine.input.profile === "quick") return
		const s = yield* Ref.get(engine.state)
		const records = Arr.filter([...s.findings.values()], (record) => record.verdict !== "rejected").sort(
			(a, b) => (a.fingerprint < b.fingerprint ? -1 : 1),
		)
		yield* engine.event({
			_tag: "Phase",
			phase: "record-verification",
			detail: `${records.length} ${records.length === 1 ? "record" : "records"}`,
			total: records.length,
		})
		yield* Effect.forEach(
			records,
			(record, index) =>
				Effect.gen(function* () {
					const decided = { record, estimate: s.estimates.get(record.fingerprint) ?? null }
					const checked = yield* verifyRecord(engine, decided, index)
					if (checked._tag === "Final")
						return yield* engine.mutate((c) => [undefined, settleRecord(c, checked)])
					// One independent verifier already decided this record. Missing the second look leaves it
					// as decided, marked on its units, unless another verifier contradicted the verdict.
					const lead = disputedLead(decided, checked.disputed ?? decided)
					const kept = lead ?? decided
					yield* engine.mutate((c) => {
						const settled = settleRecord(c, kept)
						return [
							undefined,
							{ ...settled, ledger: markNotRechecked(settled.ledger, record.fingerprint) },
						]
					})
					yield* engine.gap(
						lead === undefined
							? `record ${record.fingerprint} kept as ${record.verdict} without its final re-check: ${NOT_RECHECKED[checked.reason]}`
							: `record ${record.fingerprint} kept as needs_validation, its verifiers disagreed: ${NOT_RECHECKED[checked.reason]}`,
					)
				}),
			{ concurrency: validationConcurrency(engine), discard: true },
		)
		yield* engine.persist
	})

/** Final records: decided findings plus unchanged prior rejections a hunter raised again, by fingerprint. */
const assembleFindings = (s: EngineState): ReadonlyArray<Finding> => {
	const raised = new Set(Arr.flatMap(s.ledger, (unit) => unit.result_fingerprints))
	const suppressed = Arr.filter(
		[...s.suppressed.values()],
		(record) => raised.has(record.fingerprint) && !s.findings.has(record.fingerprint),
	)
	return [...s.findings.values(), ...suppressed].sort((a, b) => (a.fingerprint < b.fingerprint ? -1 : 1))
}

/** Phase 4: the records, those that pass the upstream validator, and why the others do not. */
export const publishableFindings = (s: EngineState) => {
	const findings = assembleFindings(s)
	const valid = Arr.filter(findings, (record) => findingsErrors([record]).length === 0)
	const stored = findingsErrors(valid).length === 0 ? valid : []
	const estimates = new Map(
		Arr.flatMap(findings, (record) => {
			const estimate = s.estimates.get(record.fingerprint)
			return record.verdict === "needs_validation" && estimate !== undefined
				? [[record.fingerprint, estimate] as const]
				: []
		}),
	)
	return { findings, stored, estimates, errors: findingsErrors(findings) }
}

const saveCurrentFindings = (engine: Engine) =>
	Effect.gen(function* () {
		const state = yield* Ref.get(engine.state)
		const { stored, estimates } = publishableFindings(state)
		yield* engine.store.saveFindings(engine.input.runId, stored, estimates)
	})
