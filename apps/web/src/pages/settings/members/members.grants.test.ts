import { HtmlLocator, HtmlScene } from "effect/ui/html/testing"
import { Component } from "effect/ui"
import { Locator, Story } from "effect/ui/testing"
import { BillingCustomer } from "@maple/domain/http"
import * as Policy from "@maple/domain/policy"
import { Effect, type Scope } from "effect"
import { describe, expect, it } from "vitest"
import { sessionOf, settingsFixtureProps } from "../page/fixtures"
import {
	ReadSettingsClock,
	SETTINGS_PAGE_ENTRY,
	SettingsPageMessage,
	SettingsPageNoDeps,
} from "../page/SettingsPage"
import { fixtureInvitations, fixtureMembers, fixtureRoles, MEMBERS_NOW, VIEWER_ID } from "./fixture-members"
import { ShowToast } from "../../../app-requests"
import { InviteMember } from "./commands"
import { MembersTab } from "./MembersTab"
import { MembersTabMessage as Msg } from "./model"

const scene = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))
const button = (name: string) => HtmlLocator.role("button", { name })

const ADMIN = Policy.grantsOf(["org:admin"])
const ENGINEER = Policy.grantsOf(["org:engineer"])
const MEMBER = Policy.grantsOf(["org:member"])
const ANALYST = Policy.grantsOf(["org:analyst"])
/** A custom role holding `members:manage` and little else: the permission opens the controls, not the role. */
const PEOPLE_OPS: ReadonlyArray<Policy.Permission> = [...ANALYST, "members:manage"]
const ACME = { id: "org_parity", name: "Acme", hasImage: false, imageUrl: "", region: "us" as const }
const PLAIN = new BillingCustomer({ id: "org_parity", subscriptions: [] })
const PAGE_MODEL = SETTINGS_PAGE_ENTRY

const ROLES = [
	["an admin", ADMIN],
	["an engineer", ENGINEER],
	["a member", MEMBER],
	["an analyst", ANALYST],
	["a custom role with members:manage", PEOPLE_OPS],
] as const

const tabProps = (grants: ReadonlyArray<Policy.Permission>) => ({
	orgId: "org_parity",
	grants,
	isKnownMember: true,
	nowMs: MEMBERS_NOW,
	timeZone: "UTC",
	isInviteOpen: false,
})

const page = <Row>(rows: ReadonlyArray<Row>) => ({ rows, total: rows.length, page: 1 })

const loadedTab = (grants: ReadonlyArray<Policy.Permission>) =>
	Effect.gen(function* () {
		const s = yield* HtmlScene.make(MembersTab, tabProps(grants))
		s.loaded("org", ACME)
		s.loaded("roles", fixtureRoles())
		s.loaded("members", [page(fixtureMembers())])
		if (Policy.can(grants, "members:manage")) s.loaded("invitations", [page(fixtureInvitations())])
		else s.loaded("admins", { count: 2, firstAdminName: "Grace Hopper" })
		return s
	})

