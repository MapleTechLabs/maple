// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The escalation chain editor in an HtmlScene on fixture reads, for its scene tests. */
import type { V2EscalationChain, V2OnCallSchedule } from "@maple/domain/http/v2"
import type * as Policy from "@maple/domain/policy"
import type { AlertDestinationRow, AlertRuleRow } from "@maple/web-data/collections/alerts"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { HtmlLocator, HtmlScene } from "@effect/ui/html/testing"
import { Locator } from "@effect/ui/testing"
import { Effect, type Scope } from "effect"
import { ORG, ruleRow } from "../../../../page/kit/alert-test-rows"
import { chainDestinations, populatedChains } from "../../../../page/alerts/shared/escalation-test-fixtures"
import { oncallMembers, populatedSchedules } from "../../../../page/alerts/shared/oncall-test-fixtures"
import type { OrgMember } from "../../../../page/alerts/shared/org-members"
import { ruleId } from "../../../../page/kit/alert-test-rows"
import { CHAIN_IN_USE_CODE, CHAIN_NOT_FOUND_CODE } from "../../../../page/alerts/shared/escalation-chains"
import { ENTRY_MODEL, type EscalationChainModel } from "./def"
import { EscalationChainPageNoDeps } from "./EscalationChainPage"
import { chainFixtureProps } from "./fixtures"
import { ENGINEER, EVERYDAY, routeIdOf } from "./states"

/** Runs a scene; its `expect` steps throw on a failed check, so a resolved run is a passed one. */
export const run = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

export const button = (name: string | RegExp) => HtmlLocator.role("button", { name })
export const text = (value: string) => Locator.text(value)

export const RULES = [
	ruleRow(1, { name: "Checkout errors" }),
	ruleRow(2, { name: "Checkout p95" }),
	ruleRow(3),
]
const CHAINS = populatedChains([ruleId(1), ruleId(2), ruleId(3)])
/** Three steps, used by rules 1 and 2. */
export const CHAIN_1 = CHAINS[0] ?? EVERYDAY
/** Two steps, used by rule 3. */
export const CHAIN_2 = CHAINS[1] ?? EVERYDAY
/** Ten steps, used by no rule. */
export const CHAIN_3 = CHAINS[2] ?? EVERYDAY

const failureOf = (code: string, message: string): LoadFailure => ({
	_tag: "@maple/http/errors/EscalationChainError",
	type: code === CHAIN_IN_USE_CODE ? "conflict_error" : "not_found_error",
	code,
	title: "Escalation chain",
	message,
	retryable: false,
	recovery: "fix_request",
})
export const IN_USE = failureOf(CHAIN_IN_USE_CODE, "The escalation chain is used by one or more alert rules.")
export const GONE = failureOf(CHAIN_NOT_FOUND_CODE, "Escalation chain not found.")

export type Given = Readonly<{
	grants?: ReadonlyArray<Policy.Permission>
	/** The edited chain, or its failed read; absent is a new chain. */
	existing?: V2EscalationChain | LoadFailure
	/** The URL's raw id, for a malformed one; else the existing chain's. */
	chainId?: string
	members?: ReadonlyArray<OrgMember>
	schedules?: ReadonlyArray<V2OnCallSchedule>
	destinations?: ReadonlyArray<AlertDestinationRow>
	rules?: ReadonlyArray<AlertRuleRow>
	model?: Partial<EscalationChainModel>
}>

const isChain = (value: V2EscalationChain | LoadFailure): value is V2EscalationChain => "steps" in value

/** The editor on a session holding `grants`, every list synced, the chain (if any) read. */
export const given = (options: Given = {}) =>
	Effect.gen(function* () {
		const existing = options.existing
		const chainId =
			options.chainId ??
			(existing === undefined ? undefined : routeIdOf(isChain(existing) ? existing : EVERYDAY))
		const s = yield* HtmlScene.make(EscalationChainPageNoDeps, chainFixtureProps(ORG, { chainId }))
		const base = {
			grants: options.grants ?? ENGINEER,
			members: options.members ?? oncallMembers,
			schedules: options.schedules ?? populatedSchedules(),
			destinations: options.destinations ?? chainDestinations,
			rules: { _tag: "Rows" as const, rows: options.rules ?? RULES },
		}
		const model = { ...ENTRY_MODEL, ...options.model }
		if (existing !== undefined && isChain(existing)) s.given(model, { ...base, existing })
		else s.given(model, base)
		if (existing !== undefined && !isChain(existing)) s.loadFailed("existing", existing)
		return s
	})
