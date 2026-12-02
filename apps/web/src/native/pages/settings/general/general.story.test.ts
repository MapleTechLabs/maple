// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Component } from "@effect/ui"
import { Story } from "@effect/ui/testing"
import * as Policy from "@maple/domain/policy"
import { Effect, type Scope } from "effect"
import { assert, describe, expect, it } from "vitest"
import { Navigate, ShowToast } from "../../../app-requests"
import {
	DeleteOrganization,
	LeaveOrganization,
	PickLogo,
	RenameOrganization,
	SetLogo,
	SwitchAwayFromOrganization,
} from "./commands"
import { ACME_ORG } from "./fixtures"
import { GeneralTab } from "./GeneralTab"
import { GeneralTabMessage as Msg, isNameDirty, leaveEligibilityOf, nameDraftOf } from "./model"

const story = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

const ADMIN = Policy.grantsOf(["org:admin"])
const MEMBER = Policy.grantsOf(["org:member"])
const props = (grants: ReadonlyArray<Policy.Permission>) => ({
	orgId: "org_acme",
	grants,
	isKnownMember: true,
})

/** The tab with the organization read and `count` admins. */
const loaded = (grants: ReadonlyArray<Policy.Permission> = ADMIN, count = 2) =>
	Effect.gen(function* () {
		const s = yield* Story.make(GeneralTab, props(grants))
		s.loaded("org", ACME_ORG)
		s.loaded("admins", { count, firstAdminName: "Ada Lovelace" })
		return s
	})

const toastArgs = (s: {
	readonly pending: ReadonlyArray<{ readonly command: { readonly args: unknown } }>
}) => s.pending[0]?.command.args

