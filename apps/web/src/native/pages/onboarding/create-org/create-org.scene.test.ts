// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { HtmlLocator, HtmlScene } from "@effect/ui/html/testing"
import { Locator } from "@effect/ui/testing"
import { DrawDitherField } from "@maple/views/kit/DitherField"
import { Effect, type Scope } from "effect"
import { describe, expect, it } from "vitest"
import type { ClerkOrganization } from "../../../../platform/clerk"
import { currentRegion } from "../../../../platform/region"
import { CreateOrgPageNoDeps } from "./CreateOrgPage"
import {
	AcceptUserInvitation,
	CreateFirstOrganization,
	CreateOrgMessage,
	LoadUserInvitations,
	OpenFirstOrganization,
	SignOutOfClerk,
} from "./messages"
import { EMAIL, INVITATION, MEMBER } from "./parity-states"

const scene = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

const nameField = HtmlLocator.label("What should we call it?")
const form = HtmlLocator.role("form", { name: "Create your organization" })
const createAcme = HtmlLocator.role("button", { name: "Create Acme" })
const openMember = HtmlLocator.role("button", { name: "Open Redirect test US" })
const joinHeartbeat = HtmlLocator.role("button", { name: "Join Heartbeat" })

/** Entered for david@acme.dev with `memberships`, the invitation read answered with `invitations`. */
const entered = (
	memberships: ReadonlyArray<ClerkOrganization>,
	invitations: ReadonlyArray<typeof INVITATION>,
) =>
	Effect.gen(function* () {
		const s = yield* HtmlScene.make(CreateOrgPageNoDeps, {
			email: EMAIL,
			fullName: "David Smith",
			memberships,
			showRegions: false,
		})
		s.expectMount(DrawDitherField())
			.expectExact(LoadUserInvitations.make())
			.resolve(LoadUserInvitations, CreateOrgMessage.LoadedInvitations({ invitations }))
		return s
	})

