// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// The Foldkit role editor's namespace-limit scene tests, on the native page: same steps, same checks.
// Messages go through a Story; what the page then draws is checked in an HtmlScene over its Model.
import * as Policy from "@maple/domain/policy"
import { Component } from "@effect/ui"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Array as Arr, Cause, Effect } from "effect"
import { AsyncResult } from "effect/reactivity"
import { describe, expect, it } from "vitest"
import { ShowToast } from "../../../app-requests"
import { customRole, ON_CALL } from "../roles/test-roles"
import { SaveRole } from "./commands"
import { currentDraft, isNamespaceListFailed, namespaceChoices } from "./derive"
import { RoleEditorMessage as Msg } from "./model"
import {
	argsOf,
	BARE,
	button,
	CHECKOUT,
	ctxOf,
	given,
	run,
	sorted,
	story,
	switchFor,
	text,
	tick,
} from "./scene"

const limit = Msg.ToggledLimit()
const LIMIT = switchFor("Limit to namespaces")

describe("a role limited to namespaces", () => {
	it("turning the limit on unticks what needs every namespace, Read telemetry included", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* story(ON_CALL.id)
					s.send(limit)
					const permissions = s.model.draft?.permissions ?? []
					expect(s.model.draft?.isLimited).toBe(true)
					expect(permissions).not.toContain("telemetry:read")
					expect(permissions).not.toContain("alerts:manage")
					expect(Arr.every(permissions, Policy.holdableWhenScoped)).toBe(true)
					// What needs no telemetry stays ticked.
					expect(permissions).toContain("devices:connect")
				}),
			),
		).resolves.toBeUndefined()
	})

	it("it cannot be saved until a namespace is chosen, then sends the namespaces and no telemetry tick", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* story(ON_CALL.id)
					s.send(limit).send(Msg.ClickedSave())
					expect(s.pending).toHaveLength(0)
					s.send(Msg.ChangedNamespaces({ selected: ["payments", "checkout"] }))
					s.send(Msg.ClickedSave()).expectExact(SaveRole)
					expect(argsOf(s)).toMatchObject({
						roleId: ON_CALL.id,
						payload: {
							namespaces: ["checkout", "payments"],
							permissions: expect.not.arrayContaining(["telemetry:read", Policy.SCOPED_READ]),
						},
					})
					s.resolve(SaveRole, Msg.ClearedFilter())
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a permission that needs every namespace cannot be ticked while the limit is on", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* story(CHECKOUT.id)
					s.send(tick("alerts:manage")).send(tick("telemetry:read")).send(tick("query:sql"))
					// The role holds only what a limited role may: nothing was added.
					expect(s.model.draft?.permissions).toEqual(["support:join"])
				}),
			),
		).resolves.toBeUndefined()
	})

	it("opens with the limit on, its namespaces chosen and nothing unsaved", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given(CHECKOUT.id)
					s.expect(LIMIT).toHaveAttribute("aria-checked", "true")
					s.expect(text("checkout", true)).toExist()
					s.expect(text("Replaced by the namespace limit")).toExist()
					s.expect(text("Needs every namespace")).toExist()
					s.expect(text("unsaved change")).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("another namespace is one unsaved change, and saving it ends the change", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* story(CHECKOUT.id)
					s.send(Msg.ChangedNamespaces({ selected: ["checkout", "search"] }))
					const edited = yield* given(CHECKOUT.id, { model: s.model })
					edited.expect(text("1 unsaved change")).toExist()
					s.send(Msg.ClickedSave()).expectExact(SaveRole)
					expect(argsOf(s)).toMatchObject({ payload: { namespaces: ["checkout", "search"] } })
					const saved = customRole({ ...CHECKOUT, namespaces: ["checkout", "search"] })
					s.resolve(SaveRole, Msg.SucceededSave({ role: saved })).expectExact(ShowToast)
					expect(argsOf(s)).toMatchObject({ type: "success", title: "Checkout team saved" })
					s.resolve(ShowToast, Component.noop)
					const done = yield* given(CHECKOUT.id, { model: s.model })
					done.expect(text("unsaved change")).toBeAbsent()
					done.expect(LIMIT).toHaveAttribute("aria-checked", "true")
					done.expect(text("search", true)).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("turning the limit off ticks Read telemetry and sends no namespaces", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* story(CHECKOUT.id)
					s.send(limit)
					expect(s.model.draft?.permissions).toContain("telemetry:read")
					s.send(Msg.ClickedSave()).expectExact(SaveRole)
					expect(argsOf(s)).toMatchObject({
						payload: {
							namespaces: [],
							permissions: expect.arrayContaining(["telemetry:read", "support:join"]),
						},
					})
					s.resolve(SaveRole, Msg.ClearedFilter())
				}),
			),
		).resolves.toBeUndefined()
	})

	it("turning the limit on and off again puts every tick back", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* story(ON_CALL.id)
					s.send(limit).send(limit)
					expect(sorted(s.model.draft?.permissions ?? [])).toEqual(sorted(ON_CALL.permissions))
					const v = yield* given(ON_CALL.id, { model: s.model })
					v.expect(text("unsaved change")).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined()
	})

	// Nothing was set aside, so nothing comes back: a role that never read telemetry does not start to.
	it("turning the limit on and off on a role with no telemetry leaves it without any", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* story(BARE.id)
					s.send(limit).send(limit)
					expect(s.model.draft?.permissions).toEqual([])
					const v = yield* given(BARE.id, { model: s.model })
					v.expect(text("unsaved change")).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined()
	})

	// Read telemetry was ticked only for Run raw SQL: it still goes when SQL does, after a round trip.
	it("a tick that was only implied is still only implied after the limit is turned on and off", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* story(BARE.id)
					s.send(tick("query:sql")).send(limit).send(limit)
					expect(sorted(s.model.draft?.permissions ?? [])).toEqual(["query:sql", "telemetry:read"])
					s.send(tick("query:sql"))
					expect(s.model.draft?.permissions).toEqual([])
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a namespace the list does not know is added by typing its exact name", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const v = yield* given(CHECKOUT.id, { model: { typedNamespace: " audit " } })
					v.expect(text("audit", true)).toExist()
					const s = yield* story(CHECKOUT.id)
					s.send(Msg.TypedNamespace({ value: " audit " }))
					s.send(Msg.ChangedNamespaces({ selected: ["checkout", "audit"] }))
					s.send(Msg.ClickedSave()).expectExact(SaveRole)
					expect(argsOf(s)).toMatchObject({ payload: { namespaces: ["audit", "checkout"] } })
					s.resolve(SaveRole, Msg.ClearedFilter())
				}),
			),
		).resolves.toBeUndefined()
	})

	// What could not be a namespace (the empty "not reported" entry, `it's`) is not offered.
	it("offers only namespaces a role can name", () => {
		expect(namespaceChoices(ctxOf(CHECKOUT.id, { typedNamespace: "it's" }))).toEqual([
			"checkout",
			"payments",
			"search",
		])
		expect(namespaceChoices(ctxOf(CHECKOUT.id, { typedNamespace: " audit " }))).toContain("audit")
	})

	it("Discard puts the limit back as saved", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* story(CHECKOUT.id)
					s.send(limit).send(tick("alerts:manage"))
					const v = yield* given(CHECKOUT.id, { model: s.model })
					v.click(button("Discard"))
					v.expect(LIMIT).toHaveAttribute("aria-checked", "true")
					v.expect(text("checkout", true)).toExist()
					v.expect(text("unsaved change")).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("refuses to save more namespaces than a role may name", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* story(CHECKOUT.id)
					const many = Arr.makeBy(Policy.MAX_ROLE_NAMESPACES + 1, (index) => `ns-${index}`)
					s.send(Msg.ChangedNamespaces({ selected: many })).send(Msg.ClickedSave())
					expect(s.pending).toHaveLength(0)
					const v = yield* given(CHECKOUT.id, { model: s.model })
					v.expect(
						text(`A role can name up to ${Policy.MAX_ROLE_NAMESPACES} namespaces.`),
					).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("says so when the namespace list could not be read, and keeps the role's own", () => {
		const ctx = ctxOf(CHECKOUT.id, {}, AsyncResult.failure(Cause.fail(toLoadFailure(new Error("down")))))
		expect(isNamespaceListFailed(ctx)).toBe(true)
		expect(currentDraft(ctx).namespaces).toEqual(["checkout"])
		expect(namespaceChoices(ctx)).toEqual(["checkout"])
	})
})
