/**
 * Phase 1: the strict budget gate, reconnaissance, synthesis into `architecture.md` and the seeded
 * ledger, and the prior-run rules that turn earlier ledgers and findings into current work.
 */
import { Number as Num, Effect, Option, Ref, Array as Arr, Record as Rec } from "effect"
import { focusedReconPrompt, RECON_AGENTS, reconPrompt, synthesisPrompt } from "../prompts"
import { SynthesisResult } from "../results"
import type { CoverageUnit, Finding, Profile, Severity } from "../schema"
import { changedMatcher } from "./changes"
import {
	admitUnits,
	type LedgerUnit,
	present,
	proposalNote,
	reviewProposal,
	scoped,
	seedUnit,
} from "./ledger"
import type { FundingPlan } from "./ports"
import { type CarriedRecord, type Engine, type PriorRun, rereadPrompt, type TextAnswer } from "./state"

/** The calls the skill reserves before any reconnaissance agent may launch. */
export const minimumInvocations = (profile: Profile): number =>
	// 4 baseline reconnaissance + 1 synthesis + 1 hunter + the profile's mandatory critics + 1 verifier.
	Num.increment(Num.sum(Num.increment(Num.increment(4)), profile === "quick" ? 1 : 2))

const recordFiles = (record: Finding): ReadonlyArray<string> => [
	...new Set([...Arr.map(record.trace, (step) => step.file), ...Arr.map(record.evidence, (e) => e.file)]),
]

/**
 * The prior run with the target's open findings it does not hold: a run that stopped found them, or
 * ended before checking them again. Each joins the unit that already carries it or whose review
 * reached its files, so this run looks at it again. One no unit answers for is left out.
 */
export const withOpenFindings = (
	prior: PriorRun,
	open: ReadonlyArray<{ readonly record: Finding; readonly estimate: Severity | null }>,
): PriorRun => {
	const held = new Set(Arr.map(prior.findings, (record) => record.fingerprint))
	const missing = Arr.filter(open, ({ record }) => !held.has(record.fingerprint))
	const known = new Set([...held, ...Arr.map(missing, ({ record }) => record.fingerprint)])
	// A unit with work of its own left (never hunted, or a claim nobody checked) is hunted, not carried.
	const settled = (unit: CoverageUnit) =>
		unit.status !== "not_applicable" &&
		unit.status !== "out_of_scope" &&
		(unit.status === "covered" ||
			unit.status === "candidate" ||
			unit.carried_fingerprint !== undefined) &&
		Arr.every(unit.result_fingerprints, (fp) => known.has(fp))
	return Arr.reduce(missing, prior, (acc, { record, estimate }) => {
		const fp = record.fingerprint
		const reaches = changedMatcher(recordFiles(record))
		const home = Arr.findFirstIndex(
			acc.ledger,
			(unit) =>
				settled(unit) && (unit.carried_fingerprint === fp || unit.result_fingerprints.includes(fp)),
		).pipe(
			Option.orElse(() =>
				Arr.findFirstIndex(
					acc.ledger,
					(unit) => settled(unit) && reaches([...unit.starting_paths, ...unit.reviewed_paths]),
				),
			),
		)
		if (Option.isNone(home)) return acc
		return {
			...acc,
			findings: [...acc.findings, record],
			estimates:
				estimate === null ? (acc.estimates ?? new Map()) : new Map(acc.estimates).set(fp, estimate),
			ledger: Arr.map(acc.ledger, (unit, index) =>
				index === home.value
					? { ...unit, result_fingerprints: Arr.dedupe([...unit.result_fingerprints, fp]) }
					: unit,
			),
		}
	})
}

interface PriorPlan {
	readonly units: ReadonlyArray<LedgerUnit>
	readonly carried: ReadonlyArray<CarriedRecord>
	readonly suppressed: ReadonlyMap<string, Finding>
	readonly summary: string
}

/**
 * The skill's prior-run input rules. Unchanged confirmed and needs_validation records are carried
 * to a current planned unit for re-verification; changed ones make the unit revalidation work;
 * deferred, blocked and out-of-scope units become current work; an unchanged rejection suppresses
 * only its own claim.
 */