describe("create your first organization", () => {
	it("the name is guessed from the work email and the button follows what is typed", () =>
		expect(
			scene(
				Effect.gen(function* () {
					const s = yield* entered([], [])
					s.expect(HtmlLocator.role("heading", { name: "Give your team a home" }))
						.toExist()
						.expect(nameField)
						.toHaveValue("Acme")
						.expect(Locator.text("We guessed from acme.dev. Rename it whenever you like."))
						.toExist()
						.type(nameField, "Acme Labs")
						.expect(HtmlLocator.role("button", { name: "Create Acme Labs" }))
						.toExist()
				}),
			),
		).resolves.toBeUndefined())

	it("creating sends the name and region, then opens the new org", () =>
		expect(
			scene(
				Effect.gen(function* () {
					const s = yield* entered([], [])
					s.submit(form)
						.expectExact(CreateFirstOrganization.make({ name: "Acme", region: currentRegion }))
						.expect(createAcme)
						.toBeDisabled()
						.resolve(
							CreateFirstOrganization,
							CreateOrgMessage.SucceededCreate({ orgId: "org_acme" }),
						)
						.expectExact(OpenFirstOrganization.make({ orgId: "org_acme", targetUrl: null }))
						.resolve(OpenFirstOrganization, CreateOrgMessage.CompletedLeave())
				}),
			),
		).resolves.toBeUndefined())

	it("a refused create shows the API's reason and lets them try again", () =>
		expect(
			scene(
				Effect.gen(function* () {
					const s = yield* entered([], [])
					s.submit(form)
						.resolve(
							CreateFirstOrganization,
							CreateOrgMessage.FailedCreate({ message: "Name is already taken" }),
						)
						.expect(HtmlLocator.role("alert"))
						.toHaveText("Name is already taken")
						.expect(createAcme)
						.toBeDisabled(false)
				}),
			),
		).resolves.toBeUndefined())

	it("a failure without a reason still tells them it did not work", () =>
		expect(
			scene(
				Effect.gen(function* () {
					const s = yield* entered([], [])
					s.submit(form)
						.resolve(CreateFirstOrganization, CreateOrgMessage.FailedCreate({ message: "" }))
						.expect(HtmlLocator.role("alert"))
						.toHaveText("Couldn't create your organization. Try again.")
				}),
			),
		).resolves.toBeUndefined())

	it("an org created but not opened is opened on retry, never created twice", () =>
		expect(
			scene(
				Effect.gen(function* () {
					const s = yield* entered([], [])
					s.submit(form)
						.resolve(
							CreateFirstOrganization,
							CreateOrgMessage.SucceededCreate({ orgId: "org_acme" }),
						)
						.resolve(
							OpenFirstOrganization,
							CreateOrgMessage.FailedLeave({ message: "Couldn't open that organization." }),
						)
						.expect(nameField)
						.toBeDisabled()
						.expect(HtmlLocator.role("button", { name: "Open Acme" }))
						.toBeDisabled(false)
						.submit(form)
						.expectExact(OpenFirstOrganization.make({ orgId: "org_acme", targetUrl: null }))
						.resolve(OpenFirstOrganization, CreateOrgMessage.CompletedLeave())
				}),
			),
		).resolves.toBeUndefined())

	it("a created org reopens in the region it was made in; the region and name stay fixed", () =>
		expect(
			scene(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(CreateOrgPageNoDeps, {
						email: EMAIL,
						fullName: null,
						memberships: [],
						showRegions: true,
					})
					const other = currentRegion === "us" ? "European Union" : "United States"
					s.expectMount(DrawDitherField())
						.resolve(LoadUserInvitations, CreateOrgMessage.LoadedInvitations({ invitations: [] }))
						.submit(form)
						.resolve(
							CreateFirstOrganization,
							CreateOrgMessage.SucceededCreate({ orgId: "org_acme" }),
						)
						.resolve(
							OpenFirstOrganization,
							CreateOrgMessage.FailedLeave({ message: "Couldn't open that organization." }),
						)
						.expect(HtmlLocator.role("radio", { name: other }))
						.toBeDisabled()
						.expect(nameField)
						.toBeDisabled()
						.submit(form)
						.expectExact(OpenFirstOrganization.make({ orgId: "org_acme", targetUrl: null }))
						.resolve(OpenFirstOrganization, CreateOrgMessage.CompletedLeave())
				}),
			),
		).resolves.toBeUndefined())

	it("a failed invitation read says so instead of looking like none", () =>
		expect(
			scene(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(CreateOrgPageNoDeps, {
						email: EMAIL,
						fullName: null,
						memberships: [],
						showRegions: false,
					})
					s.expectMount(DrawDitherField())
						.resolve(
							LoadUserInvitations,
							CreateOrgMessage.FailedLoadInvitations({ message: "Session expired" }),
						)
						.expect(Locator.text("Couldn't check whether anyone invited you: Session expired"))
						.toExist()
				}),
			),
		).resolves.toBeUndefined())

	it("an empty name cannot be submitted", () =>
		expect(
			scene(
				Effect.gen(function* () {
					const s = yield* entered([], [])
					s.type(nameField, "   ")
						.expect(HtmlLocator.role("button", { name: "Create your organization" }))
						.toBeDisabled()
						.submit(form)
						.expectNone()
				}),
			),
		).resolves.toBeUndefined())

	it("an invitation can be joined instead of creating a new org", () =>
		expect(
			scene(
				Effect.gen(function* () {
					const s = yield* entered([], [INVITATION])
					s.expect(Locator.text("Heartbeat"))
						.toExist()
						.click(joinHeartbeat)
						.expectExact(AcceptUserInvitation.make({ invitationId: "orginv_1" }))
						.expect(createAcme)
						.toBeDisabled()
						.resolve(
							AcceptUserInvitation,
							CreateOrgMessage.SucceededJoin({ orgId: "org_heartbeat" }),
						)
						.expectExact(OpenFirstOrganization.make({ orgId: "org_heartbeat", targetUrl: null }))
						.resolve(OpenFirstOrganization, CreateOrgMessage.CompletedLeave())
				}),
			),
		).resolves.toBeUndefined())

	it("an org the user already belongs to can be opened instead of creating another", () =>
		expect(
			scene(
				Effect.gen(function* () {
					const s = yield* entered([MEMBER], [])
					s.click(openMember)
						.expectExact(OpenFirstOrganization.make({ orgId: "org_redirect", targetUrl: null }))
						.expect(createAcme)
						.toBeDisabled()
						.resolve(OpenFirstOrganization, CreateOrgMessage.CompletedLeave())
				}),
			),
		).resolves.toBeUndefined())

	it("if Clerk will not open the org, the page stays and says so", () =>
		expect(
			scene(
				Effect.gen(function* () {
					const s = yield* entered([MEMBER], [])
					s.click(openMember)
						.resolve(
							OpenFirstOrganization,
							CreateOrgMessage.FailedLeave({ message: "Couldn't open that organization." }),
						)
						.expect(HtmlLocator.role("alert"))
						.toHaveText("Couldn't open that organization.")
						.expect(openMember)
						.toBeDisabled(false)
				}),
			),
		).resolves.toBeUndefined())

	it("an invitation accepted elsewhere is re-read instead of failing forever", () =>
		expect(
			scene(
				Effect.gen(function* () {
					const s = yield* entered([], [INVITATION])
					s.click(joinHeartbeat)
						.resolve(
							AcceptUserInvitation,
							CreateOrgMessage.FailedJoin({ message: "This invitation is no longer pending" }),
						)
						.expect(HtmlLocator.role("alert"))
						.toHaveText("This invitation is no longer pending")
						.expectExact(LoadUserInvitations.make())
						.resolve(LoadUserInvitations, CreateOrgMessage.LoadedInvitations({ invitations: [] }))
						.expect(joinHeartbeat)
						.toBeAbsent()
				}),
			),
		).resolves.toBeUndefined())

	it("signing out asks Clerk to sign out", () =>
		expect(
			scene(
				Effect.gen(function* () {
					const s = yield* entered([], [])
					s.click(HtmlLocator.role("button", { name: "Sign out" }))
						.expectExact(SignOutOfClerk.make())
						.resolve(SignOutOfClerk, CreateOrgMessage.CompletedLeave())
				}),
			),
		).resolves.toBeUndefined())
})
