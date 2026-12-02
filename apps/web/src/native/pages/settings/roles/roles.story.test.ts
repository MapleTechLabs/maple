// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Component } from "@effect/ui"
import { HtmlScene } from "@effect/ui/html/testing"
import { Locator, Story } from "@effect/ui/testing"
import * as Policy from "@maple/domain/policy"
import { Array as Arr, Effect, type Scope } from "effect"
import { describe, expect, it } from "vitest"
import { roleEntries } from "../../../../page/settings/roles/roles"
import { Navigate, ShowToast } from "../../../app-requests"
import { CreateRole, DeleteRole } from "./commands"
import { CHECKOUT_TEAM, fixtureRoleHolders, fixtureRoleList, ON_CALL, STATUS_EDITOR } from "./fixture-roles"
import { reassignOptions, RolesTabEvents, RolesTabMessage as Msg } from "./model"
import { RolesTab } from "./RolesTab"

const story = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))
const ADMIN = Policy.grantsOf(["org:admin"])
const props = (isCreateOpen = false) => ({ orgId: "org_parity", grants: ADMIN, isCreateOpen })
const argsOf = (s: { readonly pending: ReadonlyArray<{ readonly command: { readonly args: unknown } }> }) =>
	s.pending[0]?.command.args

const loaded = (isCreateOpen = false) =>
	Effect.gen(function* () {
		const s = yield* Story.make(RolesTab, props(isCreateOpen))
		s.loaded("list", fixtureRoleList())
		return s
	})

describe("Roles tab", () => {
	it("built-in roles come first in their order, then the organization's own", async () => {
		await expect(
			story(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(RolesTab, props())
					s.loaded("list", fixtureRoleList())
					yield* Effect.forEach(
						["Analyst", "Member", "Engineer", "Admin", CHECKOUT_TEAM.name],
						(name) => Effect.sync(() => s.expect(Locator.text(name)).toExist()),
					)
					s.expect(Locator.text("2 namespaces")).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("Duplicate opens a copy that starts from the role, and a created role opens in its editor", () =>
		story(
			Effect.gen(function* () {
				const s = yield* loaded()
				s.send(Msg.PickedRowAction({ roleKey: CHECKOUT_TEAM.id, value: "duplicate" }))
				expect(s.model).toMatchObject({
					isDuplicateOpen: true,
					name: "Checkout team copy",
					template: CHECKOUT_TEAM.id,
				})
				s.send(Msg.SubmittedCreate()).expectExact(CreateRole)
				// A copy of a role limited to namespaces stays limited to them.
				expect(argsOf(s)).toMatchObject({
					name: "Checkout team copy",
					namespaces: ["checkout", "payments"],
				})
				s.resolve(
					CreateRole,
					Msg.SucceededCreate({ key: "role_new000000000", name: "Checkout team copy" }),
				)
					.emitted(RolesTabEvents.ClosedCreate())
					.expectExact(Navigate)
				expect(argsOf(s)).toMatchObject({
					url: "/settings/roles/role_new000000000",
					toast: { type: "success", title: "Checkout team copy created" },
				})
				s.resolve(Navigate, Component.noop)
				expect(s.model.isDuplicateOpen).toBe(false)
			}),
		))

	it("a failed create is said in the dialog, which stays open; typing clears it", () =>
		story(
			Effect.gen(function* () {
				const s = yield* loaded(true)
				s.send(Msg.ChangedName({ value: ON_CALL.name }))
				s.send(Msg.SubmittedCreate()).expectExact(CreateRole)
				expect(argsOf(s)).toMatchObject({ permissions: [], namespaces: [] })
				s.resolve(CreateRole, Msg.FailedCreate({ error: "A role with that name exists" }))
				expect(s.model.createError).toBe("A role with that name exists")
				s.send(Msg.ClosedCreate()).emitted(RolesTabEvents.ClosedCreate())
				s.send(Msg.ChangedName({ value: "On-call" }))
				expect(s.model.createError).toBeNull()
			}),
		))

	it("a nameless role cannot be submitted", () =>
		story(
			Effect.gen(function* () {
				const s = yield* loaded(true)
				s.send(Msg.ChangedName({ value: "   " }))
				s.send(Msg.SubmittedCreate()).expectNone()
				expect(s.model.isCreating).toBe(false)
			}),
		))

	it("deleting a role people hold reads who, and moves them to Member unless another is picked", () =>
		story(
			Effect.gen(function* () {
				const s = yield* loaded()
				s.send(Msg.PickedRowAction({ roleKey: ON_CALL.id, value: "delete" }))
				s.loaded("holders", fixtureRoleHolders())
				s.send(Msg.ClickedConfirmDelete()).expectExact(DeleteRole)
				expect(argsOf(s)).toEqual({
					roleId: ON_CALL.id,
					name: ON_CALL.name,
					reassignTo: { _tag: "BuiltIn", clerkKey: "org:member" },
				})
				s.resolve(DeleteRole, Msg.SucceededDelete({ name: ON_CALL.name })).expectExact(ShowToast)
				expect(argsOf(s)).toMatchObject({ type: "success", title: "On-call responder deleted" })
				s.resolve(ShowToast, Component.noop)
				expect(s.model.isDeleteOpen).toBe(false)
			}),
		))

	it("a role nobody holds deletes with no reassignment", () =>
		story(
			Effect.gen(function* () {
				const s = yield* loaded()
				s.send(Msg.PickedRowAction({ roleKey: STATUS_EDITOR.id, value: "delete" }))
				s.send(Msg.ClickedConfirmDelete()).expectExact(DeleteRole)
				expect(argsOf(s)).toMatchObject({ reassignTo: null })
				s.resolve(DeleteRole, Msg.FailedDelete({ name: STATUS_EDITOR.name, error: "down" }))
				s.resolve(ShowToast, Component.noop)
				// The dialog stays open with its role so the admin can try again.
				expect(s.model.isDeleteOpen).toBe(true)
			}),
		))

	it("a deleted role's members may move to any other role but Admin", () => {
		const entries = roleEntries(fixtureRoleList())
		const keys = Arr.map(
			reassignOptions({ deleting: { id: ON_CALL.id, name: "", memberCount: 3 } }, entries),
			(r) => r.key,
		)
		expect(keys).not.toContain("admin")
		expect(keys).not.toContain(ON_CALL.id)
		expect(keys).toContain("member")
	})
})
