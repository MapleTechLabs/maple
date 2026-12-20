import { Component } from "effect/ui"
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing"
import { Story } from "effect/ui/testing"
import { BillingCustomer, RoleMembersResponse } from "@maple/domain/http"
import * as Policy from "@maple/domain/policy"
import { Effect, type Scope, String as Str } from "effect"
import { describe, expect, it } from "vitest"
import { Navigate } from "../../../app-requests"
import { sessionOf, settingsFixtureProps } from "../page/fixtures"
import {
	ReadSettingsClock,
	SETTINGS_PAGE_ENTRY,
	SettingsPageMessage,
	SettingsPageNoDeps,
} from "../page/SettingsPage"
import { CreateRole } from "./commands"
import { fixtureRoleList, ON_CALL } from "./fixture-roles"
import { RolesTabMessage as Msg } from "./model"
import { RolesTab } from "./RolesTab"

const scene = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))
const button = (name: string) => HtmlLocator.role("button", { name })

const ADMIN = Policy.grantsOf(["org:admin"])
const ENGINEER = Policy.grantsOf(["org:engineer"])
const MEMBER = Policy.grantsOf(["org:member"])
const ANALYST = Policy.grantsOf(["org:analyst"])
/** A custom role holding `roles:manage`: the permission opens the controls, not the role. */
const ROLE_KEEPER: ReadonlyArray<Policy.Permission> = [...ANALYST, "roles:manage"]
const PLAIN = new BillingCustomer({ id: "org_parity", subscriptions: [] })

const ROLES = [
	["an admin", ADMIN],
	["an engineer", ENGINEER],
	["a member", MEMBER],
	["an analyst", ANALYST],
	["a custom role with roles:manage", ROLE_KEEPER],
] as const

const tabProps = (grants: ReadonlyArray<Policy.Permission>) => ({
	orgId: "org_parity",
	grants,
	isCreateOpen: false,
})

describe("/settings Roles grants", () => {
	it("gets an enabled Create role only with `roles:manage`", async () => {
		for (const [_name, grants] of ROLES) {
			await expect(
				scene(
					Effect.gen(function* () {
						const s = yield* HtmlScene.make(
							SettingsPageNoDeps,
							settingsFixtureProps({ tab: "roles" }),
						)
						s.given(SETTINGS_PAGE_ENTRY, { session: sessionOf(grants), customer: PLAIN })
						s.expect(button("Create role")).toBeDisabled(!Policy.can(grants, "roles:manage"))
					}),
				),
				String(_name),
			).resolves.toBeUndefined()
		}
	})

	it("opens the create dialog from the header only with `roles:manage`", async () => {
		for (const [_name, grants] of ROLES) {
			await expect(
				scene(
					Effect.gen(function* () {
						const s = yield* Story.make(
							SettingsPageNoDeps,
							settingsFixtureProps({ tab: "roles" }),
						)
						s.resolve(ReadSettingsClock, SettingsPageMessage.ReadClock({ nowMs: 0 }))
						s.loaded("session", sessionOf(grants))
						s.loaded("customer", PLAIN)
						s.send(SettingsPageMessage.ClickedCreateRole())
						expect(s.model.isRolesCreateOpen, String(_name)).toBe(
							Policy.can(grants, "roles:manage"),
						)
					}),
				),
				String(_name),
			).resolves.toBeUndefined()
		}
	})

	it("duplicates, deletes and creates roles only with `roles:manage`", async () => {
		for (const [_name, grants] of ROLES) {
			await expect(
				scene(
					Effect.gen(function* () {
						const can = Policy.can(grants, "roles:manage")
						const s = yield* Story.make(RolesTab, tabProps(grants))
						s.loaded("list", fixtureRoleList())
						s.send(Msg.PickedRowAction({ roleKey: "engineer", value: "duplicate" }))
						expect(s.model.isDuplicateOpen, String(_name)).toBe(can)
						s.send(Msg.PickedRowAction({ roleKey: ON_CALL.id, value: "delete" }))
						expect(s.model.isDeleteOpen, String(_name)).toBe(can)
						if (can) s.loaded("holders", new RoleMembersResponse({ members: [] }))
						s.send(Msg.ChangedName({ value: "Support" }))
						s.send(Msg.SubmittedCreate())
						expect(s.model.isCreating, String(_name)).toBe(can)
						if (can) s.resolve(CreateRole, Msg.FailedCreate({ error: "Taken" }))
					}),
				),
				String(_name),
			).resolves.toBeUndefined()
		}
	})

	it.each([
		["with `roles:manage`", ADMIN, "Edit"],
		["without it", MEMBER, "View"],
	] as const)("a custom role's first row action is %s: %s", async (_name, grants, label) => {
		await expect(
			scene(
				Effect.gen(function* () {
					const s = yield* Story.make(RolesTab, tabProps(grants))
					s.loaded("list", fixtureRoleList())
					s.send(
						Msg.PickedRowAction({ roleKey: ON_CALL.id, value: Str.toLowerCase(label) }),
					).expectExact(Navigate)
					expect(s.pending[0]?.command.args).toEqual({
						url: `/settings/roles/${ON_CALL.id}`,
						isReplace: false,
					})
					s.resolve(Navigate, Component.noop)
				}),
			),
		).resolves.toBeUndefined()
	})
})
