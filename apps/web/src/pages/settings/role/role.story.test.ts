// The Foldkit role editor's custom, built-in and members scene tests, on the native page.
import { CustomRoleResponse, RoleListResponse } from "@maple/domain/http"
import * as Policy from "@maple/domain/policy"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Component } from "effect/ui"
import { HtmlLocator } from "effect/ui/html/testing"
import { Array as Arr, Effect, String as Str } from "effect"
import { describe, expect, it } from "vitest"
import { ShowToast } from "../../../app-requests"
import { customRole, ON_CALL, STATUS_EDITOR } from "../roles/test-roles"
import { RetryRole, SaveRole } from "./commands"
import { RoleEditorMessage as Msg } from "./model"
import { argsOf, button, checkbox, given, LIST, MEMBER, run, story, text, tick } from "./scene"

describe("custom role editor", () => {
	it("a permission ticked counts as an unsaved change for the role's holders", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* story(ON_CALL.id)
					expect(s.subscriptions).toContain("blocking:false")
					s.send(tick("uptime_monitors:manage"))
					// Leaving the page now asks first.
					expect(s.subscriptions).toContain("blocking:true")
					const v = yield* given(ON_CALL.id, { model: s.model })
					v.expect(text("1 unsaved change")).toExist()
					v.expect(text("Applies to 3 members on their next request.")).toExist()
				}),
			),
		).resolves.toBeUndefined()

		// Save sends the drafts, and the saved role ends the unsaved changes
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* story(ON_CALL.id)
					s.send(tick("uptime_monitors:manage")).send(tick("ai:act"))
					const permissions = s.model.draft?.permissions ?? []
					s.send(Msg.ClickedSave()).expectExact(SaveRole)
					expect(argsOf(s)).toMatchObject({
						roleId: ON_CALL.id,
						payload: {
							name: ON_CALL.name,
							permissions: expect.arrayContaining(["uptime_monitors:manage"]),
						},
					})
					expect(argsOf(s)).toMatchObject({
						payload: { permissions: expect.not.arrayContaining(["ai:act"]) },
					})
					const saved = customRole({ ...ON_CALL, permissions, memberCount: ON_CALL.memberCount })
					s.resolve(SaveRole, Msg.SucceededSave({ role: saved })).expectExact(ShowToast)
					expect(argsOf(s)).toMatchObject({ type: "success", title: "On-call responder saved" })
					s.resolve(ShowToast, Component.noop)
					const v = yield* given(ON_CALL.id, { model: s.model })
					v.expect(text("unsaved change")).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined()

		// a save refused because another admin saved first stays refused, though the list has their version by now
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* story(ON_CALL.id)
					s.send(tick("uptime_monitors:manage"))
					s.loaded(
						"list",
						new RoleListResponse({
							...LIST,
							custom: Arr.map(LIST.custom, (role) =>
								role.id === ON_CALL.id
									? new CustomRoleResponse({ ...role, updatedAt: 5 })
									: role,
							),
						}),
					)
					s.send(Msg.ClickedSave()).expectExact(SaveRole)
					expect(argsOf(s)).toMatchObject({ expectedUpdatedAt: ON_CALL.updatedAt })
					s.resolve(SaveRole, Msg.FailedSave({ error: "Another admin saved this role." }))
					s.resolve(ShowToast, Component.noop)
				}),
			),
		).resolves.toBeUndefined()

		// a save that stored the role and then failed can be sent again, though nothing differs any more
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* story(ON_CALL.id)
					s.send(tick("uptime_monitors:manage"))
					const permissions = s.model.draft?.permissions ?? []
					const list = new RoleListResponse({
						...LIST,
						custom: Arr.map(LIST.custom, (role) =>
							role.id === ON_CALL.id
								? new CustomRoleResponse({ ...role, permissions, updatedAt: 5 })
								: role,
						),
					})
					s.send(Msg.ClickedSave()).loaded("list", list)
					s.resolve(SaveRole, Msg.FailedSave({ error: "Unavailable" }))
					s.resolve(ShowToast, Component.noop)
					const v = yield* given(ON_CALL.id, { model: s.model, list })
					v.expect(button("Save role")).toExist()
					s.send(Msg.ClickedSave()).expectExact(SaveRole)
					s.resolve(SaveRole, Msg.FailedSave({ error: "Unavailable" }))
					s.resolve(ShowToast, Component.noop)
				}),
			),
		).resolves.toBeUndefined()

		// ... and edited further, it saves over the version it stored itself
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* story(ON_CALL.id)
					s.send(tick("uptime_monitors:manage"))
					const permissions = s.model.draft?.permissions ?? []
					const list = new RoleListResponse({
						...LIST,
						custom: Arr.map(LIST.custom, (role) =>
							role.id === ON_CALL.id
								? new CustomRoleResponse({ ...role, permissions, updatedAt: 5 })
								: role,
						),
					})
					s.send(Msg.ClickedSave()).loaded("list", list)
					s.resolve(SaveRole, Msg.FailedSave({ error: "Unavailable" }))
					s.resolve(ShowToast, Component.noop)
					s.send(Msg.ChangedName({ value: "Responder" }))
					s.send(Msg.ClickedSave()).expectExact(SaveRole)
					expect(argsOf(s)).toMatchObject({ expectedUpdatedAt: 5, payload: { name: "Responder" } })
					s.resolve(SaveRole, Msg.FailedSave({ error: "Unavailable" }))
					s.resolve(ShowToast, Component.noop)
				}),
			),
		).resolves.toBeUndefined()

		// ... also when the list shows it only after a second failed save with other edits
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* story(ON_CALL.id)
					s.send(tick("uptime_monitors:manage"))
					const permissions = s.model.draft?.permissions ?? []
					s.send(Msg.ClickedSave())
					s.resolve(SaveRole, Msg.FailedSave({ error: "Unavailable" }))
					s.resolve(ShowToast, Component.noop)
					s.send(Msg.ChangedName({ value: "Responder" })).send(Msg.ClickedSave())
					s.resolve(SaveRole, Msg.FailedSave({ error: "Unavailable" }))
					s.resolve(ShowToast, Component.noop)
					const list = new RoleListResponse({
						...LIST,
						custom: Arr.map(LIST.custom, (role) =>
							role.id === ON_CALL.id
								? new CustomRoleResponse({ ...role, permissions, updatedAt: 5 })
								: role,
						),
					})
					s.loaded("list", list)
					s.send(Msg.ClickedSave()).expectExact(SaveRole)
					expect(argsOf(s)).toMatchObject({ expectedUpdatedAt: 5, payload: { name: "Responder" } })
					s.resolve(SaveRole, Msg.FailedSave({ error: "Unavailable" }))
					s.resolve(ShowToast, Component.noop)
				}),
			),
		).resolves.toBeUndefined()

		// nothing can be edited while the role saves: the saved role would replace the edit
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* story(ON_CALL.id)
					s.send(tick("uptime_monitors:manage")).send(Msg.ClickedSave())
					s.keepPending(SaveRole).send(Msg.ChangedName({ value: "Responder" }))
					const saving = s.model
					expect(saving.draft?.name).toBe(ON_CALL.name)
					s.resolve(SaveRole, Msg.FailedSave({ error: "Unavailable" }))
					s.resolve(ShowToast, Component.noop)
					const v = yield* given(ON_CALL.id, { model: saving })
					v.expect(HtmlLocator.role("textbox", { name: "Name" })).toBeDisabled()
					v.expect(checkbox(/^Read telemetry/u)).toHaveAttribute("aria-disabled", "true")
				}),
			),
		).resolves.toBeUndefined()

		// a failed save says why and keeps the drafts
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* story(ON_CALL.id)
					s.send(tick("uptime_monitors:manage")).send(Msg.ClickedSave()).expectExact(SaveRole)
					s.resolve(SaveRole, Msg.FailedSave({ error: "Someone changed this role." })).expectExact(
						ShowToast,
					)
					expect(argsOf(s)).toMatchObject({
						type: "error",
						title: "Couldn't save the role",
						description: "Someone changed this role.",
					})
					s.resolve(ShowToast, Component.noop)
					expect(s.model.isSaving).toBe(false)
					expect(s.model.draft?.permissions).toContain("uptime_monitors:manage")
				}),
			),
		).resolves.toBeUndefined()

		// Discard puts the role back as saved
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* story(ON_CALL.id)
					s.send(tick("uptime_monitors:manage")).send(Msg.ChangedName({ value: "Responder" }))
					const v = yield* given(ON_CALL.id, { model: s.model })
					v.expect(text("2 unsaved changes")).toExist()
					v.click(button("Discard"))
					v.expect(text("2 unsaved changes")).toBeAbsent()
					v.expect(HtmlLocator.role("textbox", { name: "Name" })).toHaveValue("On-call responder")
				}),
			),
		).resolves.toBeUndefined()

		// compared with Member, only what differs is marked, and the difference is summed up
		await expect(
			run(
				Effect.gen(function* () {
					const v = yield* given(ON_CALL.id)
					v.expect(text("Added", true)).toExist()
					v.expect(text(" added")).toExist()
					v.expect(text("Member has it too")).toExist()
				}),
			),
		).resolves.toBeUndefined()

		// permissions a custom role may not hold are not offered
		await expect(
			run(
				Effect.gen(function* () {
					const v = yield* given(ON_CALL.id)
					v.expect(text("Manage members", true)).toBeAbsent()
					v.expect(text("Manage billing", true)).toExist()
				}),
			),
		).resolves.toBeUndefined()

		// ticking a permission ticks what it needs, which stays ticked while it is
		await expect(
			run(
				Effect.gen(function* () {
					// Status page edits need telemetry too, so untick them first to free Read telemetry.
					const s = yield* story(STATUS_EDITOR.id)
					s.send(tick("status_pages:edit")).send(tick("telemetry:read"))
					expect(s.model.draft?.permissions).not.toContain("telemetry:read")
					s.send(tick("query:sql"))
					expect(s.model.draft?.permissions).toEqual(
						expect.arrayContaining(["telemetry:read", "query:sql"]),
					)
					const withSql = s.model
					s.send(tick("telemetry:read"))
					expect(s.model.draft?.permissions).toContain("telemetry:read")
					const v = yield* given(STATUS_EDITOR.id, { model: withSql })
					v.expect(checkbox(/^Read telemetry/u)).toHaveAttribute("aria-disabled", "true")
					v.expect(text("Required by Run raw SQL", true)).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("unticking a permission unticks what it alone had ticked, and keeps what was ticked by hand", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* story(STATUS_EDITOR.id)
					s.send(tick("status_pages:edit")).send(tick("telemetry:read"))
					s.send(tick("query:sql")).send(tick("query:sql"))
					expect(s.model.draft?.permissions).not.toContain("telemetry:read")
					s.send(tick("telemetry:read")).send(tick("query:sql")).send(tick("query:sql"))
					expect(s.model.draft?.permissions).toContain("telemetry:read")
				}),
			),
		).resolves.toBeUndefined()

		// a permission needed by several says how many more need it
		await expect(
			run(
				Effect.gen(function* () {
					const v = yield* given(ON_CALL.id)
					v.expect(text("Required by Run raw SQL and ")).toExist()
				}),
			),
		).resolves.toBeUndefined()

		// a name past the limit cannot be saved
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* story(ON_CALL.id)
					s.send(Msg.ChangedName({ value: Str.repeat(Policy.CUSTOM_ROLE_NAME_MAX + 1)("x") }))
					s.send(Msg.ClickedSave())
					expect(s.pending).toHaveLength(0)
					const v = yield* given(ON_CALL.id, { model: s.model })
					v.expect(button("Save role")).toHaveAttribute("disabled", "")
				}),
			),
		).resolves.toBeUndefined()

		// someone who cannot manage roles cannot tick a permission
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* story(ON_CALL.id, { grants: MEMBER })
					s.send(tick("uptime_monitors:manage"))
					expect(s.model.draft).toBeNull()
				}),
			),
		).resolves.toBeUndefined()
	})
})

