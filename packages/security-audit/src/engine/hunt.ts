/**
 * Phase 2: coverage-led hunting waves and coverage critics. Critics and validation are reserved
 * before any hunter launches; a `deep` run repeats waves until a post-wave critic and a separate
 * final-clean critic both accept no work.
 */
import {
	Number as Num,
	Effect,
	Option,
	Ref,
	Schema,
	Array as Arr,
	Record as Rec,
	String as Str,
} from "effect"
import { criticPrompt, hunterPrompt, refusedBlockRefsRepair } from "../prompts"
import { type Candidate, candidateErrors, CriticResult, HunterResult } from "../results"
import { ledgerErrors } from "../validators"
import {
	admitUnits,
	applyUnitResult,
	assign,
	defer,
	HUNTER_UNUSABLE,
	huntable,
	type LedgerUnit,
	present,
	proposalNote,
	reopen,
	revert,
	reviewProposal,
	seedUnit,
} from "./ledger"
import { fundingPlan } from "./claims"
import type { AuditStoreError } from "./ports"
import type { EngineState, Engine, RepairReview } from "./state"
import { validateReadyClaims } from "./validate"

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))
/** Each save rewrites the whole ledger, so a wave of hundreds of hunters does not save after each. */
const SAVES_PER_WAVE = 10

const BUDGET_DEFER = "budget_cannot_reserve_critics_and_validation"
/** A unit whose hunters returned unusable results this many times is deferred, not retried forever. */
const MAX_UNIT_FAILURES = 2
const PEER_LIMIT = 300
const counted = (count: number, noun: string) => `${count} ${noun}${count === 1 ? "" : "s"}`
/** Critics in a row that only narrow covered units before the skill calls the coverage converged. */
const CONVERGED_AFTER = 2

/**
 * Verifier calls the fingerprints already found will need, or 30% of the balance when larger. A
 * fingerprint is one verifier however many units carry or raise it.
 */
const validationReserve = (s: EngineState, perCandidate: number, balance: number): number => {
	const fingerprints = new Set(
		Arr.filter(
			[...s.candidates.keys(), ...Arr.map(s.carried, (c) => c.record.fingerprint)],
			(fingerprint) => !s.decidedAt.has(fingerprint),
		),
	)
	return Num.ReducerMax.combine(
		Num.multiply(fingerprints.size, perCandidate),
		Math.ceil(Num.multiply(balance, 0.3)),
	)
}

const groupUnits = (
	units: ReadonlyArray<LedgerUnit>,
	size: number,
): ReadonlyArray<ReadonlyArray<LedgerUnit>> => {
	const bySubsystem = Arr.reduce(units, new Map<string, ReadonlyArray<LedgerUnit>>(), (acc, unit) => {
		const key = `${unit.subsystem}\u0000${unit.boundary}`
		return new Map(acc).set(key, [...(acc.get(key) ?? []), unit])
	})
	return Arr.flatMap([...bySubsystem.values()], (group) =>
		Array.from({ length: Math.ceil(Num.divideUnsafe(group.length, size)) }, (_, i) =>
			group.slice(Num.multiply(i, size), Num.multiply(Num.increment(i), size)),
		),
	)
}

const filesOf = (claim: {
	readonly trace: ReadonlyArray<{ readonly file: string }>
	readonly evidence: ReadonlyArray<{ readonly file: string }>
}) => new Set([...Arr.map(claim.trace, (t) => t.file), ...Arr.map(claim.evidence, (e) => e.file)])

/**
 * An unchanged prior rejection suppresses only its own claim: the same fingerprint over the same
 * files. A trace that reaches new files is new evidence and goes to validation.
 */
const isSuppressed = (s: EngineState, candidate: Candidate): boolean => {
	const prior = s.suppressed.get(candidate.fingerprint)
	if (prior === undefined) return false
	const priorFiles = filesOf(prior)
	return Arr.every([...filesOf(candidate)], (file) => priorFiles.has(file))
}

