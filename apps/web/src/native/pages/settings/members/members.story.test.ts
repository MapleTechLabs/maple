// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Component } from "@effect/ui"
import { HtmlScene } from "@effect/ui/html/testing"
import { Locator, Story } from "@effect/ui/testing"
import * as Policy from "@maple/domain/policy"
import { Array as Arr, Effect, type Scope } from "effect"
import { describe, expect, it } from "vitest"
import { Navigate, ShowToast } from "../../../app-requests"
import { InviteMember, ResendInvitation, SetMemberRole, TrackMemberInvited } from "./commands"
import { fixtureInvitations, fixtureMembers, fixtureRoles, MEMBERS_NOW, ON_CALL } from "./fixture-members"
import { MembersTab } from "./MembersTab"
import { MANAGE_ROLES, MembersTabEvents, MembersTabMessage as Msg } from "./model"

const story = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

const ADMIN = Policy.grantsOf(["org:admin"])
const ACME = { id: "org_parity", name: "Acme", hasImage: false, region: "us" as const }
const props = (isInviteOpen = false) => ({
	orgId: "org_parity",
	grants: ADMIN,
	isKnownMember: true,
	nowMs: MEMBERS_NOW,
	timeZone: "UTC",
	isInviteOpen,
})
const page = <Row>(rows: ReadonlyArray<Row>) => ({ rows, total: rows.length, page: 1 })

const loaded = (isInviteOpen = false) =>
	Effect.gen(function* () {
		const s = yield* Story.make(MembersTab, props(isInviteOpen))
		s.loaded("org", ACME)
		s.loaded("roles", fixtureRoles())
		s.loaded("members", [page(fixtureMembers())])
		s.loaded("invitations", [page(fixtureInvitations())])
		return s
	})

const argsOf = (s: { readonly pending: ReadonlyArray<{ readonly command: { readonly args: unknown } }> }) =>
	s.pending[0]?.command.args

const GRACE_TO_ADMIN = {
	memberId: "mem_grace",
	userId: "user_grace",
	name: "Grace Hopper",
	next: "admin",
	roleName: "Admin",
	ref: { _tag: "BuiltIn", clerkKey: "org:admin" },
} as const