describe("General tab", () => {
	it("an edited name is dirty and Save sends it trimmed", () =>
		story(
			Effect.gen(function* () {
				const s = yield* loaded()
				s.send(Msg.ChangedName({ value: "  Acme Retail " }))
				assert.isTrue(isNameDirty(s.model, s.queries))
				s.send(Msg.ClickedSaveName()).expectExact(RenameOrganization)
				expect(toastArgs(s)).toEqual({ submitted: "  Acme Retail ", sent: "Acme Retail" })
				s.resolve(RenameOrganization, Msg.FailedSaveName({ error: "Name taken" }))
				s.resolve(ShowToast, Component.noop)
			}),
		))

	it("a blank name is not sent", () =>
		story(
			Effect.gen(function* () {
				const s = yield* loaded()
				s.send(Msg.ChangedName({ value: "   " }))
				s.send(Msg.ClickedSaveName()).expectNone()
				assert.isFalse(s.model.isSavingName)
			}),
		))

	it("a saved rename toasts, and once the organization reads the new name the edit is no longer unsaved", () =>
		story(
			Effect.gen(function* () {
				const s = yield* loaded()
				s.send(Msg.ChangedName({ value: "Acme Retail" }))
				s.send(Msg.ClickedSaveName()).expectExact(RenameOrganization)
				s.resolve(
					RenameOrganization,
					Msg.SucceededSaveName({ submitted: "Acme Retail", sent: "Acme Retail" }),
				)
				s.expectExact(ShowToast)
				expect(toastArgs(s)).toEqual({
					type: "success",
					title: "Organization renamed",
					description: "",
				})
				s.resolve(ShowToast, Component.noop)
				s.loaded("org", { ...ACME_ORG, name: "Acme Retail" })
				assert.isFalse(isNameDirty(s.model, s.queries))
				assert.strictEqual(nameDraftOf(s.model, s.queries), "Acme Retail")
				assert.isFalse(s.model.isSavingName)
			}),
		))

	it("a failed rename keeps the edit and says why", () =>
		story(
			Effect.gen(function* () {
				const s = yield* loaded()
				s.send(Msg.ChangedName({ value: "Acme Retail" }))
				s.send(Msg.ClickedSaveName()).expectExact(RenameOrganization)
				s.resolve(RenameOrganization, Msg.FailedSaveName({ error: "Name taken" }))
				s.expectExact(ShowToast)
				expect(toastArgs(s)).toEqual({ type: "error", title: "Name taken", description: "" })
				s.resolve(ShowToast, Component.noop)
				assert.isTrue(isNameDirty(s.model, s.queries))
			}),
		))

	it("the only admin cannot leave; a member can", () =>
		story(
			Effect.gen(function* () {
				const admin = yield* loaded(ADMIN, 1)
				assert.strictEqual(leaveEligibilityOf(props(ADMIN), admin.queries), "last-admin")
				admin.send(Msg.ClickedConfirmLeave()).expectNone()
				const member = yield* loaded(MEMBER, 1)
				assert.strictEqual(leaveEligibilityOf(props(MEMBER), member.queries), "allowed")
				member.send(Msg.ClickedLeave())
				member.send(Msg.ClickedConfirmLeave()).expectExact(LeaveOrganization)
				member.resolve(LeaveOrganization, Msg.FailedLeave({ error: "Offline" }))
				member.resolve(ShowToast, Component.noop)
			}),
		))

	it("leaving switches away and goes home", () =>
		story(
			Effect.gen(function* () {
				const s = yield* loaded(MEMBER)
				s.send(Msg.ClickedLeave())
				s.send(Msg.ClickedConfirmLeave()).expectExact(LeaveOrganization)
				s.keepPending(LeaveOrganization)
				// Escape while leaving keeps the dialog up.
				s.send(Msg.ClosedLeave())
				assert.isTrue(s.model.isLeaveOpen)
				s.resolve(LeaveOrganization, Msg.SucceededLeave())
				assert.isFalse(s.model.isLeaveOpen)
				s.resolve(ShowToast, Component.noop)
				expect(toastArgs(s)).toEqual({ orgId: "org_acme" })
				s.resolve(SwitchAwayFromOrganization, Msg.CompletedSwitchAway())
				s.expectExact(Navigate)
				expect(toastArgs(s)).toEqual({ url: "/", isReplace: false })
				s.resolve(Navigate, Component.noop)
			}),
		))

	it("delete waits for the organization's name to be typed back", () =>
		story(
			Effect.gen(function* () {
				const s = yield* loaded()
				s.send(Msg.ClickedDelete())
				s.send(Msg.ClickedConfirmDelete()).expectNone()
				s.send(Msg.ChangedConfirmText({ value: "Acme Shop" }))
				s.send(Msg.ClickedConfirmDelete()).expectExact(DeleteOrganization)
				s.resolve(DeleteOrganization, Msg.SucceededDelete())
				assert.isFalse(s.model.isDeleteOpen)
				expect(toastArgs(s)).toEqual({
					type: "success",
					title: "Organization deleted",
					description: "",
				})
				s.resolve(ShowToast, Component.noop)
				s.resolve(SwitchAwayFromOrganization, Msg.CompletedSwitchAway())
				s.resolve(Navigate, Component.noop)
			}),
		))

	it("closing the delete dialog clears the typed name", () =>
		story(
			Effect.gen(function* () {
				const s = yield* loaded()
				s.send(Msg.ClickedDelete())
				s.send(Msg.ChangedConfirmText({ value: "Acme" }))
				s.send(Msg.ClosedDelete())
				assert.isFalse(s.model.isDeleteOpen)
				assert.strictEqual(s.model.confirmText, "")
			}),
		))

	it("a member can neither pick nor remove the logo", () =>
		story(
			Effect.gen(function* () {
				const member = yield* loaded(MEMBER)
				member.send(Msg.ClickedPickLogo()).expectNone()
				member.send(Msg.ClickedRemoveLogo()).expectNone()
				assert.isFalse(member.model.isSavingLogo)
				const admin = yield* loaded(ADMIN)
				admin.send(Msg.ClickedPickLogo()).expectExact(PickLogo)
				admin.resolve(PickLogo, Component.noop)
			}),
		))

	it("a picked image uploads; anything else is refused with a toast", () =>
		story(
			Effect.gen(function* () {
				const s = yield* loaded()
				s.send(Msg.DraggedOverLogo())
				s.send(Msg.PickedLogo({ files: [new File(["x"], "notes.txt", { type: "text/plain" })] }))
				assert.isFalse(s.model.isDragging)
				s.expectExact(ShowToast)
				expect(toastArgs(s)).toEqual({
					type: "error",
					title: "Please choose an image file",
					description: "",
				})
				s.resolve(ShowToast, Component.noop)
				const logo = new File(["x"], "logo.png", { type: "image/png" })
				s.send(Msg.PickedLogo({ files: [logo] })).expectExact(SetLogo)
				assert.isTrue(s.model.isSavingLogo)
				s.resolve(SetLogo, Msg.SucceededSetLogo({ isRemoved: false }))
				expect(toastArgs(s)).toEqual({
					type: "success",
					title: "Organization logo updated",
					description: "",
				})
				s.resolve(ShowToast, Component.noop)
			}),
		))
})
