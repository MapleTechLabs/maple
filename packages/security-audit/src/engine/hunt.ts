/**
 * Phase 2: coverage-led hunting waves and coverage critics. Critics and validation are reserved
 * before any hunter launches; a `deep` run repeats waves until a post-wave critic and a separate
 * final-clean critic both accept no work.
 */
import { ceil, floor } from "@maple/math"
import { Number as Num, Effect, Option, Ref, Schema, Array as Arr, Record as Rec } from "effect"
import { criticPrompt, hunterPrompt, refusedBlockRefsRepair } from "../prompts"
import { type Candidate, candidateErrors, CriticResult, HunterResult } from "../results"
import { ledgerErrors } from "../validators"
import {
	admitUnits,
	applyUnitResult,
	assign,
	defer,
	huntable,
	type LedgerUnit,
	present,
	proposalNote,
	reopen,
	revert,
	reviewProposal,
	seedUnit,
} from "./ledger"
import type { AuditStoreError } from "./ports"
import type { EngineState, Engine, RepairReview } from "./state"

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))
const BUDGET_DEFER = "budget_cannot_reserve_critics_and_validation"
/** A unit whose hunters returned unusable results this many times is deferred, not retried forever. */
const MAX_UNIT_FAILURES = 2
const PEER_ID_LIMIT = 300

const candidateRank = (entry: { readonly candidate: Candidate; readonly agentId: string }) =>
	[
		entry.candidate.proposed_verdict === "confirmed" ? 0 : 1,
		-entry.candidate.trace.length,
		entry.agentId,
	] as const

/** The strongest proposal for a fingerprint, chosen deterministically so a replay agrees. */
export const strongest = <E extends { readonly candidate: Candidate; readonly agentId: string }>(
	entries: ReadonlyArray<E>,
) =>
	[...entries].sort((a, b) => {
		const [x, y] = [candidateRank(a), candidateRank(b)]
		return x[0] !== y[0]
			? Num.subtract(x[0], y[0])
			: x[1] !== y[1]
				? Num.subtract(x[1], y[1])
				: x[2] < y[2]
					? -1
					: x[2] > y[2]
						? 1
						: 0
	})[0]

/**
 * Verifier calls the fingerprints already found will need, or 30% of the balance when larger. A
 * fingerprint is one verifier however many units carry or raise it.
 */
