// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// Each state's HTML is held to the baseline the Foldkit page drew (`keys.baseline.test.ts`).
import * as Policy from "@maple/domain/policy"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { componentHtml } from "@maple/views/parity/render"
import { Array as Arr, Effect, Option } from "effect"
import { describe, expect, it } from "vitest"
import {
	type SettingsAnswers,
	type SettingsSeeds,
	seededSettingsPage,
	sessionOf,
	settingsFixtureLayer,
	settingsFixtureProps,
} from "../page/fixtures"
import { fixtureKeys, KEYS_NOW, VIEWER_ID } from "./fixture-keys"

const ADMIN = Policy.grantsOf(["org:admin"])
const MEMBER = Policy.grantsOf(["org:member"])

const as = (grants: ReadonlyArray<Policy.Permission>, keys: SettingsAnswers["keys"]): SettingsAnswers => ({
	session: Effect.succeed({ ...sessionOf(grants), userId: VIEWER_ID }),
	keys,
})
const SYNCED = { _tag: "Rows" as const, rows: fixtureKeys() }
const ADMIN_SYNCED = as(ADMIN, SYNCED)
const byName = (name: string) => Option.getOrNull(Arr.findFirst(fixtureKeys(), (key) => key.name === name))

type Case = readonly [string, SettingsAnswers, SettingsSeeds]

const STATES: ReadonlyArray<Case> = [
	["loading", as(ADMIN, null), {}],
	["failed", as(ADMIN, { _tag: "Unavailable" }), {}],
	["admin", ADMIN_SYNCED, {}],
	["member", as(MEMBER, SYNCED), {}],
	["filter-mcp", ADMIN_SYNCED, { keys: { typeFilter: "mcp" } }],
	["filter-api", ADMIN_SYNCED, { keys: { typeFilter: "api" } }],
	["status-revoked", ADMIN_SYNCED, { keys: { statusFilter: "revoked" } }],
	["status-expired", ADMIN_SYNCED, { keys: { statusFilter: "expired" } }],
	["search-hit", ADMIN_SYNCED, { keys: { search: "grafana" } }],
	["search-miss", ADMIN_SYNCED, { keys: { search: "zzz" } }],
	["no-keys", as(ADMIN, { _tag: "Rows", rows: [] }), {}],
	["role-unknown", { session: Effect.fail(toLoadFailure(new Error("The API is down"))), keys: SYNCED }, {}],
	["scopes-open", ADMIN_SYNCED, { keys: { isScopesOpen: true } }],
	["create-open", ADMIN_SYNCED, { page: { keysCreate: "standard" } }],
	["member-create-open", as(MEMBER, SYNCED), { page: { keysCreate: "mcp" } }],
	["revoke-open", ADMIN_SYNCED, { keys: { revoking: byName("Grafana"), isRevokeOpen: true } }],
	["revoke-device", ADMIN_SYNCED, { keys: { revoking: byName("iPhone 17"), isRevokeOpen: true } }],
	["roll-open", ADMIN_SYNCED, { keys: { rolling: byName("Grafana") } }],
]

describe("/settings Keys parity", () => {
	it.each(STATES)("%s", async (name, answers, seeds) => {
		await expect(
			await componentHtml(
				seededSettingsPage({ ...seeds, page: { nowMs: KEYS_NOW, ...seeds.page } }),
				settingsFixtureProps({ tab: "keys" }),
				settingsFixtureLayer(answers),
			),
		).toMatchFileSnapshot(`__parity__/tab-${name}.html`)
	})
})
