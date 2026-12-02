// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// Each state's HTML is held to the baseline the Foldkit page drew (`automation.baseline.test.ts`).
import * as Policy from "@maple/domain/policy"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { componentHtml } from "@maple/views/parity/render"
import { Array as Arr, Effect } from "effect"
import { describe, expect, it } from "vitest"
import { draftOf as ruleDraftOf } from "../../../../page/settings/automation/grouping-rules"
import {
	type SettingsAnswers,
	type SettingsSeeds,
	SETTINGS_NOW,
	seededSettingsPage,
	sessionOf,
	settingsFixtureLayer,
	settingsFixtureProps,
} from "../page/fixtures"
import { draftOfPolicy } from "./AutomationTab"
import * as fx from "./fixture-automation"

const ADMIN = Policy.grantsOf(["org:admin"])
const MEMBER = Policy.grantsOf(["org:member"])
const DOWN = () => Effect.fail(toLoadFailure(new Error("The API is down")))

type Case = Readonly<{
	answers: SettingsAnswers
	seeds?: Pick<SettingsSeeds, "automation" | "groupingRules">
	grants?: ReadonlyArray<Policy.Permission>
}>

const LOADED: SettingsAnswers = {
	escalationPolicy: Effect.succeed(fx.escalationPolicy()),
	escalationDestinations: fx.escalationDestinations(),
	escalationAttempts: Effect.succeed(fx.escalationAttempts()),
	groupingRules: Effect.succeed(fx.groupingRules()),
}
const POLICY = draftOfPolicy(fx.escalationPolicy())
const RULES = Arr.map(fx.groupingRules().rules, ruleDraftOf)
const UPDATED_AT = fx.groupingRules().updatedAt

const STATES: ReadonlyArray<readonly [string, Case]> = [
	["loading", { answers: {} }],
	["failed", { answers: { escalationPolicy: DOWN(), escalationAttempts: DOWN(), groupingRules: DOWN() } }],
	["destinations-loading", { answers: { ...LOADED, escalationDestinations: undefined } }],
	["no-destinations", { answers: { ...LOADED, escalationDestinations: [] } }],
	["loaded", { answers: LOADED }],
	["no-attempts", { answers: { ...LOADED, escalationAttempts: Effect.succeed(fx.escalationAttempts(0)) } }],
	["dirty", { answers: LOADED, seeds: { automation: { edits: { ...POLICY, enabled: false } } } }],
	[
		"evaluated",
		{
			answers: LOADED,
			seeds: { automation: { evaluated: { draft: POLICY, decision: fx.escalationDecision() } } },
		},
	],
	["manual-source", { answers: LOADED, seeds: { automation: { source: "manual" } } }],
	["member", { answers: LOADED, grants: MEMBER }],
	["no-rules", { answers: { ...LOADED, groupingRules: Effect.succeed(fx.groupingRules(0)) } }],
	[
		"rule-added",
		{
			answers: LOADED,
			seeds: {
				groupingRules: {
					edits: [
						...RULES,
						{
							id: "rule-20261120093000000-1",
							kind: "merge",
							service: "",
							exceptionType: "",
							message: "",
							frame: "",
							title: "",
						},
					],
					baseUpdatedAt: UPDATED_AT,
				},
			},
		},
	],
	[
		"rule-edited",
		{
			answers: LOADED,
			seeds: {
				groupingRules: {
					edits: [{ ...RULES[0]!, kind: "app-frames" }, ...RULES.slice(1)],
					baseUpdatedAt: UPDATED_AT,
				},
			},
		},
	],
	[
		"rules-refused",
		{
			answers: LOADED,
			seeds: {
				groupingRules: {
					edits: [{ ...RULES[0]!, message: "[" }, ...RULES.slice(1)],
					baseUpdatedAt: UPDATED_AT,
					refusal: {
						message: "Some rules are invalid",
						problems: [
							{ ruleId: "rule-1", text: "message is not a valid pattern" },
							{ ruleId: null, text: "the rules changed since you loaded them" },
						],
					},
				},
			},
		},
	],
]

describe("/settings Automation parity", () => {
	it.each(STATES)("%s", async (name, state) => {
		await expect(
			await componentHtml(
				seededSettingsPage({
					page: { nowMs: SETTINGS_NOW },
					automation: state.seeds?.automation ?? {},
					groupingRules: state.seeds?.groupingRules ?? {},
				}),
				settingsFixtureProps({ tab: "automation" }),
				settingsFixtureLayer({
					session: Effect.succeed(sessionOf(state.grants ?? ADMIN)),
					...state.answers,
				}),
			),
		).toMatchFileSnapshot(`__parity__/tab-${name}.html`)
	})
})