/**
 * A claim no unit names is still a claim someone paid for: it joins the unit whose review reached its
 * files, else the hunter's first, instead of being dropped while that unit counts as covered. A
 * blocked unit takes one only when every unit is blocked.
 */
const linkOrphans = (result: HunterResult): HunterResult => {
	const listed = new Set(Arr.flatMap(result.units, (unit) => unit.candidate_fingerprints))
	const orphans = Arr.filter(
		result.candidates,
		(candidate) => !listed.has(candidate.fingerprint) && candidateErrors(candidate).length === 0,
	)
	return Arr.reduce(orphans, result, (acc, candidate) => {
		const files = filesOf(candidate)
		const reached = (unit: HunterResult["units"][number]) =>
			Arr.some(unit.reviewed_paths, (path) => files.has(path))
		const home = Arr.findFirstIndex(
			acc.units,
			(unit) => unit.disposition !== "blocked" && reached(unit),
		).pipe(
			Option.orElse(() => Arr.findFirstIndex(acc.units, (unit) => unit.disposition !== "blocked")),
			Option.orElse(() => Arr.findFirstIndex(acc.units, reached)),
			Option.getOrElse(() => 0),
		)
		return {
			...acc,
			units: Arr.map(acc.units, (unit, index) =>
				index === home
					? {
							...unit,
							disposition: "candidate" as const,
							candidate_fingerprints: Arr.dedupe([
								...unit.candidate_fingerprints,
								candidate.fingerprint,
							]),
						}
					: unit,
			),
		}
	})
}

/** Applies one hunter result to the units it owned; anything it got wrong goes back to `planned`. */
const applyHunterResult = (
	s: EngineState,
	owned: ReadonlyArray<string>,
	agentId: string,
	answer: HunterResult | undefined,
): EngineState => {
	const ids = new Set(owned)
	if (answer === undefined) return { ...s, ledger: revert(s.ledger, ids, MAX_UNIT_FAILURES) }
	const result = linkOrphans(answer)
	const reported = Arr.map(result.units, (unit) => unit.coverage_id)
	if (
		reported.length !== ids.size ||
		!Arr.every(reported, (id) => ids.has(id)) ||
		new Set(reported).size !== reported.length
	) {
		return { ...s, ledger: revert(s.ledger, ids, MAX_UNIT_FAILURES) }
	}
	const listed = new Set(Arr.flatMap(result.units, (unit) => unit.candidate_fingerprints))
	const valid = Arr.filter(
		result.candidates,
		(candidate) => listed.has(candidate.fingerprint) && candidateErrors(candidate).length === 0,
	)
	const known = new Set([...Arr.map(valid, (c) => c.fingerprint), ...s.suppressed.keys()])
	// A `local` check is evidence only through a file the parent promoted for this agent.
	const promoted = s.promoted.get(agentId) ?? new Set<string>()
	const good = Arr.filter(
		result.units,
		(unit) =>
			unit.checks.length > 0 &&
			Arr.every(
				unit.checks,
				(check) =>
					check.agent_id === agentId &&
					(check.method === "source"
						? check.artifact === null
						: check.artifact !== null && promoted.has(check.artifact)),
			) &&
			Arr.every(unit.candidate_fingerprints, (fp) => known.has(fp)),
	)
	const applied = Arr.reduce(good, { ledger: s.ledger, ok: [] as ReadonlyArray<string> }, (acc, unit) => {
		const next = applyUnitResult(acc.ledger, unit, agentId)
		return ledgerErrors(next).length === 0 ? { ledger: next, ok: [...acc.ok, unit.coverage_id] } : acc
	})
	const ok = new Set(applied.ok)
	const failed = new Set(Arr.filter(owned, (id) => !ok.has(id)))
	const ledger = Arr.map(revert(applied.ledger, failed, MAX_UNIT_FAILURES), (unit) =>
		ok.has(unit.coverage_id) && result.hardening.length > 0
			? { ...unit, hardening: [...(unit.hardening ?? []), ...result.hardening] }
			: unit,
	)
	// Only units that were applied link a candidate; a reverted unit's claims wait for its re-hunt.
	const appliedUnits = Arr.filter(result.units, (unit) => ok.has(unit.coverage_id))
	const linked = new Set(Arr.flatMap(appliedUnits, (unit) => unit.candidate_fingerprints))
	const candidates = Arr.reduce(
		Arr.filter(valid, (c) => linked.has(c.fingerprint) && !isSuppressed(s, c)),
		s.candidates,
		(acc, candidate) =>
			new Map(acc).set(candidate.fingerprint, [
				...(acc.get(candidate.fingerprint) ?? []),
				{ candidate, agentId },
			]),
	)
	// A blocked unit that took a claim now waits for a verdict; what blocked its review stays disclosed.
	const blocked = new Set(
		Arr.map(
			Arr.filter(answer.units, (unit) => unit.disposition === "blocked"),
			(unit) => unit.coverage_id,
		),
	)
	const partly = Arr.map(
		Arr.filter(appliedUnits, (unit) => unit.disposition === "candidate" && blocked.has(unit.coverage_id)),
		(unit) => `unit ${unit.coverage_id} reviewed only in part: ${Arr.join(unit.unresolved, "; ")}`,
	)
	return {
		...s,
		ledger,
		candidates,
		uncovered: [...s.uncovered, ...result.uncovered],
		gaps: Arr.dedupe([...s.gaps, ...partly]),
	}
}

