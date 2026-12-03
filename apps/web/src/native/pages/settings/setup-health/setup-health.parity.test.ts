// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// Each state's HTML is held to the baseline the Foldkit page drew (`setup-health.baseline.test.ts`).
// Re-run in flight follows a click a server render cannot reach: the story test holds it.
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
import { setupAudit } from "./fixture-setup"

type Case = Readonly<{ answers: SettingsAnswers; seeds?: SettingsSeeds["setupHealth"] }>
const LOADED: SettingsAnswers = { setupAudit: Effect.succeed(setupAudit()) }

const STATES: ReadonlyArray<readonly [string, Case]> = [
	["loading", { answers: {} }],
	["failed", { answers: { setupAudit: Effect.fail(toLoadFailure(new Error("The API is down"))) } }],
	["loaded", { answers: LOADED }],
	["passing-open", { answers: LOADED, seeds: { isPassingOpen: true } }],
	["clean", { answers: { setupAudit: Effect.succeed(setupAudit({ isClean: true })) } }],
	[
		"no-data",
		{
			answers: {
				setupAudit: Effect.succeed(setupAudit({ dataStatus: "no_data", telemetryChecks: false })),
			},
		},
	],
]

describe("/settings Setup health parity", () => {
	it.each(STATES)("%s", async (name, state) => {
		await expect(
			await componentHtml(
				seededSettingsPage({ page: { nowMs: SETTINGS_NOW }, setupHealth: state.seeds ?? {} }),
				settingsFixtureProps({ tab: "setup-health" }),
				settingsFixtureLayer({
					session: Effect.succeed(sessionOf(Policy.grantsOf(["org:admin"]))),
					...state.answers,
				}),
			),
		).toMatchFileSnapshot(`__parity__/tab-${name}.html`)
	})
})
