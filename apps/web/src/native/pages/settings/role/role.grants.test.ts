// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// Every `roles:manage` check the Foldkit role editor made, on the native page: editing, saving,
// the namespace limit and duplicating a built-in role.
import * as Policy from "@maple/domain/policy"
import { Component } from "@effect/ui"
import { HtmlLocator } from "@effect/ui/html/testing"
import { Effect } from "effect"
import { describe, expect, it } from "vitest"
import { Navigate } from "../../../app-requests"
import { ON_CALL } from "../roles/test-roles"
import { DuplicateRole, SaveRole } from "./commands"
import { CLOSED_CREATE, RoleEditorMessage as Msg } from "./model"
import { argsOf, button, CHECKOUT, given, MEMBER, run, story, text, tick } from "./scene"

const DENIAL = Policy.denialFor("roles:manage").message
const ANALYST = Policy.grantsOf(["org:analyst"])
const NAME = HtmlLocator.role("textbox", { name: "Name" })

describe("role editor grants", () => {
	it("an admin edits a custom role: checkboxes, an editable name, no denial", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const v = yield* given(ON_CALL.id)
					v.expect(HtmlLocator.role("checkbox", { name: /Manage billing/u })).toExist()
					v.expect(NAME).toExist()
					v.expect(text(DENIAL)).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a member reads a custom role: marks, a disabled name and who may change it", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const v = yield* given(ON_CALL.id, { grants: MEMBER })
					v.expect(HtmlLocator.role("checkbox")).toBeAbsent()
					v.expect(NAME).toHaveAttribute("disabled", "")
					v.expect(text(DENIAL)).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("an analyst, who holds no permission, reads it like a member", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const v = yield* given(ON_CALL.id, { grants: ANALYST })
					v.expect(HtmlLocator.role("checkbox")).toBeAbsent()
					v.expect(text(DENIAL)).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	// Unknown is read-only until the session answers, as the Foldkit editor's empty grants were.
	it("before the session answers the role is read-only", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const v = yield* given(ON_CALL.id, { grants: "pending" })
					v.expect(HtmlLocator.role("checkbox")).toBeAbsent()
					const s = yield* story(ON_CALL.id, { grants: "pending" })
					s.send(tick("uptime_monitors:manage"))
					expect(s.model.draft).toBeNull()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a member's edits are ignored and nothing is saved", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* story(ON_CALL.id, { grants: MEMBER })
					s.send(Msg.ChangedName({ value: "Responder" }))
						.send(Msg.ChangedDescription({ value: "x" }))
						.send(tick("uptime_monitors:manage"))
						.send(Msg.ToggledLimit())
						.send(Msg.ChangedNamespaces({ selected: ["checkout"] }))
						.send(Msg.ClickedSave())
					expect(s.model.draft).toBeNull()
					expect(s.pending).toHaveLength(0)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a member reads a limited role's limit as a sentence, with no switch", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const v = yield* given(CHECKOUT.id, { grants: MEMBER })
					v.expect(text("Limited to checkout")).toExist()
					v.expect(HtmlLocator.role("switch", { name: "Limit to namespaces" })).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("an admin saves a custom role", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* story(ON_CALL.id)
					s.send(tick("uptime_monitors:manage")).send(Msg.ClickedSave()).expectExact(SaveRole)
					s.resolve(SaveRole, Msg.ClearedFilter())
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a built-in role is read-only even for an admin", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* story("engineer")
					s.send(tick("uptime_monitors:manage"))
						.send(Msg.ChangedName({ value: "x" }))
						.send(Msg.ClickedSave())
					expect(s.model.draft).toBeNull()
					expect(s.pending).toHaveLength(0)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a member sees Duplicate locked with who may use it, and cannot open or submit the dialog", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const v = yield* given("engineer", { grants: MEMBER })
					v.expect(button("Duplicate to customize")).toHaveAttribute("disabled", "")
					const s = yield* story("engineer", { grants: MEMBER })
					s.send(Msg.ClickedDuplicate())
					expect(s.model.create.isOpen).toBe(false)
					s.send(Msg.ChangedCreateName({ value: "Copy" })).send(Msg.SubmittedCreate())
					expect(s.pending).toHaveLength(0)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("an admin duplicates a built-in role and its copy opens in the editor", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* story("engineer")
					s.send(Msg.ClickedDuplicate())
					expect(s.model.create).toMatchObject({
						isOpen: true,
						name: "Engineer copy",
						template: "engineer",
					})
					s.send(Msg.SubmittedCreate()).expectExact(DuplicateRole)
					expect(argsOf(s)).toMatchObject({ name: "Engineer copy", namespaces: [] })
					s.resolve(
						DuplicateRole,
						Msg.SucceededCreate({ key: "role_new000000000", name: "Engineer copy" }),
					).expectExact(Navigate)
					expect(argsOf(s)).toMatchObject({
						url: "/settings/roles/role_new000000000",
						toast: { type: "success", title: "Engineer copy created" },
					})
					s.resolve(Navigate, Component.noop)
					expect(s.model.create.isOpen).toBe(false)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a failed duplicate is said in the dialog, which stays open; it cannot close while creating", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const creating = yield* story("engineer", {
						model: {
							create: {
								...CLOSED_CREATE,
								isOpen: true,
								name: "Engineer copy",
								isCreating: true,
							},
						},
					})
					creating.send(Msg.ClosedCreate())
					expect(creating.model.create.isOpen).toBe(true)
					const s = yield* story("engineer")
					s.send(Msg.ClickedDuplicate()).send(Msg.SubmittedCreate()).expectExact(DuplicateRole)
					s.resolve(DuplicateRole, Msg.FailedCreate({ error: "That name is taken." }))
					expect(s.model.create).toMatchObject({
						isOpen: true,
						isCreating: false,
						error: "That name is taken.",
					})
					s.send(Msg.ChangedCreateName({ value: "Engineer two" }))
					expect(s.model.create.error).toBeNull()
				}),
			),
		).resolves.toBeUndefined()
	})
})