const runHunter = (
	engine: Engine,
	units: ReadonlyArray<LedgerUnit>,
	agentId: string,
	peers: ReadonlyArray<LedgerUnit>,
	hunting: number,
) =>
	Effect.gen(function* () {
		const s = yield* Ref.get(engine.state)
		const carriedExclusions = Arr.flatMap(s.carried, ({ record }) =>
			record.verdict === "confirmed"
				? [{ fingerprint: record.fingerprint, title: record.title, root_cause: record.root_cause }]
				: [],
		)
		const prompt = hunterPrompt(
			{
				architectureMd: s.architectureMd,
				units,
				carriedExclusions,
				peers: Arr.map(peers.slice(0, PEER_LIMIT), (unit) => ({
					peer_coverage_id: unit.coverage_id,
					attack_class: unit.attack_class,
					starting_paths: unit.starting_paths,
				})),
				repoTree: engine.input.repoTree,
				scratchPath: `agents/${agentId}/scratch/`,
				artifactsPath: `agents/${agentId}/artifacts/`,
				promotionAllowlist: "declared per check",
			},
			engine.context(agentId),
		)
		const outcome = yield* engine.invokeRescuing(
			"hunter",
			agentId,
			prompt,
			HunterResult,
			// The hunters beside it raise claims too, and both critics are still to come.
			fundingPlan(engine.input, s, {
				hunters: hunting,
				critics: engine.input.profile === "quick" ? 1 : 2,
			}),
		)
		const owned = Arr.map(units, (unit) => unit.coverage_id)
		yield* engine.mutate((current) => [
			undefined,
			outcome._tag === "Held"
				? { ...current, ledger: defer(current.ledger, new Set(owned), BUDGET_DEFER) }
				: applyHunterResult(
						current,
						owned,
						agentId,
						outcome._tag === "Decoded" ? outcome.value : undefined,
					),
		])
		return outcome._tag === "Held"
	})

/**
 * A critic repair turn for proposals naming an unknown attack-class block. It runs only on spare
 * budget: never for a gap critic (it defers what it accepts), and never at the cost of the
 * final-clean critic or the validation reserve. It is kept only when it plans no less work, as
 * `runCritic` would apply it to the same ledger.
 */
