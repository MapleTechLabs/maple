/**
 * What an audit's agents are expected to cost, so a run can stop widening while it can still pay to
 * check what it found. Prices are AI credits with the sandbox fee; pure, so the admission step, the
 * start check and the tests agree.
 */
import { aiCreditsUsd } from "@maple/domain/billing"
import {
	DEFAULT_AUDIT_MODELS,
	type SecurityAuditProfile,
	securityAuditModelOption,
} from "@maple/domain/security-audit"
import type { AuditRole, FundingPlan } from "@maple/security-audit/store"
import { Array as Arr, Number as Num, Record as Rec, Option } from "effect"

type RolePrices = Rec.ReadonlyRecord<AuditRole, number>

/** Mean provider dollars per agent on the default models, measured on runs of November and December 2026. */
const MEASURED_USD: RolePrices = {
	recon: 0.25,
	synthesis: 0.3,
	hunter: 0.13,
	critic: 0.2,
	"candidate-verifier": 0.45,
	"record-verifier": 0.3,
	formatter: 0.03,
}

const VERIFIERS: ReadonlySet<AuditRole> = new Set(["candidate-verifier", "record-verifier"])

/** How many of a run's own agents it takes to outweigh the measured mean. */
const MEASURED_WEIGHT = 3

/** Agents vary: one can cost twice its mean, so a price leaves a quarter on top. */
const SAFETY = 1.25

/** Agents read far more than they write, so a list price weighs input 3 to 1, as the model picker does. */
const listPrice = (id: string): number | undefined => {
	const model = securityAuditModelOption(id)
	return Option.getOrUndefined(
		Option.map(Option.fromUndefinedOr(model), (model) =>
			Num.sum(Num.multiply(3, model.inputUsd), model.outputUsd),
		),
	)
}

/** How much dearer `chosen` is than the model the means were measured on; an unlisted model counts as equal. */
const relativePrice = (chosen: string, measured: string): number => {
	const [price, base] = [listPrice(chosen), listPrice(measured)]
	return price === undefined || base === undefined ? 1 : Num.divideUnsafe(price, base)
}

/** Provider dollars each role is expected to cost on a run's models, before any of it has run. */
export const expectedAgentUsd = (models: Readonly<{ discovery: string; validation: string }>): RolePrices => {
	const discovery = relativePrice(models.discovery, DEFAULT_AUDIT_MODELS.us.discovery)
	const validation = relativePrice(models.validation, DEFAULT_AUDIT_MODELS.us.validation)
	return Rec.map(MEASURED_USD, (usd, role) =>
		Num.multiply(usd, VERIFIERS.has(role) ? validation : discovery),
	)
}

/** One agent's known cost, in provider dollars. */
export interface AgentCost {
	readonly role: string | null
	readonly costUsd: number
}

/** What one agent of each role should be budgeted at, learning from what the run's own agents cost. */
export const agentPrices = (
	expected: RolePrices,
	costs: ReadonlyArray<AgentCost>,
	sandboxFeeUsd: number,
): RolePrices =>
	Rec.map(expected, (usd, role) => {
		const own = Arr.filter(costs, (cost) => cost.role === role)
		const mean = Num.divideUnsafe(
			Num.sum(Num.multiply(usd, MEASURED_WEIGHT), Num.sumAll(Arr.map(own, (cost) => cost.costUsd))),
			Num.sum(MEASURED_WEIGHT, own.length),
		)
		return Num.sum(aiCreditsUsd(Num.multiply(mean, SAFETY)), sandboxFeeUsd)
	})

/** What `plan`'s agents should be budgeted at together. */
export const planUsd = (prices: RolePrices, plan: FundingPlan): number =>
	Num.sumAll(Arr.map(Rec.toEntries(prices), ([role, usd]) => Num.multiply(usd, plan[role] ?? 0)))

/**
 * The least an audit can do and still say something: reconnaissance, a few hunters, its critics and
 * the checks of a claim or two. A run that cannot pay for this is not started.
 */
const minimumPlan = (profile: SecurityAuditProfile): FundingPlan =>
	profile === "quick"
		? { recon: 4, synthesis: 1, hunter: 3, critic: 1, "candidate-verifier": 2 }
		: {
				recon: 4,
				synthesis: 1,
				hunter: 3,
				critic: 2,
				"candidate-verifier": 2,
				"record-verifier": 2,
			}

/** The least AI credits an audit needs to start, in whole dollars rounded up. */
export const minimumRunUsd = (
	models: Readonly<{ discovery: string; validation: string }>,
	profile: SecurityAuditProfile,
	sandboxFeeUsd: number,
): number =>
	Math.ceil(planUsd(agentPrices(expectedAgentUsd(models), [], sandboxFeeUsd), minimumPlan(profile)))
