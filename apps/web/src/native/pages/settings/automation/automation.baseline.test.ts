// Baselines: the Foldkit /settings Automation tab's HTML (in the page) per state, in Clerk mode.
import { describe, expect, it, vi } from "vitest"
import type { Model } from "../../../../page/settings/model"

// The Foldkit page reads the auth mode once, when its module loads: set Clerk mode, then load it.
vi.stubEnv("VITE_MAPLE_AUTH_MODE", "clerk")
const { Message: AutomationMessage } = await import("../../../../page/settings/automation/model")
const { Message: RulesMessage } = await import("../../../../page/settings/automation/grouping-rules")
const { Message } = await import("../../../../page/settings/message")
const { ADMIN, MEMBER, pageHtml, settled, steps } = await import("../page/baseline-support")
const fx = await import("./fixture-automation")
const { Result } = await import("effect")
const { toLoadFailure } = await import("@maple/views/data/load-failure")

const automation = (message: typeof AutomationMessage.Type) => Message.GotAutomationMessage({ message })
const rules = (message: typeof RulesMessage.Type) =>
	automation(AutomationMessage.GotGroupingRulesMessage({ message }))
const fail = () => Result.fail(toLoadFailure(new Error("The API is down")))

const POLICY = automation(
	AutomationMessage.CompletedFetchPolicy({ result: Result.succeed(fx.escalationPolicy()) }),
)
const DESTINATIONS = automation(
	AutomationMessage.UpdatedDestinations({ destinations: fx.escalationDestinations() }),
)
const ATTEMPTS = automation(
	AutomationMessage.CompletedFetchAttempts({ result: Result.succeed(fx.escalationAttempts()) }),
)
const RULES = rules(RulesMessage.CompletedFetchRules({ result: Result.succeed(fx.groupingRules()) }))

const at = (grants = ADMIN) => settled({ tab: "automation" }, { grants })
const loadedAs = (grants = ADMIN) => steps(at(grants), [POLICY, DESTINATIONS, ATTEMPTS, RULES])
const loaded = loadedAs()

const STATES: ReadonlyArray<readonly [string, Model]> = [
	["loading", at()],
	[
		"failed",
		steps(at(), [
			automation(AutomationMessage.CompletedFetchPolicy({ result: fail() })),
			automation(AutomationMessage.CompletedFetchAttempts({ result: fail() })),
			rules(RulesMessage.CompletedFetchRules({ result: fail() })),
		]),
	],
	["destinations-loading", steps(at(), [POLICY, ATTEMPTS, RULES])],
	[
		"no-destinations",
		steps(at(), [
			POLICY,
			automation(AutomationMessage.UpdatedDestinations({ destinations: [] })),
			ATTEMPTS,
			RULES,
		]),
	],
	["loaded", loaded],
	[
		"no-attempts",
		steps(at(), [
			POLICY,
			DESTINATIONS,
			automation(
				AutomationMessage.CompletedFetchAttempts({
					result: Result.succeed(fx.escalationAttempts(0)),
				}),
			),
			RULES,
		]),
	],
	["dirty", steps(loaded, [automation(AutomationMessage.ToggledEnabled())])],
	[
		"evaluated",
		steps(loaded, [
			automation(
				AutomationMessage.CompletedEvaluate({
					revision: 1,
					result: Result.succeed(fx.escalationDecision()),
				}),
			),
		]),
	],
	["manual-source", steps(loaded, [automation(AutomationMessage.ChangedSource({ value: "manual" }))])],
	["member", loadedAs(MEMBER)],
	[
		"no-rules",
		steps(at(), [
			POLICY,
			DESTINATIONS,
			ATTEMPTS,
			rules(RulesMessage.CompletedFetchRules({ result: Result.succeed(fx.groupingRules(0)) })),
		]),
	],
	["rule-added", steps(loaded, [rules(RulesMessage.ClickedAddRule())])],
	[
		"rule-edited",
		steps(loaded, [rules(RulesMessage.ChangedRuleKind({ id: "rule-1", value: "app-frames" }))]),
	],
	[
		"rules-refused",
		steps(loaded, [
			rules(RulesMessage.ChangedRuleField({ id: "rule-1", field: "message", value: "[" })),
			rules(RulesMessage.ClickedSaveRules()),
			rules(
				RulesMessage.CompletedSaveRules({
					result: Result.fail({
						message: "Some rules are invalid",
						problems: [
							{ ruleId: "rule-1", text: "message is not a valid pattern" },
							{ ruleId: null, text: "the rules changed since you loaded them" },
						],
					}),
				}),
			),
		]),
	],
]

describe("Foldkit /settings Automation baselines", () => {
	it.each(STATES)("%s", async (name, model) => {
		await expect(await pageHtml(model)).toMatchFileSnapshot(`__parity__/tab-${name}.html`)
	})
})