const unknownBlocksReview = (
	engine: Engine,
	kind: "post-wave" | "final-clean" | "gap",
	accepted: (result: CriticResult) => number,
): RepairReview<CriticResult> => ({
	objection: (result) => {
		const refs = Arr.dedupe(
			Arr.flatMap(result.missing_units, (unit) => {
				const review = reviewProposal(unit)
				return review._tag === "Refused" ? review.unknownRefs : []
			}),
		)
		return refs.length === 0 ? undefined : refusedBlockRefsRepair(refs)
	},
	affordable: Effect.gen(function* () {
		if (kind === "gap") return false
		if (engine.input.budget === null) return true
		const quick = engine.input.profile === "quick"
		const left = yield* engine.remaining
		const finalCritic = kind === "post-wave" && !quick ? 1 : 0
		const state = yield* Ref.get(engine.state)
		const reserve = validationReserve(state, quick ? 1 : 2, Num.subtract(left, finalCritic))
		return Num.subtract(Num.subtract(left, finalCritic), reserve) >= 1
	}),
	score: accepted,
})

/** The critic's short name for the ledger unit at `index`; `reassign_ids` answers with it. */
const criticAlias = (index: number) => `U${Num.increment(index)}`

/** Defaults a new unit starts with: the critic reads their absence the same way. */
const CRITIC_DEFAULTS = new Map<string, unknown>([
	["prior_status", "none"],
	["wave", 1],
	["attempts", 0],
])

const informative = (value: unknown, key: string) =>
	value !== null &&
	value !== undefined &&
	!(Arr.isArray(value) && value.length === 0) &&
	CRITIC_DEFAULTS.get(key) !== value

/**
 * A compact ledger for the critic: every unit and block map, without check prose, owners,
 * scheduling bookkeeping (`priority`, `failed_attempts`) or empty fields. `coverage_id` is its canonical refs encoded, so a short alias
 * stands in for it. A 150-unit ledger was 113k tokens with all of it.
 */
export const criticLedger = (ledger: ReadonlyArray<LedgerUnit>) =>
	Arr.map(ledger, (unit, index) =>
		Rec.filter(
			{
				id: criticAlias(index),
				status: unit.status,
				canonical_refs: unit.canonical_refs,
				surface: unit.surface,
				boundary: unit.boundary,
				subsystem: unit.subsystem,
				attack_class: unit.attack_class,
				lifecycle: unit.lifecycle,
				starting_paths: unit.starting_paths,
				ordinary_attack_class_block: unit.ordinary_attack_class_block,
				selected_companion_blocks: unit.selected_companion_blocks,
				excluded_blocks: unit.excluded_blocks,
				prior_status: unit.prior_status,
				wave: unit.wave,
				reviewed_paths: unit.reviewed_paths,
				checks: Arr.map(unit.local_checks, (check) => check.invariant),
				result_fingerprints: unit.result_fingerprints,
				carried_fingerprint: unit.carried_fingerprint,
				resolved_prior_leads: unit.resolved_prior_leads,
				not_rechecked: unit.not_rechecked,
				decisions: unit.decisions,
				unresolved: unit.unresolved,
				attempts: unit.attempts.length,
			} satisfies Record<string, unknown>,
			informative,
		),
	)

/** A critic's `reassign_ids` as coverage IDs: its aliases, or a full coverage ID it quoted. */
const resolveCriticIds = (ledger: ReadonlyArray<LedgerUnit>, ids: ReadonlyArray<string>) =>
	Arr.map(ids, (id) => {
		const match = /^U(\d+)$/u.exec(id)
		const unit = match === null ? undefined : ledger[Num.decrement(Number(match[1]))]
		return unit === undefined ? id : unit.coverage_id
	})

/**
 * What a critic's answer does to a ledger: the units it plans (new or reassigned), the ledger
 * after it, and the proposals the ledger refused. Pure, so a repair turn is scored by the same rules.
 */
