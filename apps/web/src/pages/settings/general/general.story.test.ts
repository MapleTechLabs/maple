import { toLoadFailure } from "@maple/views/data/load-failure"
import { Component } from "effect/ui"
import { Story } from "effect/ui/testing"
import * as Policy from "@maple/domain/policy"
import { Effect, type Scope } from "effect"
import { assert, expect, it } from "vitest"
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

it("General tab", async () => {
	// a saved rename toasts, and once the organization reads the new name the edit is no longer unsaved
	await story(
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
	)

	// the only admin cannot leave; a member can
	await story(
		Effect.gen(function* () {
			const admin = yield* loaded(ADMIN, 1)
			assert.strictEqual(leaveEligibilityOf(props(ADMIN), admin.queries), "last-admin")
			const unread = yield* Story.make(GeneralTab, props(ADMIN))
			unread.loaded("org", ACME_ORG)
			assert.strictEqual(leaveEligibilityOf(props(ADMIN), unread.queries), "checking")
			unread.loadFailed("admins", toLoadFailure("offline"))
			assert.strictEqual(leaveEligibilityOf(props(ADMIN), unread.queries), "unknown")
			admin.send(Msg.ClickedConfirmLeave()).expectNone()
			const member = yield* loaded(MEMBER, 1)
			assert.strictEqual(leaveEligibilityOf(props(MEMBER), member.queries), "allowed")
			member.send(Msg.ClickedLeave())
			member.send(Msg.ClickedConfirmLeave()).expectExact(LeaveOrganization)
			member.resolve(LeaveOrganization, Msg.FailedLeave({ error: "Offline" }))
			member.resolve(ShowToast, Component.noop)
		}),
	)

	// leaving switches away and goes home
	await story(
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
	)

	// delete waits for the organization's name to be typed back
	await story(
		Effect.gen(function* () {
			const s = yield* loaded()
			s.send(Msg.ClickedDelete())
			s.send(Msg.ClickedConfirmDelete()).expectNone()
			s.send(Msg.ChangedConfirmText({ value: "Acme Shop" }))
			s.send(Msg.ClickedConfirmDelete()).expectExact(DeleteOrganization)
			s.resolve(DeleteOrganization, Msg.SucceededDelete({ incompleteTeardowns: [] }))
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
	)

	// a vendor that refused the revocation is named, so the admin can end the access there
	await story(
		Effect.gen(function* () {
			const s = yield* loaded()
			s.send(Msg.ClickedDelete())
			s.send(Msg.ChangedConfirmText({ value: "Acme Shop" }))
			s.send(Msg.ClickedConfirmDelete()).expectExact(DeleteOrganization)
			s.resolve(
				DeleteOrganization,
				Msg.SucceededDelete({ incompleteTeardowns: ["linear", "search_console", "chat"] }),
			)
			expect(toastArgs(s)).toEqual({
				type: "success",
				title: "Organization deleted",
				description:
					"Maple couldn't end its access at Linear, Google Search Console, your chat apps. Revoke it there.",
			})
			s.resolve(ShowToast, Component.noop)
			s.resolve(SwitchAwayFromOrganization, Msg.CompletedSwitchAway())
			s.resolve(Navigate, Component.noop)
		}),
	)

	// a member can neither pick nor remove the logo
	await story(
		Effect.gen(function* () {
			const member = yield* loaded(MEMBER)
			member.send(Msg.ClickedPickLogo()).expectNone()
			member.send(Msg.ClickedRemoveLogo()).expectNone()
			assert.isFalse(member.model.isSavingLogo)
			const admin = yield* loaded(ADMIN)
			admin.send(Msg.ClickedPickLogo()).expectExact(PickLogo)
			admin.resolve(PickLogo, Component.noop)
		}),
	)

	// a picked image uploads; anything else is refused with a toast
	await story(
		Effect.gen(function* () {
			const s = yield* loaded()
			s.send(Msg.DraggedOverLogo())
			s.send(Msg.PickedLogo({ files: [new File(["x"], "notes.txt", { type: "text/plain" })] }))
			assert.isFalse(s.model.isDragging)
			s.expectExact(ShowToast)
			expect(toastArgs(s)).toEqual({
				type: "error",
				title: "Choose an image file",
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
	)
})
