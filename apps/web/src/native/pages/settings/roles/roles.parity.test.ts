// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// Each state's HTML is held to the baseline the Foldkit page drew (`roles.baseline.test.ts`).
import * as Policy from "@maple/domain/policy"
import { failureMessage, toLoadFailure } from "@maple/views/data/load-failure"
import { componentHtml } from "@maple/views/parity/render"
import { Array as Arr, Effect, Option } from "effect"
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
import { fixtureRoleHolders, fixtureRoleList, ON_CALL, STATUS_EDITOR } from "./fixture-roles"

const ADMIN = Policy.grantsOf(["org:admin"])
const MEMBER = Policy.grantsOf(["org:member"])
const DOWN = toLoadFailure(new Error("down"))
const ENGINEER_SUMMARY = Option.match(
	Arr.findFirst(Policy.builtInRoles, (role) => role.role === "engineer"),
	{ onNone: () => "", onSome: (role) => role.summary },
)

const as = (grants: ReadonlyArray<Policy.Permission>, extra: SettingsAnswers = {}): SettingsAnswers => ({
	session: Effect.succeed(sessionOf(grants)),
	roles: Effect.succeed(fixtureRoleList()),
	...extra,
})
const ADMIN_LOADED = as(ADMIN)

const deleting = (role: typeof ON_CALL): SettingsSeeds => ({
	roles: { deleting: { id: role.id, name: role.name, memberCount: role.memberCount }, isDeleteOpen: true },
})

type Case = readonly [string, SettingsAnswers, SettingsSeeds]

const STATES: ReadonlyArray<Case> = [
	["loading", as(ADMIN, { roles: null }), {}],
	["failed", as(ADMIN, { roles: Effect.fail(DOWN) }), {}],
	["admin", ADMIN_LOADED, {}],
	["member", as(MEMBER), {}],
	["role-unknown", { roles: Effect.succeed(fixtureRoleList()), session: Effect.fail(DOWN) }, {}],
	["create-open", ADMIN_LOADED, { page: { isRolesCreateOpen: true } }],
	["create-typed", ADMIN_LOADED, { page: { isRolesCreateOpen: true }, roles: { name: "Support" } }],
	[
		"create-duplicate",
		ADMIN_LOADED,
		{
			roles: {
				isDuplicateOpen: true,
				name: "Engineer copy",
				template: "engineer",
				description: ENGINEER_SUMMARY,
			},
		},
	],
	[
		"create-error",
		ADMIN_LOADED,
		{
			page: { isRolesCreateOpen: true },
			roles: { name: "On-call responder", createError: failureMessage(DOWN) },
		},
	],
	["delete-empty", ADMIN_LOADED, deleting(STATUS_EDITOR)],
	["delete-held-loading", ADMIN_LOADED, deleting(ON_CALL)],
	["delete-held", as(ADMIN, { holders: Effect.succeed(fixtureRoleHolders()) }), deleting(ON_CALL)],
	["delete-held-failed", as(ADMIN, { holders: Effect.fail(DOWN) }), deleting(ON_CALL)],
]

describe("/settings Roles parity", () => {
	it.each(STATES)("%s", async (name, answers, seeds) => {
		await expect(
			await componentHtml(
				seededSettingsPage({ ...seeds, page: { nowMs: SETTINGS_NOW, ...seeds.page } }),
				settingsFixtureProps({ tab: "roles" }),
				settingsFixtureLayer(answers),
			),
		).toMatchFileSnapshot(`__parity__/tab-${name}.html`)
	})
})
