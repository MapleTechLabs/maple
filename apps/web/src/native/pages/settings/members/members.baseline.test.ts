// Baselines: the Foldkit /settings Members tab's HTML (in the page) per state, in Clerk mode.
import { describe, expect, it, vi } from "vitest"
import type { Model } from "../../../../page/settings/model"
import type * as MembersModel from "../../../../page/settings/members/model"

// The Foldkit page reads the auth mode once, when its module loads: set Clerk mode, then load it.
vi.stubEnv("VITE_MAPLE_AUTH_MODE", "clerk")
const Dialog = await import("@maple/views/ui/dialog")
const { Message: MembersMessage } = await import("../../../../page/settings/members/model")
const { Message } = await import("../../../../page/settings/message")
const { ADMIN, BASELINE_NOW, MEMBER, entered, pageHtml, sessionFailed, settled, steps } =
	await import("../page/baseline-support")
const { fixtureInvitations, fixtureMembers, fixtureRoles, VIEWER_ID } = await import("./fixture-members")
const { Result } = await import("effect")
const { toLoadFailure } = await import("@maple/views/data/load-failure")

const members = (message: typeof MembersMessage.Type) => Message.GotMembersMessage({ message })
const ORG = members(MembersMessage.CompletedFetchOrganization({ name: "Acme" }))
const ROLES = members(MembersMessage.CompletedFetchRoles({ result: Result.succeed(fixtureRoles()) }))
const MEMBERS = (total = 5) =>
	members(
		MembersMessage.CompletedFetchMembers({
			page: 1,
			generation: 0,
			result: Result.succeed({ rows: fixtureMembers(), total }),
		}),
	)
const INVITATIONS = members(
	MembersMessage.CompletedFetchInvitations({
		page: 1,
		generation: 0,
		result: Result.succeed({ rows: fixtureInvitations(), total: 2 }),
	}),
)
const ADMIN_NAME = members(MembersMessage.CompletedFetchAdminName({ name: "Grace Hopper" }))

/** The open Members tab's Model, patched: for states only a select or a menu reaches. */
const patched = (model: Model, patch: (tab: MembersModel.Model) => Partial<MembersModel.Model>): Model =>
	model.tab?._tag === "Members"
		? { ...model, tab: { _tag: "Members", model: { ...model.tab.model, ...patch(model.tab.model) } } }
		: model

const at = (grants: typeof ADMIN) => settled({ tab: "members" }, { grants, userId: VIEWER_ID })
const admin = steps(at(ADMIN), [ORG, ROLES, MEMBERS(), INVITATIONS])
const toAdmin = {
	memberId: "mem_grace",
	userId: "user_grace",
	name: "Grace Hopper",
	next: "admin",
	roleName: "Admin",
	ref: { _tag: "BuiltIn", clerkKey: "org:admin" },
} as const

const STATES: ReadonlyArray<readonly [string, Model]> = [
	["loading", at(ADMIN)],
	["no-org", steps(at(ADMIN), [members(MembersMessage.CompletedFetchOrganization({ name: null }))])],
	["members-loading", steps(at(ADMIN), [ORG])],
	[
		"members-failed",
		steps(at(ADMIN), [
			ORG,
			members(
				MembersMessage.CompletedFetchMembers({
					page: 1,
					generation: 0,
					result: Result.fail(toLoadFailure(new Error("Clerk is down"))),
				}),
			),
		]),
	],
	["admin", admin],
	["admin-more", steps(at(ADMIN), [ORG, ROLES, MEMBERS(12), INVITATIONS])],
	["member", steps(at(MEMBER), [ORG, ROLES, MEMBERS(), ADMIN_NAME])],
	[
		"role-unknown",
		steps(entered({ tab: "members" }), [
			Message.ReadClock({ nowMs: BASELINE_NOW }),
			sessionFailed,
			ORG,
			ROLES,
			MEMBERS(),
		]),
	],
	["confirm-admin", patched(admin, () => ({ pendingRole: { _tag: "Confirming", ...toAdmin } }))],
	["saving-admin", patched(admin, () => ({ pendingRole: { _tag: "Saving", ...toAdmin } }))],
	["invite-open", steps(admin, [members(MembersMessage.ClickedInvite())])],
	[
		"remove-open",
		patched(admin, (tab) => ({
			removing: { id: "mem_grace", name: "Grace Hopper" },
			removeDialog: Dialog.open(tab.removeDialog).model,
		})),
	],
	[
		"revoke-open",
		patched(admin, (tab) => ({
			revoking: fixtureInvitations()[0] ?? null,
			revokeDialog: Dialog.open(tab.revokeDialog).model,
		})),
	],
]

describe("Foldkit /settings Members baselines", () => {
	it.each(STATES)("%s", async (name, model) => {
		await expect(await pageHtml(model)).toMatchFileSnapshot(`__parity__/tab-${name}.html`)
	})
})