export const planFromPrior = (
	prior: PriorRun,
	changed: (paths: ReadonlyArray<string>) => boolean,
): PriorPlan => {
	const byFingerprint = new Map(Arr.map(prior.findings, (record) => [record.fingerprint, record]))
	const carried: Array<CarriedRecord> = []
	const units = Arr.map(prior.ledger, (unit): LedgerUnit => {
		if (unit.status === "not_applicable") return unit
		const linked = Arr.flatMap(unit.result_fingerprints, (fp) => {
			const record = byFingerprint.get(fp)
			return record === undefined ? [] : [record]
		})
		const unitChanged = changed([...unit.starting_paths, ...unit.reviewed_paths])
		// Every open record the unit links is carried together, or none is: a unit is either re-verified
		// (all its records unchanged) or re-hunted (any of them changed), never half of each.
		const open = Arr.filter(linked, (record) => record.verdict !== "rejected")
		const strongest = Option.getOrElse(
			Arr.findFirst(open, (record) => record.verdict === "confirmed"),
			() => open[0],
		)
		if (strongest !== undefined) {
			const confirmed = strongest.verdict === "confirmed"
			if (Arr.some(open, (record) => changed(recordFiles(record)))) {
				return replan(unit, confirmed ? "prior_confirmed_changed_source" : "prior_needs_validation")
			}
			carried.push(...Arr.map(open, (record) => ({ record, coverageId: unit.coverage_id })))
			return replan(
				unit,
				confirmed ? "prior_confirmed_same_source" : "prior_needs_validation",
				strongest.fingerprint,
			)
		}
		const status: CoverageUnit["prior_status"] =
			unit.status === "deferred" ||
			unit.status === "planned" ||
			unit.status === "in_progress" ||
			// A lead that never got an independent verdict is open work, not coverage.
			(unit.status === "candidate" &&
				Arr.some(unit.result_fingerprints, (fp) => !byFingerprint.has(fp)))
				? "prior_deferred"
				: unit.status === "blocked"
					? "prior_blocked"
					: unit.status === "out_of_scope"
						? "prior_out_of_scope"
						: unit.status === "candidate" &&
							  Arr.some(linked, (record) => record.verdict === "rejected") &&
							  unitChanged
							? "prior_rejected_claim_changed"
							: unitChanged
								? "prior_covered_changed_source"
								: "prior_covered_same_source"
		return replan(unit, status)
	})
	const suppressed = new Map(
		Arr.map(
			Arr.filter(
				prior.findings,
				(record) => record.verdict === "rejected" && !changed(recordFiles(record)),
			),
			(record) => [record.fingerprint, record] as const,
		),
	)
	const counts = Arr.reduce<LedgerUnit, Record<string, number>>(units, {}, (acc, unit) => {
		acc[unit.prior_status] = Num.increment(acc[unit.prior_status] ?? 0)
		return acc
	})
	const summary = `Prior run ${prior.runId} at ${prior.sourceRef}: ${prior.ledger.length} units (${Arr.join(
		Arr.map(Rec.toEntries(counts), ([status, n]) => `${n} ${status}`),
		", ",
	)}), ${carried.length} records carried for re-verification, ${suppressed.size} unchanged rejected claims suppressed. Prior units stay visible as current work; none counts as covered in this run.`
	return { units, carried, suppressed, summary }
}

/** A prior unit as current, unassigned work with its archive kept. */
const replan = (
	unit: CoverageUnit,
	priorStatus: CoverageUnit["prior_status"],
	carriedFingerprint?: string,
): LedgerUnit => {
	// The prior run's bookkeeping does not carry over: a stale `carried_fingerprint` would keep a
	// changed unit from being hunted, and stale decisions would describe another run.
	const {
		carried_fingerprint: _carried,
		decisions: _decisions,
		failed_attempts: _failed,
		resolved_prior_leads: _resolved,
		...rest
	} = unit
	const base: LedgerUnit = {
		...rest,
		prior_status: priorStatus,
		status: "planned",
		agent_id: null,
		reviewed_paths: [],
		local_checks: [],
		result_fingerprints: [],
		unresolved: [],
	}
	return carriedFingerprint === undefined ? base : { ...base, carried_fingerprint: carriedFingerprint }
}

