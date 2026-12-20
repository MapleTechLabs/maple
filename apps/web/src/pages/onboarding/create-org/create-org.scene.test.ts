import { HtmlLocator, HtmlScene } from "effect/ui/html/testing"
import { Locator } from "effect/ui/testing"
import { DrawDitherField } from "@maple/views/kit/DitherField"
import { Effect, type Scope } from "effect"
import { describe, expect, it } from "vitest"
import type { ClerkOrganization } from "../../../platform/clerk"
import { currentRegion } from "../../../platform/region"
import { CreateOrgPageNoDeps } from "./CreateOrgPage"
import {
	AcceptUserInvitation,
	CreateFirstOrganization,
	CreateOrgMessage,
	LoadUserInvitations,
	OpenFirstOrganization,
	SignOutOfClerk,
} from "./messages"
import { EMAIL, INVITATION, MEMBER } from "./test-states"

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
	it("creating sends the name and region, then opens the new org", async () => {
		await expect(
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
		).resolves.toBeUndefined()

		// an org created but not opened is opened on retry, never created twice
		await expect(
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
		).resolves.toBeUndefined()

		// a created org reopens in the region it was made in; the region and name stay fixed
		await expect(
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
		).resolves.toBeUndefined()

		// an invitation can be joined instead of creating a new org
		await expect(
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
		).resolves.toBeUndefined()

		// an org the user already belongs to can be opened instead of creating another
		await expect(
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
		).resolves.toBeUndefined()
	})

	it("if Clerk will not open the org, the page stays and says so and signing out asks Clerk to sign out", async () => {
		await expect(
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
		).resolves.toBeUndefined()

		await expect(
			scene(
				Effect.gen(function* () {
					const s = yield* entered([], [])
					s.click(HtmlLocator.role("button", { name: "Sign out" }))
						.expectExact(SignOutOfClerk.make())
						.resolve(SignOutOfClerk, CreateOrgMessage.CompletedLeave())
				}),
			),
		).resolves.toBeUndefined()
	})
})
