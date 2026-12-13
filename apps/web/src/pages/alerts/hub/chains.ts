/** What the hub says about escalation chains and schedules held by others, from the lists it read. */
import type { EscalationChainId, OnCallScheduleId } from "@maple/domain/http"
import type { V2EscalationChain, V2OnCallSchedule } from "@maple/domain/http/v2"
import type { AlertRuleRow } from "@maple/web-data/collections/alerts"
import { Number as Num, Array as Arr, Option, Result } from "effect"

/** The names of the rules that start `chain` that this tab has loaded; the rest are counted, not named. */
export const chainRuleNames = (
	rules: ReadonlyArray<Pick<AlertRuleRow, "id" | "name">> | null,
	chain: V2EscalationChain,
): ReadonlyArray<string> =>
	Arr.filterMap(chain.rule_ids, (id) =>
		Option.match(
			Arr.findFirst(rules ?? [], (row) => row.id === id),
			{ onNone: () => Result.failVoid, onSome: (row) => Result.succeed(row.name) },
		),
	)

/**
 * Why a delete was refused: the API's 409 names no rules, so they come from the chain's own list.
 * The cached chain can name no rules when one was attached after this tab read the list.
 */
export const chainInUseMessage = (
	rules: ReadonlyArray<Pick<AlertRuleRow, "id" | "name">> | null,
	chains: ReadonlyArray<V2EscalationChain>,
	chainId: EscalationChainId,
): string => {
	const chain = Arr.findFirst(chains, (candidate) => candidate.id === chainId)
	const names = Option.match(chain, { onNone: () => [], onSome: (c) => chainRuleNames(rules, c) })
	const total = Num.ReducerMax.combine(
		Option.match(chain, { onNone: () => 0, onSome: (c) => c.rule_ids.length }),
		names.length,
	)
	const others = Num.subtract(total, names.length)
	const tiers = total > 1 ? "their severity tiers" : "its severity tiers"
	// No count when the cached chain names none: one rule is the usual blocker, not several.
	if (names.length === 0) {
		return total > 1
			? `Alert rules still start this chain. Remove it from ${tiers} first.`
			: "An alert rule still starts this chain. Remove it from its severity tiers first."
	}
	const listed = others === 0 ? Arr.join(names, ", ") : `${Arr.join(names, ", ")} and ${others} more`
	return `Still used by ${listed}. Remove it from ${tiers} first.`
}

/** The refusal of a schedule delete: the chains that page it, by name. */
export const scheduleInUseMessage = (
	schedules: ReadonlyArray<V2OnCallSchedule>,
	chains: ReadonlyArray<V2EscalationChain>,
	scheduleId: OnCallScheduleId,
): string => {
	const names = Option.match(
		Arr.findFirst(schedules, (schedule) => schedule.id === scheduleId),
		{
			onNone: () => [],
			onSome: (schedule) =>
				Arr.flatMap(schedule.chain_ids, (id) =>
					Option.toArray(
						Option.map(
							Arr.findFirst(chains, (chain) => chain.id === id),
							(chain) => chain.name,
						),
					),
				),
		},
	)
	return names.length === 0
		? "An escalation chain still pages this schedule. Remove it from the chain first."
		: `Still paged by ${Arr.join(names, ", ")}. Remove it from those chains first.`
}
