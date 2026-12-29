// Basic settings: who can view, the page password, the address, one bar for both, the token and
// deleting the page, as the Foldkit editor's scene tests drove them.
import { Component } from "effect/ui"
import { ShowToast } from "../../../app-requests"
import { HtmlLocator } from "effect/ui/html/testing"
import { StatusPageSlugTakenError } from "@maple/domain/http"
import * as Policy from "@maple/domain/policy"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Effect, Redacted } from "effect"
import { describe, expect, it } from "vitest"
import { statusPage } from "../model/shared/test-pages"
import { statusPagesHref } from "../api"
import { customDomain } from "../editor-states"
import {
	DeleteEditorPage,
	RemoveEditorPassword,
	SaveEditorSettings,
	SaveEditorVisibility,
	SetEditorPassword,
} from "./commands-writes"
import {
	argsOf,
	type Cursor,
	drawn,
	entered,
	type Fixture,
	KEY,
	navigationsOf,
	pendingNames,
	role,
	run,
	settled,
	text,
} from "./editor-test-kit"
import { EditorMessage as Msg } from "./messages"

const BASIC = { tab: "settings", section: "basic" } as const
/** A password input has no role; it is found by its label. */
const passwordField = HtmlLocator.label("Password")
const ADVANCED = { tab: "settings", section: "advanced" } as const
const BASE_URL = "https://status-pages.maple.dev"
const URL = `${BASE_URL}/s/${KEY}/acme-status`

const served = (fixture: Fixture = BASIC): Cursor => {
	const s = settled(entered(fixture))
	return s.given({ ...s.model, publicBaseUrl: BASE_URL })
}

const HINT_TAIL =
	" Each address belongs to one page in your organization; changing it moves the page and the old address stops working. A custom domain, below, serves the page at your own address instead."

const PENDING_DOMAIN = customDomain({
	hostname: "status.acme.com",
	status: "pending_dns",
	created_at: "2026-10-01T12:00:00.000Z",
})