it("built-in role", async () => {
	// opens read-only, with a way to duplicate it
	await expect(
		run(
			Effect.gen(function* () {
				const v = yield* given("engineer")
				v.expect(text("Duplicate it to make a custom role you can edit")).toExist()
				v.expect(button("Duplicate to customize")).toExist()
				v.expect(text("Manage alerts", true)).toExist()
				v.expect(checkbox(/Manage alerts/u)).toBeAbsent()
				v.expect(button("Save role")).toBeAbsent()
			}),
		),
	).resolves.toBeUndefined()

	// marks what it grants and what it doesn't, without controls
	await expect(
		run(
			Effect.gen(function* () {
				const v = yield* given("analyst")
				v.expect(text("Granted", true)).toExist()
				v.expect(text("Not granted", true)).toExist()
				v.expect(HtmlLocator.role("checkbox")).toBeAbsent()
			}),
		),
	).resolves.toBeUndefined()

	// Admin lists the permissions only Admin holds
	await expect(
		run(
			Effect.gen(function* () {
				const v = yield* given("admin")
				v.expect(text("Manage members", true)).toExist()
			}),
		),
	).resolves.toBeUndefined()

	// a built-in role offers no limit
	await expect(
		run(
			Effect.gen(function* () {
				const v = yield* given("engineer")
				v.expect(HtmlLocator.role("switch", { name: "Limit to namespaces" })).toBeAbsent()
				v.expect(text("Read telemetry in chosen namespaces")).toBeAbsent()
			}),
		),
	).resolves.toBeUndefined()
})