const planCritic = (
	engine: Engine,
	current: EngineState,
	result: CriticResult,
	agentId: string,
	deferReason: string | undefined,
) => {
	// Aliases name units of the ledger the critic was shown.
	const reassignIds = resolveCriticIds(current.ledger, result.reassign_ids)
	const reviews = Arr.map(result.missing_units, (unit) => reviewProposal(unit))
	const priorStatus = engine.input.prior === null ? "none" : "new"
	const proposals = Arr.flatMap(reviews, (review) => (review._tag === "Admissible" ? [review.unit] : []))
	// A proposal the ledger already holds is that unit (same canonical refs): neither new nor refused.
	const seeded = Arr.filter(
		Arr.map(proposals, (unit) => seedUnit(unit, { scope: engine.input.scopePaths, priorStatus })),
		(unit) => !Arr.some(current.ledger, (existing) => existing.coverage_id === unit.coverage_id),
	)
	const admitted = admitUnits(current.ledger, seeded)
	const newIds = new Set(
		Arr.map(
			Arr.filter(
				admitted.ledger,
				(u) => !Arr.some(current.ledger, (c) => c.coverage_id === u.coverage_id),
			),
			(u) => u.coverage_id,
		),
	)
	const reassign = new Set(
		Arr.filter(reassignIds, (id) =>
			Arr.some(
				current.ledger,
				(u) =>
					u.coverage_id === id &&
					(u.status === "blocked" || u.status === "covered" || u.status === "candidate"),
			),
		),
	)
	// The critic's own reason, by whichever name it used; the skill archives it with the attempt.
	const reasons = Arr.reduce(result.reassign_ids, new Map<string, string>(), (acc, raw, index) => {
		const reason = Str.trim(result.reassign_reasons[raw] ?? "")
		const id = reassignIds[index]
		return reason === "" || id === undefined ? acc : new Map(acc).set(id, reason)
	})
	const reopened = reopen(
		admitted.ledger,
		reassign,
		(id) => reasons.get(id) ?? `coverage critic ${agentId} reassigned this unit`,
	)
	const resolved = new Set(result.resolved_prior_leads)
	// A carried unit links its prior record through `carried_fingerprint`; earlier critics' marks stay.
	const marked = Arr.map(reopened, (unit) => {
		const linked =
			unit.carried_fingerprint === undefined
				? unit.result_fingerprints
				: [...unit.result_fingerprints, unit.carried_fingerprint]
		const leads = Arr.filter(linked, (fp) => resolved.has(fp))
		return leads.length === 0
			? unit
			: {
					...unit,
					resolved_prior_leads: [...new Set([...(unit.resolved_prior_leads ?? []), ...leads])],
				}
	})
	const planned = new Set(
		Arr.filter([...newIds, ...reassign], (id) =>
			Option.exists(
				Arr.findFirst(marked, (u) => u.coverage_id === id),
				(u) => u.status === "planned",
			),
		),
	)
	// Work on an attack class and boundary no covered unit holds yet; the rest only narrows coverage.
	const held = new Set(
		Arr.map(
			Arr.filter(current.ledger, (u) => u.status === "covered"),
			coverageClass,
		),
	)
	const novel = Arr.filter(
		marked,
		(u) => planned.has(u.coverage_id) && (reassign.has(u.coverage_id) || !held.has(coverageClass(u))),
	).length
	const ledger = deferReason === undefined ? marked : defer(marked, planned, deferReason)
	const ledgerRefused = Arr.map(admitted.refused, (r) => `refused: ${r.coverage_id}: ${r.reason}`)
	return { accepted: planned.size, novel, ledgerRefused, ledger }
}

/** The attack class and boundary a unit covers, as the skill's convergence rule compares them. */
const coverageClass = (unit: LedgerUnit): string =>
	`${unit.canonical_refs.attack_class}\u0000${unit.canonical_refs.boundary}`

/** `Applied` with the work the critic planned; `Held` when its money is kept for validation. */
type CriticOutcome =
	| { readonly _tag: "Applied"; readonly accepted: number; readonly novel: number }
	| { readonly _tag: "Held" }
	| { readonly _tag: "Unavailable" }

/**
 * Runs one critic and applies what it accepts.
 * With `deferAccepted` (quick profile, or a budget that cannot fund another wave) accepted work is
 * recorded as deferred with `deferReason` instead of queued.
 */
