// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import * as Policy from "@maple/domain/policy"
import { Effect } from "effect"
import { defineNativePage } from "../../native/island"
import { ACME_ORG } from "../../native/pages/settings/general/fixtures"
import { fixtureKeys, VIEWER_ID } from "../../native/pages/settings/keys/fixture-keys"
import { fixtureInvitations, fixtureMembers } from "../../native/pages/settings/members/fixture-members"
import { fixtureDomains } from "../../native/pages/settings/domains/fixture-domains"
import { fixtureRoleHolders, fixtureRoleList, ON_CALL } from "../../native/pages/settings/roles/fixture-roles"
import {
	type SettingsAnswers,
	type SettingsSeeds,
	sessionOf,
	settingsIslandFixturePage,
} from "../../native/pages/settings/page/fixtures"
import { settingsPageSpec } from "../../native/pages/settings/page"
import type { SettingsTab } from "../../native/pages/settings/page/nav"
import { AppRoute } from "../../route"
import { nativeShellLab } from "../native-shell-lab"

// `/lab/settings-native?item=<state>`: the Effect UI /settings page inside the real shell, over
// fixtures, on the General tab (`/lab/settings-native-keys` holds Keys and MCP).

const ITEMS = [
	"general",
	"general-member",
	"general-dirty",
	"general-delete",
	"keys",
	"keys-member",
	"keys-loading",
	"keys-failed",
	"keys-revoke",
	"keys-roll",
	"keys-create",
	"mcp",
	"members",
	"members-member",
	"members-confirm",
	"members-invite",
	"roles",
	"roles-member",
	"roles-create",
	"roles-delete",
	"domains",
	"domains-empty",
	"domains-verify",
] as const
type Item = (typeof ITEMS)[number]

const ADMIN = Policy.grantsOf(["org:admin"])
const MEMBER = Policy.grantsOf(["org:member"])

const answers = (
	grants: ReadonlyArray<Policy.Permission>,
	keys?: SettingsAnswers["keys"],
): SettingsAnswers => ({
	session: Effect.succeed({ ...sessionOf(grants), userId: VIEWER_ID }),
	org: Effect.succeed(ACME_ORG),
	admins: Effect.succeed({ count: 2, firstAdminName: "Ada Lovelace" }),
	keys: keys === undefined ? { _tag: "Rows", rows: fixtureKeys() } : keys,
})

const grafana = fixtureKeys()[1] ?? null

/** The Members tab's reads over `answers`: the cast, two invitations and an on-call custom role. */
const withMembers = (base: SettingsAnswers): SettingsAnswers => ({
	...base,
	roles: Effect.succeed(fixtureRoleList()),
	members: Effect.succeed({ rows: fixtureMembers() }),
	invitations: Effect.succeed({ rows: fixtureInvitations() }),
})

const GRACE_TO_ADMIN = {
	_tag: "Confirming",
	memberId: "mem_grace",
	userId: "user_grace",
	name: "Grace Hopper",
	next: "admin",
	roleName: "Admin",
	ref: { _tag: "BuiltIn", clerkKey: "org:admin" },
} as const

const stateOf = (item: Item): readonly [SettingsTab, SettingsAnswers, SettingsSeeds] => {
	switch (item) {
		case "general":
			return ["general", answers(ADMIN), {}]
		case "general-member":
			return ["general", answers(MEMBER), {}]
		case "general-dirty":
			return [
				"general",
				answers(ADMIN),
				{
					general: {
						name: { edits: { value: "Acme Retail", committedOver: null }, inFlight: null },
					},
				},
			]
		case "general-delete":
			return ["general", answers(ADMIN), { general: { isDeleteOpen: true, confirmText: "Acme" } }]
		case "keys":
			return ["keys", answers(ADMIN), {}]
		case "keys-member":
			return ["keys", answers(MEMBER), {}]
		case "keys-loading":
			return ["keys", answers(ADMIN, null), {}]
		case "keys-failed":
			return ["keys", answers(ADMIN, { _tag: "Unavailable" }), {}]
		case "keys-revoke":
			return ["keys", answers(ADMIN), { keys: { revoking: grafana, isRevokeOpen: true } }]
		case "keys-roll":
			return ["keys", answers(ADMIN), { keys: { rolling: grafana } }]
		case "keys-create":
			return ["keys", answers(ADMIN), { page: { keysCreate: "standard" } }]
		case "mcp":
			return ["mcp", answers(ADMIN), {}]
		case "members":
			return ["members", withMembers(answers(ADMIN)), {}]
		case "members-member":
			return ["members", withMembers(answers(MEMBER)), {}]
		case "members-confirm":
			return ["members", withMembers(answers(ADMIN)), { members: { pendingRole: GRACE_TO_ADMIN } }]
		case "roles":
			return ["roles", withMembers(answers(ADMIN)), {}]
		case "roles-member":
			return ["roles", withMembers(answers(MEMBER)), {}]
		case "roles-create":
			return ["roles", withMembers(answers(ADMIN)), { page: { isRolesCreateOpen: true } }]
		case "roles-delete":
			return [
				"roles",
				{ ...withMembers(answers(ADMIN)), holders: Effect.succeed(fixtureRoleHolders()) },
				{
					roles: {
						deleting: { id: ON_CALL.id, name: ON_CALL.name, memberCount: ON_CALL.memberCount },
						isDeleteOpen: true,
					},
				},
			]
		case "domains":
			return ["domains", { ...answers(ADMIN), domains: Effect.succeed(fixtureDomains()) }, {}]
		case "domains-empty":
			return ["domains", { ...answers(ADMIN), domains: Effect.succeed([]) }, {}]
		case "domains-verify":
			return [
				"domains",
				{ ...answers(ADMIN), domains: Effect.succeed(fixtureDomains()) },
				{
					domains: {
						verifying: {
							id: "dom_staging",
							name: "staging.acme.dev",
							step: "code",
							email: "ops@staging.acme.dev",
						},
					},
				},
			]
		case "members-invite":
			return ["members", withMembers(answers(ADMIN)), { page: { isMembersInviteOpen: true } }]
	}
}

/** Hosted (Clerk) mode whatever the dev build's auth mode: the session decides the tabs, as in prod. */
const CLERK_SPEC: typeof settingsPageSpec = {
	...settingsPageSpec,
	props: (route, envelope) => ({
		...settingsPageSpec.props(route, envelope),
		context: { ...envelope.context, requiresSession: true },
	}),
}

/** The page on one tab's states: `route` is fixed per entry, so each tab gets its own lab path. */
export const settingsNativeLab = <const I extends Item>(
	tab: SettingsTab,
	path: string,
	items: readonly [I, ...ReadonlyArray<I>],
) =>
	nativeShellLab("SettingsPage", {
		path,
		items,
		route: AppRoute.Settings({ search: { tab } }),
		orgId: "org_lab_settings",
		page: (item) => {
			const [, data, seeds] = stateOf(item)
			return defineNativePage("SettingsPage", settingsIslandFixturePage(data, seeds), CLERK_SPEC)
		},
	})

export const lab = settingsNativeLab("general", "/lab/settings-native", [
	"general",
	"general-member",
	"general-dirty",
	"general-delete",
])