it("members tab", async () => {
	// a role nobody holds says how to assign it
	await expect(
		run(
			Effect.gen(function* () {
				const v = yield* given(STATUS_EDITOR.id, { model: { tab: "members" } })
				v.expect(text("No one holds Status page editor yet")).toExist()
				v.expect(HtmlLocator.role("link", { name: "Open Members page" })).toExist()
			}),
		),
	).resolves.toBeUndefined()

	// a failed read offers Try again, which keeps the unsaved edits
	await expect(
		run(
			Effect.gen(function* () {
				const v = yield* given(ON_CALL.id, { model: { tab: "members" } })
				v.loadFailed("members", toLoadFailure(new globalThis.Error("network")))
				v.expect(text("Couldn't load who holds it")).toExist()
				v.click(button("Try again")).expectExact(RetryRole)
				v.resolve(RetryRole, Component.noop)
			}),
		),
	).resolves.toBeUndefined()

	// picking the Members tab opens it; an unknown tab is ignored
	await expect(
		run(
			Effect.gen(function* () {
				const s = yield* story(STATUS_EDITOR.id)
				s.send(Msg.PickedTab({ value: "members" }))
				expect(s.model.tab).toBe("members")
				s.send(Msg.PickedTab({ value: "nope" }))
				expect(s.model.tab).toBe("members")
			}),
		),
	).resolves.toBeUndefined()
})