describe("/settings Members grants", () => {
	it("gets role pickers and the invitations list only with `members:manage`", async () => {
		for (const [_name, grants] of ROLES) {
			await expect(
				scene(
					Effect.gen(function* () {
						const s = yield* loadedTab(grants)
						const picker = HtmlLocator.role("combobox", { name: "Role of Grace Hopper" })
						const invitations = Locator.text("edsger@acme.test")
						const notice = Locator.text("Ask Grace Hopper", { exact: false })
						if (Policy.can(grants, "members:manage")) {
							s.expect(picker).toExist()
							s.expect(invitations).toExist()
							s.expect(notice).toBeAbsent()
						} else {
							s.expect(picker).toBeAbsent()
							s.expect(invitations).toBeAbsent()
							s.expect(notice).toExist()
						}
						// Nobody re-roles themselves.
						s.expect(HtmlLocator.role("combobox", { name: "Role of Ada Lovelace" })).toBeAbsent()
					}),
				),
				String(_name),
			).resolves.toBeUndefined()
		}
	})

	it("gets an enabled Invite member only with `members:manage`", async () => {
		for (const [_name, grants] of ROLES) {
			await expect(
				scene(
					Effect.gen(function* () {
						const s = yield* HtmlScene.make(
							SettingsPageNoDeps,
							settingsFixtureProps({ tab: "members" }),
						)
						s.given(PAGE_MODEL, { session: sessionOf(grants), customer: PLAIN })
						s.expect(button("Invite member")).toBeDisabled(!Policy.can(grants, "members:manage"))
					}),
				),
				String(_name),
			).resolves.toBeUndefined()
		}
	})

	it("opens the invite dialog from the header only with `members:manage`", async () => {
		for (const [_name, grants] of ROLES) {
			await expect(
				scene(
					Effect.gen(function* () {
						const s = yield* Story.make(
							SettingsPageNoDeps,
							settingsFixtureProps({ tab: "members" }),
						)
						s.resolve(ReadSettingsClock, SettingsPageMessage.ReadClock({ nowMs: 0 }))
						s.loaded("session", { ...sessionOf(grants), userId: VIEWER_ID })
						s.loaded("customer", PLAIN)
						s.send(SettingsPageMessage.ClickedInviteMember())
						expect(s.model.isMembersInviteOpen, String(_name)).toBe(
							Policy.can(grants, "members:manage"),
						)
					}),
				),
				String(_name),
			).resolves.toBeUndefined()
		}
	})

	it("removes, re-roles and invites only with `members:manage`", async () => {
		for (const [_name, grants] of ROLES) {
			await expect(
				scene(
					Effect.gen(function* () {
						const s = yield* Story.make(MembersTab, tabProps(grants))
						s.loaded("org", ACME)
						s.loaded("roles", fixtureRoles())
						s.loaded("members", [page(fixtureMembers())])
						// Only a manager reads invitations (Clerk refuses the rest); the others read the admins.
						if (Policy.can(grants, "members:manage"))
							s.loaded("invitations", [page(fixtureInvitations())])
						else s.loaded("admins", { count: 2, firstAdminName: "Grace Hopper" })
						const can = Policy.can(grants, "members:manage")
						s.send(Msg.PickedMemberAction({ memberId: "mem_grace" }))
						expect(s.model.isRemoveOpen, String(_name)).toBe(can)
						s.send(Msg.PickedRole({ memberId: "mem_grace", value: "admin" }))
						expect(s.model.pendingRole?._tag ?? null, String(_name)).toBe(
							can ? "Confirming" : null,
						)
						s.send(Msg.ChangedInviteEmail({ value: "new@acme.test" }))
						s.send(Msg.SubmittedInvite())
						expect(s.model.isInviting, String(_name)).toBe(can)
						if (can) {
							s.resolve(InviteMember, Msg.FailedInvite({ error: "Clerk is down" }))
							s.resolve(ShowToast, Component.noop)
						}
					}),
				),
				String(_name),
			).resolves.toBeUndefined()
		}
	})

	it("an admin cannot remove or re-role themselves", async () => {
		await expect(
			scene(
				Effect.gen(function* () {
					const s = yield* Story.make(MembersTab, tabProps(ADMIN))
					s.loaded("org", ACME)
					s.loaded("roles", fixtureRoles())
					s.loaded("members", [page(fixtureMembers())])
					s.loaded("invitations", [page(fixtureInvitations())])
					s.send(Msg.PickedMemberAction({ memberId: "mem_ada" }))
					expect(s.model.isRemoveOpen).toBe(false)
					s.send(Msg.PickedRole({ memberId: "mem_ada", value: "member" })).expectNone()
					expect(s.model.pendingRole).toBeNull()
				}),
			),
		).resolves.toBeUndefined()
	})
})