const validationReserve = (s: EngineState, perCandidate: number, balance: number): number => {
	const fingerprints = new Set([...s.candidates.keys(), ...Arr.map(s.carried, (c) => c.record.fingerprint)])
	return Num.ReducerMax.combine(
		Num.multiply(fingerprints.size, perCandidate),
		ceil(Num.multiply(balance, 0.3)),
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
		Array.from({ length: ceil(Num.divideUnsafe(group.length, size)) }, (_, i) =>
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

/** Applies one hunter result to the units it owned; anything it got wrong goes back to `planned`. */
const applyHunterResult = (
	s: EngineState,
	owned: ReadonlyArray<string>,
	agentId: string,
	result: HunterResult | undefined,
): EngineState => {
	const ids = new Set(owned)
	if (result === undefined) return { ...s, ledger: revert(s.ledger, ids, MAX_UNIT_FAILURES) }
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
	return { ...s, ledger, candidates, uncovered: [...s.uncovered, ...result.uncovered] }
}

const runHunter = (
	engine: Engine,
	units: ReadonlyArray<LedgerUnit>,
	agentId: string,
	peers: ReadonlyArray<string>,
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
				peerCoverageIds: peers.slice(0, PEER_ID_LIMIT),
				repoTree: engine.input.repoTree,
				scratchPath: `agents/${agentId}/scratch/`,
				artifactsPath: `agents/${agentId}/artifacts/`,
				promotionAllowlist: "declared per check",
			},
			engine.context(agentId),
		)
		const result = yield* engine.invoke("hunter", agentId, prompt, HunterResult)
		yield* engine.mutate((current) => [
			undefined,
			applyHunterResult(
				current,
				Arr.map(units, (unit) => unit.coverage_id),
				agentId,
				result,
			),
		])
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
	const reopened = reopen(admitted.ledger, reassign, `coverage critic ${agentId} reassigned this unit`)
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
	const ledger = deferReason === undefined ? marked : defer(marked, planned, deferReason)
	const ledgerRefused = Arr.map(admitted.refused, (r) => `refused: ${r.coverage_id}: ${r.reason}`)
	return { accepted: planned.size, ledgerRefused, ledger }
}

/**
 * Runs one critic and applies what it accepts. Returns the amount of accepted work, or undefined.
 * With `deferAccepted` (quick profile, or a budget that cannot fund another wave) accepted work is
 * recorded as deferred with `deferReason` instead of queued.
 */
const runCritic = (
	engine: Engine,
	kind: "post-wave" | "final-clean" | "gap",
	wave: number,
	deferReason: string | undefined,
) =>
	Effect.gen(function* () {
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
		const result = yield* engine.invokeRepairing(
			"critic",
			agentId,
			prompt,
			CriticResult,
			unknownBlocksReview(
				engine,
				kind,
				(answer) => planCritic(engine, s, answer, agentId, deferReason).accepted,
			),
		)
		if (result === undefined) return undefined
		const reviews = Arr.map(result.missing_units, (unit) => ({ unit, review: reviewProposal(unit) }))
		const notes = Arr.flatMap(reviews, ({ unit, review }) => present(proposalNote(unit, review)))
		const reviewRefused = Arr.filter(reviews, ({ review }) => review._tag === "Refused").length
		const outcome = yield* engine.mutate((current) => {
			const plan = planCritic(engine, current, result, agentId, deferReason)
			return [
				{ accepted: plan.accepted, ledgerRefused: plan.ledgerRefused },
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
			"maple.security_audit.refused_units": refusedCount,
		})
		if (refusedCount > 0)
			yield* engine.gap(
				`${agentId} proposed ${refusedCount} of ${result.missing_units.length} units the ledger refused`,
			)
		return outcome.accepted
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

		const setClean = (clean: boolean) => Ref.update(engine.state, (s) => ({ ...s, criticClean: clean }))

		const deferQueued = (reason: string) =>
			Effect.gen(function* () {
				const s = yield* Ref.get(engine.state)
				const ids = new Set(Arr.map(huntable(s.ledger), (unit) => unit.coverage_id))
				if (ids.size === 0) return
				yield* engine.mutate((c) => [undefined, { ...c, ledger: defer(c.ledger, ids, reason) }])
				yield* engine.gap(reason)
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
						: floor(
								Num.subtract(
									Num.subtract(left, critics),
									validationReserve(s, perCandidate, Num.subtract(left, critics)),
								),
							)
				if (allowance <= 0) return false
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
					detail: `${owners.length} hunters over ${launch.flat().length} units`,
				})
				const allIds = Arr.map(launch.flat(), (unit) => unit.coverage_id)
				yield* Effect.forEach(
					owners,
					({ group, agentId }) =>
						runHunter(
							engine,
							group,
							agentId,
							Arr.filter(allIds, (id) => !Arr.some(group, (unit) => unit.coverage_id === id)),
						),
					{ concurrency: input.concurrency ?? 4, discard: true },
				)
				yield* engine.persist
				return true
			})

		const loop = (wave: number): Effect.Effect<void, AuditStoreError> =>
			Effect.gen(function* () {
				const planned = huntable((yield* Ref.get(engine.state)).ledger)
				if (planned.length > 0 && !(yield* launchWave(wave, planned))) {
					// A run that hunted nothing has not audited its planned work, whatever else it validates.
					if (wave === 1) yield* engine.fail("budget_cannot_fund_a_hunter")
					return yield* recordGap(wave, BUDGET_DEFER, false)
				}
				// The post-wave critic was reserved before the wave; for quick it is the one final critic.
				const accepted = yield* runCritic(
					engine,
					"post-wave",
					wave,
					quick ? "quick_profile_final_critic" : undefined,
				)
				if (accepted === undefined)
					return yield* engine.fail(`critic_unavailable: post-wave critic after wave ${wave}`)
				if (quick) {
					// A unit whose hunter failed is not left planned in a finished run.
					yield* deferQueued("quick_profile_final_critic")
					return yield* engine.gap(
						"quick profile: one hunter wave and one final critic, partial coverage",
					)
				}
				if (accepted > 0 || huntable((yield* Ref.get(engine.state)).ledger).length > 0) {
					return wave >= maxWaves
						? yield* recordGap(wave, "max_waves_reached", false)
						: yield* loop(Num.increment(wave))
				}
				const clean = yield* runCritic(engine, "final-clean", wave, undefined)
				if (clean === undefined) return yield* engine.fail("critic_unavailable: final-clean critic")
				if (clean === 0) return yield* setClean(true)
				return wave >= maxWaves
					? yield* recordGap(wave, "max_waves_reached", true)
					: yield* loop(Num.increment(wave))
			})

		yield* loop(1)
	})