const runCritic = (
	engine: Engine,
	kind: "post-wave" | "final-clean" | "gap",
	wave: number,
	deferReason: string | undefined,
) =>
	Effect.gen(function* (): Effect.fn.Return<CriticOutcome, AuditStoreError> {
		const s = yield* Ref.get(engine.state)
		// A gap critic is the retained final-clean critic recording what the run cannot fund: its own id.
		const agentId = `critic-w${wave}-${kind === "post-wave" ? "post" : kind === "gap" ? "gap" : "final"}`
		const prompt = criticPrompt(
			{
				kind: kind === "post-wave" ? "post-wave" : "final-clean",
				architectureMd: s.architectureMd,
				repoTree: engine.input.repoTree,
				ledger: criticLedger(s.ledger),
				// Sorted, not hunter-completion order, so a replay sends the critic the same prompt.
				candidateStates: Arr.map([...s.candidates.keys()].sort(), (fingerprint) => ({
					fingerprint,
					state: "candidate",
				})),
				priorGapSummary:
					engine.input.prior === null
						? "No prior ledger exists."
						: `Prior run ${engine.input.prior.runId}.`,
				hunterUncovered: Arr.map(
					Arr.map(s.uncovered, (surface) => ({ surface, key: encodeJson(surface) })).sort((a, b) =>
						a.key < b.key ? -1 : a.key > b.key ? 1 : 0,
					),
					({ surface }) => surface,
				),
			},
			engine.context(agentId),
		)
		// One repair turn before the run loses its planning: a critic's JSON is long and easy to break,
		// and its block references easy to invent.
		const answer = yield* engine.invokeRepairing(
			"critic",
			agentId,
			prompt,
			CriticResult,
			fundingPlan(engine.input, s, {
				hunters: 0,
				critics: kind === "post-wave" && engine.input.profile !== "quick" ? 1 : 0,
			}),
			unknownBlocksReview(
				engine,
				kind,
				(proposed) => planCritic(engine, s, proposed, agentId, deferReason).accepted,
			),
		)
		if (answer._tag === "Held") return { _tag: "Held" }
		if (answer._tag !== "Decoded") return { _tag: "Unavailable" }
		const result = answer.value
		const reviews = Arr.map(result.missing_units, (unit) => ({ unit, review: reviewProposal(unit) }))
		const notes = Arr.flatMap(reviews, ({ unit, review }) => present(proposalNote(unit, review)))
		const reviewRefused = Arr.filter(reviews, ({ review }) => review._tag === "Refused").length
		const outcome = yield* engine.mutate((current) => {
			const plan = planCritic(engine, current, result, agentId, deferReason)
			return [
				{ accepted: plan.accepted, novel: plan.novel, ledgerRefused: plan.ledgerRefused },
				{ ...current, ledger: plan.ledger, uncovered: [] },
			]
		})
		yield* engine.persist
		// A proposal the ledger cannot take is disclosed coverage, never silently dropped: one note per unit.
		yield* Effect.forEach(
			[...notes, ...outcome.ledgerRefused],
			(message) => engine.event({ _tag: "Note", message: `critic unit ${message}` }),
			{ discard: true },
		)
		const refusedCount = Num.sum(reviewRefused, outcome.ledgerRefused.length)
		yield* Effect.annotateCurrentSpan({
			"maple.security_audit.proposed_units": result.missing_units.length,
			"maple.security_audit.accepted_units": outcome.accepted,
			"maple.security_audit.novel_units": outcome.novel,
			"maple.security_audit.refused_units": refusedCount,
		})
		if (refusedCount > 0)
			yield* engine.gap(
				`${agentId} proposed ${refusedCount} of ${result.missing_units.length} units the ledger refused`,
			)
		return { _tag: "Applied", accepted: outcome.accepted, novel: outcome.novel }
	}).pipe(
		Effect.withSpan("SecurityAudit.critic", {
			attributes: { "maple.security_audit.critic_kind": kind, "maple.security_audit.wave": wave },
		}),
	)

