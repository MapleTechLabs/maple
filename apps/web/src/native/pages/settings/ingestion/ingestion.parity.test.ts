// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// Each state's HTML is held to the baseline the Foldkit page drew (`ingestion.baseline.test.ts`).
import * as Policy from "@maple/domain/policy"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { awaitHighlighter } from "@maple/views/lib/highlight"
import { componentHtml } from "@maple/views/parity/render"
import { Effect } from "effect"
import { beforeAll, describe, expect, it } from "vitest"
import {
	type SettingsAnswers,
	type SettingsSeeds,
	SETTINGS_NOW,
	seededSettingsPage,
	sessionOf,
	settingsFixtureLayer,
	settingsFixtureProps,
} from "../page/fixtures"
import * as fx from "./fixture-ingestion"

const ADMIN = Policy.grantsOf(["org:admin"])
const MEMBER = Policy.grantsOf(["org:member"])
const DOWN = () => Effect.fail(toLoadFailure(new Error("The API is down")))

type Case = Readonly<{
	answers: SettingsAnswers
	seeds?: SettingsSeeds["ingestion"]
	grants?: ReadonlyArray<Policy.Permission>
}>

const LOADED: SettingsAnswers = {
	ingestOverview: Effect.succeed(fx.overviewRows()),
	ingestKeys: Effect.succeed(fx.ingestKeys()),
	recommendations: Effect.succeed([fx.renameRecommendation()]),
	mappings: Effect.succeed([fx.attributeMapping()]),
	ingestRules: Effect.succeed(fx.ingestRules()),
	ingestRuleStats: Effect.succeed(fx.ingestRuleStats()),
	ingestRuleSuggestions: Effect.succeed(fx.ingestRuleSuggestions()),
}

// The setup snippets colour once the highlighter loads; wait for it so every state is coloured.
beforeAll(() => Effect.runPromise(awaitHighlighter))

const STATES: ReadonlyArray<readonly [string, Case]> = [
	["loading", { answers: {} }],
	[
		"failed",
		{
			answers: {
				ingestOverview: DOWN(),
				ingestKeys: DOWN(),
				recommendations: DOWN(),
				mappings: DOWN(),
				ingestRules: DOWN(),
				ingestRuleStats: DOWN(),
				ingestRuleSuggestions: DOWN(),
			},
		},
	],
	["loaded", { answers: LOADED }],
	["member", { answers: LOADED, grants: MEMBER }],
	["no-telemetry", { answers: { ...LOADED, ingestOverview: Effect.succeed([]) } }],
	["key-revealed", { answers: LOADED, seeds: { revealedKeys: ["private"] } }],
	["roll-open", { answers: LOADED, seeds: { rollType: "public", isRollOpen: true } }],
	["setup-open", { answers: LOADED, seeds: { isSetupExpanded: true } }],
	["setup-python", { answers: LOADED, seeds: { isSetupExpanded: true, framework: "python" } }],
	["recommendations-closed", { answers: LOADED, seeds: { recommendationTab: "closed" } }],
	["applying", { answers: LOADED, seeds: { pendingRecommendations: [fx.renameRecommendation().id] } }],
	[
		"mapping-new",
		{ answers: LOADED, seeds: { mappingDialog: { opening: 1, editing: null }, isMappingOpen: true } },
	],
	[
		"mapping-edit",
		{
			answers: LOADED,
			seeds: { mappingDialog: { opening: 1, editing: fx.attributeMapping() }, isMappingOpen: true },
		},
	],
	[
		"mapping-delete",
		{ answers: LOADED, seeds: { deletingMapping: fx.attributeMapping(), isMappingDeleteOpen: true } },
	],
	[
		"rule-delete",
		{ answers: LOADED, seeds: { deletingRule: fx.ingestRules()[0] ?? null, isRuleDeleteOpen: true } },
	],
	[
		"no-rules",
		{
			answers: {
				...LOADED,
				ingestRules: Effect.succeed([]),
				ingestRuleSuggestions: Effect.succeed(fx.ingestRuleSuggestions(0)),
			},
		},
	],
]

describe("/settings Ingestion parity", () => {
	it.each(STATES)("%s", async (name, state) => {
		await expect(
			await componentHtml(
				seededSettingsPage({ page: { nowMs: SETTINGS_NOW }, ingestion: state.seeds ?? {} }),
				settingsFixtureProps({ tab: "ingestion" }),
				settingsFixtureLayer({
					session: Effect.succeed(sessionOf(state.grants ?? ADMIN)),
					...state.answers,
				}),
			),
		).toMatchFileSnapshot(`__parity__/tab-${name}.html`)
	})
})
