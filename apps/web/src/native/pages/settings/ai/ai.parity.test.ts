// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// Each state's HTML is held to the baseline the Foldkit page drew (`ai.baseline.test.ts`).
import * as Policy from "@maple/domain/policy"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { componentHtml } from "@maple/views/parity/render"
import { Effect } from "effect"
import { describe, expect, it } from "vitest"
import {
	type SettingsAnswers,
	type SettingsSeeds,
	SETTINGS_NOW,
	seededSettingsPage,
	sessionOf,
	settingsFixtureLayer,
	settingsFixtureProps,
} from "../page/fixtures"
import { keyDocument, triageDocument } from "./fixture-ai"

const ADMIN = Policy.grantsOf(["org:admin"])
const KEYS_ONLY: ReadonlyArray<Policy.Permission> = [...Policy.grantsOf(["org:analyst"]), "llm_keys:manage"]
const TRIAGE_ONLY: ReadonlyArray<Policy.Permission> = [
	...Policy.grantsOf(["org:analyst"]),
	"ai_triage:configure",
]
const DOWN = () => Effect.fail(toLoadFailure(new Error("The API is down")))

type Case = Readonly<{
	answers: SettingsAnswers
	seeds?: SettingsSeeds["ai"]
	grants?: ReadonlyArray<Policy.Permission>
	hasAiAutoTriage?: boolean
}>

const loaded = (entitled: boolean, configured: boolean): SettingsAnswers => ({
	openRouterKey: Effect.succeed(keyDocument(entitled, configured)),
	aiTriage: Effect.succeed(triageDocument()),
})
const OPENROUTER = { picked: "openrouter" } as const

const STATES: ReadonlyArray<readonly [string, Case]> = [
	["loading", { answers: {} }],
	["failed", { answers: { openRouterKey: DOWN(), aiTriage: DOWN() } }],
	["managed", { answers: loaded(false, false) }],
	["lapsed", { answers: loaded(false, true), seeds: OPENROUTER }],
	["picked-openrouter", { answers: loaded(false, false), seeds: OPENROUTER }],
	["entitled-form", { answers: loaded(true, false), seeds: OPENROUTER }],
	["in-use", { answers: loaded(true, true) }],
	["replacing", { answers: loaded(true, true), seeds: { isReplacing: true } }],
	["remove-open", { answers: loaded(true, true), seeds: { isRemoveOpen: true } }],
	["add-on-open", { answers: loaded(false, false), seeds: { ...OPENROUTER, isAddOnOpen: true } }],
	[
		"limits-dirty",
		{ answers: loaded(true, true), seeds: { limits: { maxRunsPerDay: "80", maxPassesPerDay: "300" } } },
	],
	[
		"limits-invalid",
		{ answers: loaded(true, true), seeds: { limits: { maxRunsPerDay: "50", maxPassesPerDay: "abc" } } },
	],
	["advanced-open", { answers: loaded(true, true), seeds: { isAdvancedOpen: true } }],
	[
		"teaser",
		{ answers: { openRouterKey: Effect.succeed(keyDocument(false, false)) }, hasAiAutoTriage: false },
	],
	["keys-only", { answers: loaded(false, false), grants: KEYS_ONLY }],
	["triage-only", { answers: loaded(false, false), grants: TRIAGE_ONLY }],
]

describe("/settings AI parity", () => {
	it.each(STATES)("%s", async (name, state) => {
		await expect(
			await componentHtml(
				seededSettingsPage({ page: { nowMs: SETTINGS_NOW }, ai: state.seeds ?? {} }),
				settingsFixtureProps({ tab: "ai" }),
				settingsFixtureLayer({
					session: Effect.succeed({
						...sessionOf(state.grants ?? ADMIN),
						hasAiAutoTriage: state.hasAiAutoTriage ?? true,
					}),
					...state.answers,
				}),
			),
		).toMatchFileSnapshot(`__parity__/tab-${name}.html`)
	})
})