describe("Members tab", () => {
	it("a custom role saves at once through the roles API, then names it", () =>
		story(
			Effect.gen(function* () {
				const s = yield* loaded()
				s.send(Msg.PickedRole({ memberId: "mem_grace", value: ON_CALL.id })).expectExact(
					SetMemberRole,
				)
				expect(argsOf(s)).toMatchObject({
					userId: "user_grace",
					ref: { _tag: "Custom", id: ON_CALL.id },
				})
				expect(s.model.pendingRole?._tag).toBe("Applying")
				s.resolve(
					SetMemberRole,
					Msg.SucceededRoleChange({
						...GRACE_TO_ADMIN,
						next: ON_CALL.id,
						roleName: ON_CALL.name,
						ref: { _tag: "Custom", id: ON_CALL.id },
					}),
				)
				expect(argsOf(s)).toMatchObject({ title: "Grace Hopper now holds On-call responder" })
				s.resolve(ShowToast, Component.noop)
				expect(s.model.pendingRole).toBeNull()
			}),
		))

	it("making someone an admin asks on the strip first, and a failed save goes back to it", () =>
		story(
			Effect.gen(function* () {
				const s = yield* loaded()
				s.send(Msg.PickedRole({ memberId: "mem_grace", value: "admin" })).expectNone()
				expect(s.model.pendingRole?._tag).toBe("Confirming")
				s.send(Msg.ClickedConfirmRole()).expectExact(SetMemberRole).keepPending(SetMemberRole)
				expect(s.model.pendingRole?._tag).toBe("Saving")
				// A second pick for the member while it saves is dropped.
				s.send(Msg.PickedRole({ memberId: "mem_grace", value: "member" }))
				expect(s.pending).toHaveLength(1)
				s.resolve(SetMemberRole, Msg.FailedRoleChange({ ...GRACE_TO_ADMIN, error: "Clerk is down" }))
				s.resolve(ShowToast, Component.noop)
				expect(s.model.pendingRole?._tag).toBe("Confirming")
				s.send(Msg.ClickedCancelRole())
				expect(s.model.pendingRole).toBeNull()
			}),
		))

	it("Manage roles in the picker opens the Roles tab", () =>
		story(
			Effect.gen(function* () {
				const s = yield* loaded()
				s.send(Msg.PickedRole({ memberId: "mem_grace", value: MANAGE_ROLES })).expectExact(Navigate)
				expect(argsOf(s)).toEqual({ url: "/settings/roles", isReplace: false })
				s.resolve(Navigate, Component.noop)
				expect(s.model.pendingRole).toBeNull()
			}),
		))

	it("the invite dialog stays open while the invite is out, then closes, resets and tracks the event", () =>
		story(
			Effect.gen(function* () {
				const s = yield* loaded(true)
				s.send(Msg.ChangedInviteEmail({ value: "  new@acme.test " }))
				s.send(Msg.ChangedInviteRole({ value: "org:engineer" }))
				s.send(Msg.SubmittedInvite()).expectExact(InviteMember).keepPending(InviteMember)
				expect(argsOf(s)).toEqual({ email: "new@acme.test", role: "org:engineer" })
				s.send(Msg.ClosedInvite())
				expect(s.pending).toHaveLength(1)
				s.resolve(
					InviteMember,
					Msg.SucceededInvite({ email: "new@acme.test", role: "org:engineer" }),
				).emitted(MembersTabEvents.ClosedInvite())
				expect(s.model.inviteEmail).toBe("")
				expect(s.model.inviteRole).toBe("org:member")
				// The product event names the invited role.
				expect(Arr.map(s.pending, (p) => p.command.args)).toContainEqual({ role: "org:engineer" })
				s.resolve(ShowToast, Component.noop)
				s.resolve(TrackMemberInvited, Component.noop)
			}),
		))

	it("Resend runs once per invitation until it settles", () =>
		story(
			Effect.gen(function* () {
				const s = yield* loaded()
				s.send(Msg.PickedInvitationAction({ invitationId: "inv_dijkstra", value: "resend" }))
					.expectExact(ResendInvitation)
					.keepPending(ResendInvitation)
				s.send(Msg.PickedInvitationAction({ invitationId: "inv_dijkstra", value: "resend" }))
				expect(s.pending).toHaveLength(1)
				s.resolve(
					ResendInvitation,
					Msg.SettledResend({
						id: "inv_dijkstra",
						email: "edsger@acme.test",
						isRevoked: true,
						error: null,
					}),
				)
				expect(argsOf(s)).toMatchObject({
					type: "success",
					title: "Invitation resent to edsger@acme.test",
				})
				s.resolve(ShowToast, Component.noop)
				expect(s.model.resending).toEqual([])
			}),
		))

	it("a custom role reads by name, one the list no longer has reads Custom, and none reads No role", async () => {
		await expect(
			story(
				Effect.gen(function* () {
					const gone = {
						...fixtureMembers()[1]!,
						id: "mem_gone",
						role: "org:custom",
						customRoleId: "role_gone00000000",
					}
					const s = yield* HtmlScene.make(MembersTab, {
						...props(),
						grants: Policy.grantsOf(["org:member"]),
					})
					s.loaded("org", ACME)
					s.loaded("roles", fixtureRoles())
					s.loaded("members", [page([...fixtureMembers(), gone])])
					s.loaded("admins", { count: 1, firstAdminName: null })
					s.expect(Locator.text("On-call responder")).toExist()
					s.expect(Locator.text("Custom")).toExist()
					s.expect(Locator.text("No role")).toExist()
					s.expect(Locator.text("Holds no permissions until an admin picks a role.")).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})
})