describe("who can view", () => {
	it("picking who can view sends nothing, and Password-protected waits for a valid password", () => {
		const s = entered(BASIC)
		const before = s.pending.length
		s.send(Msg.PickedVisibility({ visibility: "password" }))
		expect(s.pending.length).toBe(before)
		return expect(
			run(
				Effect.gen(function* () {
					const scene = yield* drawn(entered(BASIC).model, BASIC)
					scene.expect(passwordField).toBeAbsent()
					scene.click(role("radio", { name: "Password-protected" }))
					scene.expect(role("radio", { name: "Password-protected" })).toBeChecked()
					scene.expect(text("Unsaved changes")).toExist()
					scene.expect(text("Type a password for visitors.")).toExist()
					scene.expect(role("button", { name: "Save" })).toBeDisabled()
					scene.type(passwordField, "short")
					scene.expect(text("Use at least 8 characters")).toExist()
					scene.expect(role("button", { name: "Save" })).toBeDisabled()
					scene.type(passwordField, "correct horse battery")
					scene.expect(text("Password-protected, New password")).toExist()
					scene.expect(role("button", { name: "Save" })).toBeDisabled(false)
					// Back to Public: the field and what was typed in it go, and nothing is left to save.
					scene.click(role("radio", { name: "Public" }))
					scene.expect(passwordField).toBeAbsent()
					scene.expect(text("Unsaved changes")).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("leaving asks while a setting is unsaved", () => {
		const s = entered(BASIC)
		expect.soft(s.subscriptions).toContain("blocking:false")
		s.send(Msg.PickedVisibility({ visibility: "password" }))
		expect.soft(s.subscriptions).toContain("blocking:true")
		s.send(Msg.PickedVisibility({ visibility: "public" }))
		expect.soft(s.subscriptions).toContain("blocking:false")
	})

	it("leaving during an access save asks while a part of it is still waiting", () => {
		const s = entered(BASIC)
			.send(Msg.PickedVisibility({ visibility: "password" }))
			.send(Msg.ChangedPassword({ value: "correct horse battery" }))
			.send(Msg.ClickedSaveAccess())
		expect(s.model.accessAction).toBe("password")
		expect(s.subscriptions).toContain("blocking:true")
		s.resolve(SetEditorPassword, Msg.SucceededAccessChange({ action: "password", page: statusPage() }))
		expect(s.model.accessAction).toBe("visibility")
		expect(s.subscriptions).toContain("blocking:false")
	})

	it("leaving during a save asks only about what was typed since", () => {
		const s = served()
			.send(Msg.ChangedSetting({ field: "slug", value: "sent" }))
			.send(Msg.ClickedSaveSettings())
			.keepPending(SaveEditorSettings)
		expect(s.subscriptions).toContain("blocking:false")
		s.send(Msg.ChangedSetting({ field: "slug", value: "typed-since" }))
		expect(s.subscriptions).toContain("blocking:true")
		// Back to the saved address, while the save is sending another.
		s.send(Msg.ChangedSetting({ field: "slug", value: statusPage().slug }))
		expect(s.subscriptions).toContain("blocking:true")
	})

	it("a taken address is the one that was sent, not one typed since", () => {
		const s = served()
			.send(Msg.ChangedSetting({ field: "slug", value: "taken" }))
			.send(Msg.ClickedSaveSettings())
			.keepPending(SaveEditorSettings)
			.send(Msg.ChangedSetting({ field: "slug", value: "free" }))
			.resolve(
				SaveEditorSettings,
				Msg.FailedSaveSettings({
					failure: toLoadFailure(new StatusPageSlugTakenError({ slug: "taken", message: "taken" })),
					slug: "taken",
				}),
			)
		expect(s.model.takenSlug).toBe("taken")
	})

	it("a taken address shows on the field; the hint gives the full link", () => {
		const s = served()
			.send(Msg.ChangedSetting({ field: "slug", value: "taken" }))
			.send(Msg.ClickedSaveSettings())
			.resolve(
				SaveEditorSettings,
				Msg.FailedSaveSettings({
					failure: toLoadFailure(new StatusPageSlugTakenError({ slug: "taken", message: "taken" })),
					slug: "taken",
				}),
			)
		const refused = s.model
		// Once the address is free and the save goes through, the field no longer calls it taken.
		s.send(Msg.ClickedSaveSettings()).resolve(
			SaveEditorSettings,
			Msg.SucceededSaveSettings({ page: statusPage({ slug: "taken" }) }),
		)
		expect(s.model.takenSlug).toBeNull()
		return expect(
			run(
				Effect.gen(function* () {
					const scene = yield* drawn(refused, BASIC)
					scene.expect(text("That address is taken. Pick another.")).toExist()
					scene.type(role("textbox", { name: "Address" }), "free-one")
					scene.expect(text("That address is taken. Pick another.")).toBeAbsent()
					scene
						.expect(text(`Visitors read the page at ${BASE_URL}/s/${KEY}/free-one.${HINT_TAIL}`))
						.toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("the Address hint does not tell an internal or draft page's admin that visitors read it", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					for (const [page, hint] of [
						[
							statusPage({ visibility: "internal" }),
							`Its address is ${URL}, but internal pages are not served there.`,
						],
						[
							statusPage({ draft: true, published_at: null }),
							`Visitors will read the page at ${URL} once it is published.`,
						],
					] as const) {
						const fixture = { ...BASIC, page }
						const s = yield* drawn(served(fixture).model, fixture)
						s.expect(text(`${hint}${HINT_TAIL}`)).toExist()
						s.expect(text(`Visitors read the page at ${URL}.${HINT_TAIL}`)).toBeAbsent()
					}
				}),
			),
		).resolves.toBeUndefined()

		// the Address hint links the saved address of a live page, not an unsaved or unserved one
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* drawn(served().model, BASIC)
					// The header's address line and the hint.
					expect(s.all(role("link", { name: URL })).length).toBe(2)
					s.type(role("textbox", { name: "Address" }), "not-saved")
					expect(s.all(role("link", { name: URL })).length).toBe(1)
					s.expect(role("link", { name: `${BASE_URL}/s/${KEY}/not-saved` })).toBeAbsent()
					const internal = { ...BASIC, page: statusPage({ visibility: "internal" }) }
					const hidden = yield* drawn(served(internal).model, internal)
					hidden.expect(role("link", { name: URL })).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("with the fields and Who can view both edited, one bar saves the fields, then who can view", () => {
		const edited = () =>
			entered(BASIC)
				.send(Msg.ChangedSetting({ field: "name", value: "Acme Cloud" }))
				.send(Msg.PickedVisibility({ visibility: "internal" }))
		const s = edited().send(Msg.ClickedSaveBasic())
		expect(pendingNames(s)).toContain("statusPageEditor/SaveSettings")
		expect(pendingNames(s)).not.toContain("statusPageEditor/SaveVisibility")
		s.resolve(SaveEditorSettings, Msg.SucceededSaveSettings({ page: statusPage({ name: "Acme Cloud" }) }))
		expect(pendingNames(s)).toContain("statusPageEditor/SaveVisibility")
		expect(s.model.visibilityDraft).toBe("internal")
		const discarded = edited().send(Msg.ClickedDiscardBasic())
		expect(discarded.model.settingsEdits).toBeNull()
		expect(discarded.model.visibilityDraft).toBeNull()
		return expect(
			run(
				Effect.gen(function* () {
					const scene = yield* drawn(edited().model, BASIC)
					expect(scene.all(role("button", { name: "Save" })).length).toBe(1)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("Save sends the password before the visibility, and the password never rides a command's args in the clear", () => {
		const typed = () =>
			entered(BASIC)
				.send(Msg.PickedVisibility({ visibility: "password" }))
				.send(Msg.ChangedPassword({ value: "correct horse battery" }))
				.send(Msg.ClickedSaveAccess())
		const s = typed()
		const args = argsOf(s, "statusPageEditor/SetPassword")
		const password = args !== undefined && "password" in args ? args.password : undefined
		expect(Redacted.isRedacted(password)).toBe(true)
		expect(String(password)).not.toContain("correct horse battery")
		expect(pendingNames(s)).not.toContain("statusPageEditor/SaveVisibility")
		const failed = typed().resolve(
			SetEditorPassword,
			Msg.FailedAccessChange({ failure: toLoadFailure(new Error("access unavailable")) }),
		)
		s.resolve(
			SetEditorPassword,
			Msg.SucceededAccessChange({ action: "password", page: statusPage({ has_password: true }) }),
		)
		expect(argsOf(s, "statusPageEditor/SaveVisibility")).toMatchObject({ visibility: "password" })
		s.resolve(
			SaveEditorVisibility,
			Msg.SucceededAccessChange({
				action: "visibility",
				page: statusPage({ has_password: true, visibility: "password" }),
			}),
		)
		expect(pendingNames(s)).not.toContain("statusPageEditor/RemovePassword")
		const saved = { ...BASIC, page: statusPage({ has_password: true, visibility: "password" }) }
		return expect(
			run(
				Effect.gen(function* () {
					const error = yield* drawn(failed.model, BASIC)
					error.expect(text("Couldn't change who can view the page")).toExist()
					error.expect(role("radio", { name: "Password-protected" })).toBeChecked()
					error.expect(passwordField).toHaveValue("correct horse battery")
					error.expect(role("button", { name: "Save" })).toBeDisabled(false)
					const done = yield* drawn(s.model, saved)
					done.expect(text("Unsaved changes")).toBeAbsent()
					done.expect(role("radio", { name: "Password-protected" })).toBeChecked()
					done.expect(passwordField).toHaveValue("")
					done.expect(passwordField).toHaveAttribute(
						"placeholder",
						"Leave empty to keep the current password",
					)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a password that could not be removed after the page opened can be removed again", () => {
		const fixture = { ...BASIC, page: statusPage({ visibility: "password", has_password: true }) }
		const opened = statusPage({ visibility: "public", has_password: true })
		const s = entered(fixture)
			.send(Msg.PickedVisibility({ visibility: "public" }))
			.send(Msg.ClickedSaveAccess())
			.resolve(SaveEditorVisibility, Msg.SucceededAccessChange({ action: "visibility", page: opened }))
			.resolve(
				RemoveEditorPassword,
				Msg.FailedAccessChange({ failure: toLoadFailure(new Error("access unavailable")) }),
			)
		return expect(
			run(
				Effect.gen(function* () {
					const scene = yield* drawn(s.model, { ...BASIC, page: opened })
					scene.expect(text("Couldn't remove the old page password")).toExist()
					scene.expect(text("Unsaved changes")).toBeAbsent()
					scene
						.click(role("button", { name: "Try again" }))
						.expectExact(RemoveEditorPassword.make({ pageId: statusPage().id }))
					scene.resolve(
						RemoveEditorPassword,
						Msg.SucceededAccessChange({
							action: "removePassword",
							page: statusPage({ visibility: "public", has_password: false }),
						}),
					)
					scene.expect(text("Couldn't remove the old page password")).toBeAbsent()
					scene.resolve(ShowToast, Component.noop)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("opening a password page removes its password on Save, and Discard puts it back", () => {
		const fixture = { ...BASIC, page: statusPage({ visibility: "password", has_password: true }) }
		const s = entered(fixture)
			.send(Msg.PickedVisibility({ visibility: "public" }))
			.send(Msg.ClickedSaveAccess())
		expect(argsOf(s, "statusPageEditor/SaveVisibility")).toEqual({
			pageId: statusPage().id,
			visibility: "public",
		})
		s.resolve(
			SaveEditorVisibility,
			Msg.SucceededAccessChange({
				action: "visibility",
				page: statusPage({ visibility: "public", has_password: true }),
			}),
		)
		expect(argsOf(s, "statusPageEditor/RemovePassword")).toEqual({ pageId: statusPage().id })
		s.resolve(
			RemoveEditorPassword,
			Msg.SucceededAccessChange({
				action: "removePassword",
				page: statusPage({ visibility: "public", has_password: false }),
			}),
		)
		expect(s.model.accessAction).toBeNull()
		return expect(
			run(
				Effect.gen(function* () {
					const scene = yield* drawn(entered(fixture).model, fixture)
					// A page with a password saves Password-protected without a new one.
					scene.expect(text("Unsaved changes")).toBeAbsent()
					scene.click(role("radio", { name: "Public" }))
					scene.expect(text("Public, removes the page password")).toExist()
					scene.expect(passwordField).toBeAbsent()
					scene.click(role("button", { name: "Discard" }))
					scene.expect(role("radio", { name: "Password-protected" })).toBeChecked()
					scene.expect(text("Unsaved changes")).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a page with a custom domain cannot go internal, and only engineers and admins change who can view", () => {
		const member = { ...BASIC, grants: Policy.grantsOf(["org:member"]) }
		const picked = entered(member).send(Msg.PickedVisibility({ visibility: "password" }))
		expect(picked.model.visibilityDraft).toBeNull()
		const withDomain = { ...BASIC, customDomain: PENDING_DOMAIN }
		return expect(
			run(
				Effect.gen(function* () {
					const domain = yield* drawn(entered(withDomain).model, withDomain)
					domain.expect(role("radio", { name: "Internal" })).toBeDisabled()
					domain.expect(text("Remove the custom domain first.")).toExist()
					const s = yield* drawn(picked.model, member)
					s.expect(text(Policy.denialFor("status_pages:access").message)).toExist()
					s.expect(role("radio", { name: "Password-protected" })).toBeDisabled()
					s.expect(role("radio", { name: "Public" })).toBeChecked()
					s.expect(text("Unsaved changes")).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a visibility change saves the page, so status_pages:access alone does not offer it", () => {
		const accessOnly = { ...BASIC, grants: ["telemetry:read", "status_pages:access"] as const }
		const both = {
			...BASIC,
			grants: ["telemetry:read", "status_pages:access", "status_pages:edit"] as const,
		}
		return expect(
			run(
				Effect.gen(function* () {
					const s = yield* drawn(entered(accessOnly).model, accessOnly)
					s.expect(text(Policy.denialFor("status_pages:edit").message)).toExist()
					s.expect(role("radio", { name: "Password-protected" })).toBeDisabled()
					const editing = yield* drawn(entered(both).model, both)
					editing.expect(role("radio", { name: "Password-protected" })).toBeDisabled(false)
				}),
			),
		).resolves.toBeUndefined()
	})
})

it("the page's token and deletion", () => {
	// replacing or revoking an issued token asks first
	const fixture = { ...ADVANCED, page: statusPage({ break_glass_token_suffix: "ABC123" }) }
	const replacing = entered(fixture).send(Msg.ClickedRotateToken())
	expect.soft(pendingNames(replacing)).not.toContain("statusPageEditor/RotateToken")
	expect.soft(replacing.model.isBreakGlassOpen).toBe(true)
	const revoking = entered(fixture).send(Msg.ClickedRevokeToken())
	expect.soft(revoking.model.breakGlassAction).toBe("revoke")
	revoking.send(Msg.ClickedConfirmBreakGlass())
	expect.soft(pendingNames(revoking)).toContain("statusPageEditor/RevokeToken")

	// deleting the page confirms, then returns to the status pages tab
	const s = entered({ tab: "settings" }).send(Msg.ClickedDeletePage()).send(Msg.ClickedConfirmDeletePage())
	expect.soft(pendingNames(s)).toContain("statusPageEditor/DeletePage")
	s.resolve(DeleteEditorPage, Msg.SucceededDeletePage())
	expect.soft(navigationsOf(s)).toContainEqual({
		url: statusPagesHref(),
		isReplace: true,
		toast: { type: "success", title: "Status page deleted", description: "" },
	})
})
