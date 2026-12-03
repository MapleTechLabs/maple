// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// Each state's HTML is held to the baseline the Foldkit page drew (`members.baseline.test.ts`).
import * as Policy from "@maple/domain/policy"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { componentHtml } from "@maple/views/parity/render"
import { Effect } from "effect"
import { describe, expect, it } from "vitest"
import {
	type SettingsAnswers,
	type SettingsSeeds,
	seededSettingsPage,
	sessionOf,
	settingsFixtureLayer,
	settingsFixtureProps,
} from "../page/fixtures"
import { fixtureInvitations, fixtureMembers, fixtureRoles, MEMBERS_NOW, VIEWER_ID } from "./fixture-members"

const ADMIN = Policy.grantsOf(["org:admin"])
const MEMBER = Policy.grantsOf(["org:member"])
const ACME = { id: "org_parity", name: "Acme", hasImage: false, region: "us" as const }

const session = (grants: ReadonlyArray<Policy.Permission>) =>
	Effect.succeed({ ...sessionOf(grants), userId: VIEWER_ID })

const LOADED: SettingsAnswers = {
	org: Effect.succeed(ACME),
	roles: Effect.succeed(fixtureRoles()),
	members: Effect.succeed({ rows: fixtureMembers() }),
	invitations: Effect.succeed({ rows: fixtureInvitations() }),
	admins: Effect.succeed({ count: 2, firstAdminName: "Grace Hopper" }),
}
const ADMIN_LOADED: SettingsAnswers = { ...LOADED, session: session(ADMIN) }

const toAdmin = {
	memberId: "mem_grace",
	userId: "user_grace",
	name: "Grace Hopper",
	next: "admin",
	roleName: "Admin",
	ref: { _tag: "BuiltIn", clerkKey: "org:admin" },
} as const

type Case = readonly [string, SettingsAnswers, SettingsSeeds]

const STATES: ReadonlyArray<Case> = [
	["loading", { session: session(ADMIN), org: null }, {}],
	["no-org", { session: session(ADMIN), org: Effect.succeed(null) }, {}],
	[
		"members-loading",
		{ session: session(ADMIN), org: Effect.succeed(ACME), members: null, invitations: null },
		{},
	],
	[
		"members-failed",
		{
			session: session(ADMIN),
			org: Effect.succeed(ACME),
			members: Effect.fail(toLoadFailure(new Error("Clerk is down"))),
			invitations: null,
		},
		{},
	],
	["admin", ADMIN_LOADED, {}],
	["admin-more", { ...ADMIN_LOADED, members: Effect.succeed({ rows: fixtureMembers(), total: 12 }) }, {}],
	["member", { ...LOADED, session: session(MEMBER) }, {}],
	["role-unknown", { ...LOADED, session: Effect.fail(toLoadFailure(new Error("The API is down"))) }, {}],
	["confirm-admin", ADMIN_LOADED, { members: { pendingRole: { _tag: "Confirming", ...toAdmin } } }],
	["saving-admin", ADMIN_LOADED, { members: { pendingRole: { _tag: "Saving", ...toAdmin } } }],
	["invite-open", ADMIN_LOADED, { page: { isMembersInviteOpen: true } }],
	[
		"remove-open",
		ADMIN_LOADED,
		{ members: { removing: { id: "mem_grace", name: "Grace Hopper" }, isRemoveOpen: true } },
	],
	[
		"revoke-open",
		ADMIN_LOADED,
		{ members: { revoking: fixtureInvitations()[0] ?? null, isRevokeOpen: true } },
	],
]

describe("/settings Members parity", () => {
	it.each(STATES)("%s", async (name, answers, seeds) => {
		await expect(
			await componentHtml(
				seededSettingsPage({ ...seeds, page: { nowMs: MEMBERS_NOW, ...seeds.page } }),
				settingsFixtureProps({ tab: "members" }),
				settingsFixtureLayer(answers),
			),
		).toMatchFileSnapshot(`__parity__/tab-${name}.html`)
	})
})
