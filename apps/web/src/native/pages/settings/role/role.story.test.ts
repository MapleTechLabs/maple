// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// The Foldkit role editor's custom, built-in and members scene tests, on the native page.
import * as Policy from "@maple/domain/policy"
import { Component } from "@effect/ui"
import { HtmlLocator } from "@effect/ui/html/testing"
import { Effect, String as Str } from "effect"
import { describe, expect, it } from "vitest"
import { ShowToast } from "../../../app-requests"
import { customRole, ON_CALL, STATUS_EDITOR } from "../roles/test-roles"
import { SaveRole } from "./commands"
import { RoleEditorMessage as Msg } from "./model"
import { argsOf, button, checkbox, given, MEMBER, run, story, text, tick } from "./scene"

describe("custom role editor", () => {
	it("a permission ticked counts as an unsaved change for the role's holders", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* story(ON_CALL.id)
					s.send(tick("uptime_monitors:manage"))
					const v = yield* given(ON_CALL.id, { model: s.model })
					v.expect(text("1 unsaved change")).toExist()
					v.expect(text("Applies to 3 members on their next request.")).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("Save sends the drafts, and the saved role ends the unsaved changes", async () => {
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
	})

	it("a failed save says why and keeps the drafts", async () => {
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
	})

	it("Discard puts the role back as saved", async () => {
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
	})

	it("compared with Member, only what differs is marked, and the difference is summed up", async () => {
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
	})

	it("permissions a custom role may not hold are not offered", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const v = yield* given(ON_CALL.id)
					v.expect(text("Manage members", true)).toBeAbsent()
					v.expect(text("Manage billing", true)).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("ticking a permission ticks what it needs, which stays ticked while it is", async () => {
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
	})

	it("a permission needed by several says how many more need it", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const v = yield* given(ON_CALL.id)
					v.expect(text("Required by Run raw SQL and ")).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a name past the limit cannot be saved", async () => {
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
	})

	it("someone who cannot manage roles cannot tick a permission", async () => {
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

describe("built-in role", () => {
	it("opens read-only, with a way to duplicate it", async () => {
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
	})

	it("marks what it grants and what it doesn't, without controls", async () => {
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
	})

	it("Admin lists the permissions only Admin holds", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const v = yield* given("admin")
					v.expect(text("Manage members", true)).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a built-in role offers no limit", async () => {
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
})

describe("members tab", () => {
	it("a role nobody holds says how to assign it", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const v = yield* given(STATUS_EDITOR.id, { model: { tab: "members" } })
					v.expect(text("No one holds Status page editor yet")).toExist()
					v.expect(HtmlLocator.role("link", { name: "Open Members page" })).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("picking the Members tab opens it; an unknown tab is ignored", async () => {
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
})