/** Runs Phase 1. Returns false when the run cannot go on (budget gate or synthesis failure). */
export const runReconnaissance = Effect.fn("SecurityAudit.reconnaissance")(function* (engine: Engine) {
	const { input } = engine
	if (input.budget !== null && input.budget < minimumInvocations(input.profile)) {
		yield* engine.fail("budget_cannot_fund_reconnaissance_and_reserves")
		return false
	}
	const prior =
		input.prior === null
			? undefined
			: planFromPrior(input.prior, (paths) => input.changedSincePrior(paths))
	yield* engine.event({
		_tag: "Phase",
		phase: "reconnaissance",
		detail: prior?.summary ?? "No prior ledger exists.",
	})

	// After the baseline, one more reconnaissance agent must leave a hunter, critics and a verifier funded.
	const funded = Effect.map(
		engine.remaining,
		(left) => Num.decrement(left) >= Num.subtract(minimumInvocations(input.profile), 4),
	)
	/** The least that makes reconnaissance worth paying for: a plan, a hunter, critics and a verdict. */
	const keep: FundingPlan = {
		synthesis: 1,
		hunter: 1,
		critic: input.profile === "quick" ? 1 : 2,
		"candidate-verifier": 1,
	}
	/**
	 * One retry for an agent that answered without reading the repository; a second such answer
	 * is a disclosed gap. The facts, or undefined.
	 */
	const facts = (id: string, prompt: string, first: TextAnswer) =>
		Effect.gen(function* () {
			if (first._tag === "Answered") return first.text
			if (first._tag === "None" || first._tag === "Held") return undefined
			if (!(yield* funded)) {
				yield* engine.gap(`${id} answered without reading the repository and no retry was funded`)
				return undefined
			}
			const retry = yield* engine.invokeText("recon", `${id}-r1`, rereadPrompt(prompt), keep)
			if (retry._tag === "Unread")
				yield* engine.gap(`${id} answered twice without reading the repository`)
			return retry._tag === "Answered" ? retry.text : undefined
		})

	const answers = yield* Effect.forEach(
		RECON_AGENTS,
		(agent) =>
			Effect.gen(function* () {
				const id = `recon-${agent}`
				const prompt = reconPrompt(agent, input.target, engine.context(id))
				return { agent, id, prompt, answer: yield* engine.invokeText("recon", id, prompt, keep) }
			}),
		{ concurrency: 4 },
	)
	if (Arr.every(answers, ({ answer }) => answer._tag === "Held")) {
		yield* engine.fail("budget_cannot_fund_reconnaissance_and_reserves")
		return false
	}
	// Retries after all four answered, sequential under a finite budget, so which one is funded
	// does not depend on completion order.
	const baseline = yield* Effect.forEach(
		answers,
		({ agent, id, prompt, answer }) =>
			Effect.map(facts(id, prompt, answer), (text) => ({ agent, facts: text })),
		{ concurrency: input.budget === null ? 4 : 1 },
	)
	const focused = yield* Effect.forEach(
		input.focusedRecon ?? [],
		(area, index) =>
			Effect.gen(function* () {
				// Each focused agent passes the gate again: a hunter, critics and a verifier stay reserved.
				if (!(yield* funded)) {
					yield* engine.gap(`focused reconnaissance for ${area.subsystem} not funded by the budget`)
					return { agent: `focused ${area.subsystem}`, facts: undefined }
				}
				const id = `recon-focus-${Num.increment(index)}`
				const prompt = focusedReconPrompt(area.subsystem, area.paths, engine.context(id))
				const answer = yield* engine.invokeText("recon", id, prompt, keep)
				return { agent: `focused ${area.subsystem}`, facts: yield* facts(id, prompt, answer) }
			}),
		// Sequential under a finite budget: which focused agent passes the gate must not depend on
		// completion order, or a replay would spend differently.
		{ concurrency: input.budget === null ? (input.concurrency ?? 4) : 1 },
	)
	const reconResults = Arr.flatMap([...baseline, ...focused], ({ agent, facts }) =>
		facts === undefined ? [] : [{ agent, facts }],
	)
	const missing = Arr.map(
		Arr.filter([...baseline, ...focused], (r) => r.facts === undefined),
		(r) => r.agent,
	)
	if (missing.length > 0)
		yield* engine.gap(`reconnaissance returned nothing for: ${Arr.join(missing, ", ")}`)

	const synthesisInput = {
		target: input.target,
		profile: input.profile,
		scopePaths: input.scopePaths,
		reconResults,
		priorSummary: prior?.summary ?? "No prior ledger exists for this repository.",
	}
	const synthesize = (id: string, attempt: "first" | "retry") =>
		engine.invoke(
			"synthesis",
			id,
			synthesisPrompt(synthesisInput, engine.context(id), attempt),
			SynthesisResult,
			{ ...keep, synthesis: 0 },
		)
	const first = yield* synthesize("synthesis-1", "first")
	const outcome = first._tag === "None" ? yield* synthesize("synthesis-2", "retry") : first
	if (outcome._tag !== "Decoded") {
		yield* engine.fail(
			outcome._tag === "Held"
				? "budget_cannot_fund_reconnaissance_and_reserves"
				: "reconnaissance_synthesis_failed",
		)
		return false
	}
	const synthesis = outcome.value

	const priorStatus = input.prior === null ? "none" : "new"
	const reviews = Arr.map(synthesis.units, (seed) => ({ seed, review: reviewProposal(seed) }))
	const notes = Arr.flatMap(reviews, ({ seed, review }) => present(proposalNote(seed, review)))
	const reviewRefused = Arr.filter(reviews, ({ review }) => review._tag === "Refused").length
	const seeds = Arr.flatMap(reviews, ({ seed, review }) =>
		review._tag === "Admissible"
			? [
					seedUnit(review.unit, {
						scope: input.scopePaths,
						priorStatus,
						...Option.match(Option.fromUndefinedOr(seed.priority), {
							onNone: () => undefined,
							onSome: (priority) => ({ priority }),
						}),
					}),
				]
			: [],
	)
	// Prior units first: their identity is the stable one across runs. They pass the same scope check.
	const priorUnits = Arr.map(prior?.units ?? [], (unit) => scoped(unit, input.scopePaths))
	const inScopeIds = new Set(
		Arr.map(
			Arr.filter(priorUnits, (u) => u.status !== "out_of_scope"),
			(u) => u.coverage_id,
		),
	)
	const carried = Arr.filter(prior?.carried ?? [], (c) => inScopeIds.has(c.coverageId))
	// A seed the prior ledger already holds is that same unit (same canonical refs), not a refusal.
	const priorIds = new Set(Arr.map(priorUnits, (u) => u.coverage_id))
	const admitted = admitUnits(
		admitUnits([], priorUnits).ledger,
		Arr.filter(seeds, (seed) => !priorIds.has(seed.coverage_id)),
	)
	const ledgerRefused = Arr.map(admitted.refused, (r) => `refused: ${r.coverage_id}: ${r.reason}`)
	yield* Effect.forEach(
		[...notes, ...ledgerRefused],
		(message) => engine.event({ _tag: "Note", message: `seed unit ${message}` }),
		{ discard: true },
	)
	const refusedCount = Num.sum(reviewRefused, ledgerRefused.length)
	yield* Effect.annotateCurrentSpan({
		"maple.security_audit.proposed_units": synthesis.units.length,
		"maple.security_audit.refused_units": refusedCount,
	})
	if (refusedCount > 0)
		yield* engine.gap(
			`synthesis proposed ${refusedCount} of ${synthesis.units.length} units the ledger refused`,
		)
	yield* engine.mutate((s) => [
		undefined,
		{
			...s,
			ledger: admitted.ledger,
			architectureMd: synthesis.architecture_md,
			carried,
			suppressed: prior?.suppressed ?? new Map(),
		},
	])
	yield* engine.persist
	yield* engine.store.saveArchitecture(input.runId, synthesis.architecture_md)
	const seeded = yield* Ref.get(engine.state)
	yield* engine.event({
		_tag: "Phase",
		phase: "ledger-seeded",
		detail: `${seeded.ledger.length} units, ${Arr.filter(seeded.ledger, (u) => u.status === "planned").length} planned`,
	})
	return true
})