/** Phase 2 to completion: waves, post-wave critics, and the final-clean critic. */
export const runHunting = (engine: Engine) =>
	Effect.gen(function* () {
		const { input } = engine
		const quick = input.profile === "quick"
		const perCandidate = quick ? 1 : 2
		const maxWaves = quick ? 1 : (input.maxWaves ?? 6)
		const size = input.unitsPerHunter ?? (input.profile === "deep" ? 1 : 3)
		const finalCriticReserve = quick ? 0 : 1

		const settleCritics = (critics: EngineState["critics"]) =>
			Ref.update(engine.state, (s) => ({ ...s, critics }))

		const deferQueued = (reason: string, disclose = true) =>
			Effect.gen(function* () {
				const s = yield* Ref.get(engine.state)
				const ids = new Set(Arr.map(huntable(s.ledger), (unit) => unit.coverage_id))
				if (ids.size === 0) return
				yield* engine.mutate((c) => [undefined, { ...c, ledger: defer(c.ledger, ids, reason) }])
				if (disclose) yield* engine.gap(reason)
			})

		/**
		 * Defers what the run cannot fund and, when the final-clean critic is still unspent and its
		 * reserve is not the validation reserve, spends it to record the gap.
		 */
		const recordGap = (wave: number, reason: string, finalSpent: boolean) =>
			Effect.gen(function* () {
				yield* deferQueued(reason)
				if (quick || finalSpent) return
				const s = yield* Ref.get(engine.state)
				const left = yield* engine.remaining
				if (
					input.budget === null ||
					Num.subtract(left, validationReserve(s, perCandidate, left)) >= 1
				)
					yield* runCritic(engine, "gap", wave, reason)
			})

		/**
		 * Hunts the planned units. `none` when the run cannot pay for one hunter; `partial` when the
		 * money that is left belongs to validation, so no later wave may launch either.
		 */
		const launchWave = (wave: number, planned: ReadonlyArray<LedgerUnit>) =>
			Effect.gen(function* () {
				const s = yield* Ref.get(engine.state)
				const left = yield* engine.remaining
				const critics = Num.sum(1, finalCriticReserve)
				const groups = groupUnits(planned, size)
				// Unbudgeted runs fund every group; reserves only bind a finite budget.
				const allowance =
					input.budget === null
						? groups.length
						: Math.floor(
								Num.subtract(
									Num.subtract(left, critics),
									validationReserve(s, perCandidate, Num.subtract(left, critics)),
								),
							)
				if (allowance <= 0) return "none" as const
				const launch = groups.slice(0, allowance)
				const unfunded = new Set(
					Arr.map(groups.slice(launch.length).flat(), (unit) => unit.coverage_id),
				)
				if (unfunded.size > 0) {
					yield* engine.mutate((c) => [
						undefined,
						{ ...c, ledger: defer(c.ledger, unfunded, BUDGET_DEFER) },
					])
					yield* engine.gap(BUDGET_DEFER)
				}
				const owners = Arr.map(launch, (group, i) => ({
					group,
					agentId: `hunter-w${wave}-${Num.increment(i)}`,
				}))
				yield* engine.mutate((c) => [
					undefined,
					{
						...c,
						ledger: Arr.reduce(owners, c.ledger, (ledger, { group, agentId }) =>
							assign(ledger, new Set(Arr.map(group, (u) => u.coverage_id)), agentId),
						),
					},
				])
				yield* engine.event({
					_tag: "Phase",
					phase: `wave-${wave}`,
					detail: `${counted(owners.length, "hunter")} over ${counted(launch.flat().length, "unit")}`,
				})
				// Saved as the wave goes, a tenth at a time: a reader sees it move, and a run that dies keeps it.
				yield* engine.persist
				const settled = yield* Ref.make(0)
				const saveEvery = Math.ceil(Num.divideUnsafe(owners.length, SAVES_PER_WAVE))
				const saveSometimes = Effect.gen(function* () {
					const count = yield* Ref.updateAndGet(settled, Num.increment)
					if (count < owners.length && Num.remainder(count, saveEvery) === 0) yield* engine.persist
				})
				const all = launch.flat()
				const concurrency = input.concurrency ?? 4
				const held = yield* Effect.forEach(
					owners,
					({ group, agentId }) =>
						Effect.tap(
							runHunter(
								engine,
								group,
								agentId,
								Arr.filter(all, (peer) => !group.includes(peer)),
								Num.ReducerMin.combine(concurrency, owners.length),
							),
							() => saveSometimes,
						),
					{ concurrency },
				)
				yield* engine.persist
				const refused = Arr.filter(held, (isHeld) => isHeld).length
				if (refused === 0) return "full" as const
				yield* engine.gap(BUDGET_DEFER)
				return refused === owners.length ? ("none" as const) : ("partial" as const)
			}).pipe(
				Effect.withSpan("SecurityAudit.wave", {
					attributes: {
						"maple.security_audit.wave": wave,
						"maple.security_audit.planned_units": planned.length,
					},
				}),
			)

		/**
		 * One wave, its critic, then the claims that wave settled. `narrow` counts the critics in a row
		 * that only narrowed covered units.
		 */
		const loop = (wave: number, narrow: number): Effect.Effect<void, AuditStoreError> =>
			Effect.gen(function* () {
				const planned = huntable((yield* Ref.get(engine.state)).ledger)
				if (planned.length > 0) {
					const launched = yield* launchWave(wave, planned)
					// A run that hunted nothing has not audited its planned work, whatever else it validates.
					if (launched === "none" && wave === 1) yield* engine.fail("budget_cannot_fund_a_hunter")
					if (launched !== "full") {
						yield* validateReadyClaims(engine, wave)
						return yield* recordGap(wave, BUDGET_DEFER, false)
					}
				}
				// The post-wave critic was reserved before the wave; for quick it is the one final critic.
				const critic = yield* runCritic(
					engine,
					"post-wave",
					wave,
					quick ? "quick_profile_final_critic" : undefined,
				)
				// Checked now, not after the last wave: a run that stops early keeps what it paid for.
				yield* validateReadyClaims(engine, wave)
				if (critic._tag === "Held") {
					yield* engine.gap(`critic_not_funded: post-wave critic after wave ${wave}`)
					return yield* deferQueued(BUDGET_DEFER)
				}
				// A critic is a second opinion on coverage: without one the run is partial, not broken.
				if (critic._tag === "Unavailable")
					yield* engine.gap(`critic_unavailable: post-wave critic after wave ${wave}`)
				if (quick) {
					// A unit whose hunter failed is not left planned in a finished run.
					yield* deferQueued("quick_profile_final_critic")
					return yield* engine.gap(
						"quick profile: one hunter wave and one final critic, partial coverage",
					)
				}
				const queued = huntable((yield* Ref.get(engine.state)).ledger).length
				if (queued > 0) {
					const narrowed =
						critic._tag === "Applied" && critic.accepted === queued && critic.novel === 0
							? Num.increment(narrow)
							: 0
					if (narrowed >= CONVERGED_AFTER) {
						yield* deferQueued("critic_converged", false)
						yield* engine.event({
							_tag: "Note",
							message: `critic_converged: the last ${CONVERGED_AFTER} critics only narrowed units already covered`,
						})
						return yield* settleCritics("converged")
					}
					return wave >= maxWaves
						? yield* recordGap(wave, "max_waves_reached", false)
						: yield* loop(Num.increment(wave), narrowed)
				}
				const final = yield* runCritic(engine, "final-clean", wave, undefined)
				if (final._tag === "Held") return yield* engine.gap("critic_not_funded: final-clean critic")
				if (final._tag === "Unavailable")
					return yield* engine.gap("critic_unavailable: final-clean critic")
				if (final.accepted === 0)
					return critic._tag === "Applied" ? yield* settleCritics("clean") : undefined
				return wave >= maxWaves
					? yield* recordGap(wave, "max_waves_reached", true)
					: yield* loop(Num.increment(wave), 0)
			})

		yield* loop(1, 0)
		// A unit no hunter could answer for was not audited, so the run may not call itself a full pass.
		const { ledger } = yield* Ref.get(engine.state)
		if (Arr.some(ledger, (unit) => unit.unresolved.includes(HUNTER_UNUSABLE)))
			yield* engine.gap(HUNTER_UNUSABLE)
	})
