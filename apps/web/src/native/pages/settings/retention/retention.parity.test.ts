// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// Each state's HTML is held to the baseline the Foldkit page drew (`retention.baseline.test.ts`).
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
import { retentionPolicy, retentionSources } from "./fixture-retention"

const ADMIN = Policy.grantsOf(["org:admin"])
const MEMBER = Policy.grantsOf(["org:member"])

type Case = Readonly<{
	answers: SettingsAnswers
	seeds?: SettingsSeeds["retention"]
	grants?: ReadonlyArray<Policy.Permission>
}>

const loaded = (options: Parameters<typeof retentionPolicy>[0] = {}): SettingsAnswers => ({
	retention: Effect.succeed(retentionPolicy(options)),
	retentionSources: Effect.succeed(retentionSources()),
})
const DAYS = retentionPolicy().organization.days
const picked = (logs: 90 | 7) => ({ edits: { ...DAYS, logs }, nowMs: SETTINGS_NOW })

const STATES: ReadonlyArray<readonly [string, Case]> = [
	["loading", { answers: {} }],
	["failed", { answers: { retention: Effect.fail(toLoadFailure(new Error("The API is down"))) } }],
	["loaded", { answers: loaded() }],
	["names-loading", { answers: { retention: Effect.succeed(retentionPolicy()) } }],
	["no-sources", { answers: loaded({ hasSource: false }) }],
	["longer", { answers: loaded(), seeds: picked(90) }],
	["shorter", { answers: loaded(), seeds: picked(7) }],
	["saving", { answers: loaded(), seeds: { ...picked(90), isSaving: true } }],
	["set-logs", { answers: loaded({ logs: 60 }) }],
	["own-warehouse", { answers: loaded({ storage: "own_warehouse" }) }],
	["member", { answers: loaded(), grants: MEMBER }],
]

describe("/settings Retention parity", () => {
	it.each(STATES)("%s", async (name, state) => {
		await expect(
			await componentHtml(
				seededSettingsPage({ page: { nowMs: SETTINGS_NOW }, retention: state.seeds ?? {} }),
				settingsFixtureProps({ tab: "retention" }),
				settingsFixtureLayer({
					session: Effect.succeed(sessionOf(state.grants ?? ADMIN)),
					...state.answers,
				}),
			),
		).toMatchFileSnapshot(`__parity__/tab-${name}.html`)
	})
})
