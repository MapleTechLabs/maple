/**
 * The claims a run still owes a verdict, most severe first, and what checking them will take. Hunting
 * reads the second to leave money for the first: a claim nobody checked is money spent for nothing.
 */
import { Array as Arr, Number as Num } from "effect"
import { type Candidate, candidateEstimate } from "../results"
import type { Finding, Severity } from "../schema"
import type { FundingPlan } from "./ports"
import type { AuditRunInput, CandidateEntry, EngineState } from "./state"

export interface Claim {
	readonly fingerprint: string
	/** The hunter's proposal, or the carried prior record. */
	readonly claim: Candidate | Finding
	/** Every unit carrying this prior record; one verifier decides for all of them. */
	readonly carriedUnits: ReadonlyArray<string>
	/** How many proposals there were, so a later one is noticed (`EngineState.decidedAt`). */
	readonly proposals: number
}

/** Claims one hunter raises, on the high side of the runs measured in November 2026 (0.33). */
const CLAIMS_PER_HUNTER = 0.4

const candidateRank = (entry: CandidateEntry) =>
	[
		entry.candidate.proposed_verdict === "confirmed" ? 0 : 1,
		-entry.candidate.trace.length,
		entry.agentId,
	] as const

/** The strongest proposal for a fingerprint, chosen deterministically so a replay agrees. */
export const strongest = <E extends CandidateEntry>(entries: ReadonlyArray<E>) =>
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

const SEVERITY_ORDER: ReadonlyArray<Severity> = ["critical", "high", "medium", "low", "informational"]

/** Lower is checked sooner; a claim without a level goes last. */
const urgency = (input: AuditRunInput, claim: Candidate | Finding): number => {
	const level =
		"severity" in claim
			? claim.severity.overall_severity
			: (("proposed_verdict" in claim ? candidateEstimate(claim)?.overall_severity : undefined) ??
				input.prior?.estimates?.get(claim.fingerprint))
	return level === undefined ? SEVERITY_ORDER.length : SEVERITY_ORDER.indexOf(level)
}

/**
 * One claim per fingerprint without a current verdict. A carried record a hunter raised again is one
 * claim: the hunter's fresh proposal is what the verifier checks, and every carried unit still takes
 * the decision. A fingerprint a later wave proposed again after its verdict is owed a new one.
 */
export const openClaims = (input: AuditRunInput, s: EngineState): ReadonlyArray<Claim> => {
	const carried = Arr.reduce(
		s.carried,
		new Map<string, { readonly record: Finding; readonly units: ReadonlyArray<string> }>(),
		(acc, c) =>
			new Map(acc).set(c.record.fingerprint, {
				record: c.record,
				units: [...(acc.get(c.record.fingerprint)?.units ?? []), c.coverageId],
			}),
	)
	const raised = Arr.flatMap([...s.candidates], ([fingerprint, entries]): ReadonlyArray<Claim> => {
		const best = strongest(entries)
		if (best === undefined) return []
		return [
			{
				fingerprint,
				claim: best.candidate,
				carriedUnits: carried.get(fingerprint)?.units ?? [],
				proposals: entries.length,
			},
		]
	})
	const onlyCarried = Arr.map(
		Arr.filter([...carried], ([fingerprint]) => !s.candidates.has(fingerprint)),
		([fingerprint, c]) => ({ fingerprint, claim: c.record, carriedUnits: c.units, proposals: 0 }),
	)
	return Arr.filter(
		[...raised, ...onlyCarried],
		(claim) => s.decidedAt.get(claim.fingerprint) !== claim.proposals,
	).sort((a, b) => {
		const byUrgency = Num.subtract(urgency(input, a.claim), urgency(input, b.claim))
		return byUrgency !== 0
			? byUrgency
			: a.fingerprint < b.fingerprint
				? -1
				: a.fingerprint > b.fingerprint
					? 1
					: 0
	})
}

/** Records that still get a second, independent look; `quick` folds it into the first. */
const recordsToRecheck = (s: EngineState): number =>
	Arr.filter([...s.findings.values()], (record) => record.verdict !== "rejected").length

/**
 * What must stay affordable while the run still widens: a verifier for every open claim and for those
 * `hunters` more will likely raise, the second look at each record, and `critics` coverage critics.
 */
export const fundingPlan = (
	input: AuditRunInput,
	s: EngineState,
	ahead: { readonly hunters: number; readonly critics: number },
): FundingPlan => {
	const verifiers = Num.sum(
		openClaims(input, s).length,
		Math.ceil(Num.multiply(CLAIMS_PER_HUNTER, ahead.hunters)),
	)
	const plan = { critic: ahead.critics, "candidate-verifier": verifiers }
	return input.profile === "quick"
		? plan
		: { ...plan, "record-verifier": Num.sum(verifiers, recordsToRecheck(s)) }
}
