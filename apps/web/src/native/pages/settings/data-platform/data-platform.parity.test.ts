// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// Each state's HTML is held to the baseline the Foldkit page drew (`data-platform.baseline.test.ts`).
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
import * as fx from "./fixture-data-platform"

const ADMIN = Policy.grantsOf(["org:admin"])
const DOWN = () => Effect.fail(toLoadFailure(new Error("The API is down")))

type Case = Readonly<{ answers: SettingsAnswers; seeds?: SettingsSeeds["dataPlatform"] }>

const CONNECTED: SettingsAnswers = {
	clickHouseSettings: Effect.succeed(fx.clickHouseSettings()),
	clickHouseDiff: Effect.succeed(fx.schemaDiff()),
	clickHouseApplyStatus: Effect.succeed(fx.applyStatus()),
	warehouseTotals: Effect.succeed(fx.usageTotals()),
}
const SAVED = { url: "https://ch.acme.test:8443", user: "maple_writer", database: "maple" }
const withStatus = (options: Parameters<typeof fx.applyStatus>[0]): SettingsAnswers => ({
	...CONNECTED,
	clickHouseApplyStatus: Effect.succeed(fx.applyStatus(options)),
})

const STATES: ReadonlyArray<readonly [string, Case]> = [
	["loading", { answers: {} }],
	["failed", { answers: { clickHouseSettings: DOWN() } }],
	[
		"not-connected",
		{
			answers: {
				clickHouseSettings: Effect.succeed(fx.clickHouseSettings({ configured: false })),
				warehouseTotals: Effect.succeed(fx.usageTotals()),
			},
		},
	],
	["connected", { answers: CONNECTED }],
	[
		"connection-error",
		{
			answers: {
				...CONNECTED,
				clickHouseSettings: Effect.succeed(fx.clickHouseSettings({ failing: true })),
			},
		},
	],
	["in-sync", { answers: { ...CONNECTED, clickHouseDiff: Effect.succeed(fx.schemaDiff(true)) } }],
	["drift-collapsed", { answers: CONNECTED, seeds: { collapsedDrift: ["traces"] } }],
	["up-to-date-shown", { answers: CONNECTED, seeds: { showUpToDate: true } }],
	["edited", { answers: CONNECTED, seeds: { draft: { ...SAVED, url: "not a url" } } }],
	["saving", { answers: CONNECTED, seeds: { draft: SAVED, password: "hunter2", isSaving: true } }],
	["disconnect-open", { answers: CONNECTED, seeds: { isDisconnectOpen: true } }],
	["apply-open", { answers: CONNECTED, seeds: { isApplyOpen: true } }],
	["applying", { answers: withStatus({ status: "running" }) }],
	["apply-failed", { answers: withStatus({ status: "failed", skipped: true }) }],
	["skipped", { answers: withStatus({ skipped: true }) }],
	["reads-failed", { answers: { ...CONNECTED, clickHouseDiff: DOWN(), warehouseTotals: DOWN() } }],
]

describe("/settings Data platform parity", () => {
	it.each(STATES)("%s", async (name, state) => {
		await expect(
			await componentHtml(
				seededSettingsPage({ page: { nowMs: SETTINGS_NOW }, dataPlatform: state.seeds ?? {} }),
				settingsFixtureProps({ tab: "data-platform" }),
				settingsFixtureLayer({
					session: Effect.succeed(sessionOf(ADMIN)),
					customer: Effect.succeed(fx.byocCustomer()),
					...state.answers,
				}),
			),
		).toMatchFileSnapshot(`__parity__/tab-${name}.html`)
	})
})
