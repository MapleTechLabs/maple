import { OrgId } from "@maple/domain"
import { MapleRegion } from "@maple/domain/organization-regions"
import { Array as Arr, Option } from "effect"
import type { Html, HtmlBuilder } from "foldkit/html"
import {
	click,
	Command,
	expect as expectView,
	given,
	label,
	Mount,
	role,
	scene,
	submit,
	text,
	type,
} from "foldkit/scene"
import { describe, expect, test } from "vitest"
import { currentRegion } from "../../platform/region"
import type { ClerkOrganization } from "../../platform/clerk"
import {
	CreateOrganization,
	init,
	JoinInvitation,
	LeaveFor,
	LoadInvitations,
	Message,
	type Model,
	MountDitherField,
	update,
} from "./create-org"
import { view as createOrgView } from "./create-org-view"

const member: ClerkOrganization = {
	id: OrgId.make("org_redirect"),
	name: "Redirect test US",
	imageUrl: "",
	homeRegion: "us",
	isServedHere: true,
	isRegionOpen: false,
	flags: {
		aiAutoTriage: false,
		cloudSecurity: false,
		dataSources: false,
		llmEvals: false,
		profiling: false,
		securityAudit: false,
		securityPosture: false,
	},
}

const view = (model: Model, h: HtmlBuilder<Message>): Html => createOrgView(h, model, "david@acme.dev", [])
const memberView = (model: Model, h: HtmlBuilder<Message>): Html =>
	createOrgView(h, model, "david@acme.dev", [member])

const user = Option.some({ fullName: "David Smith", email: "david@acme.dev", imageUrl: "" })
const mounted = Mount.resolve(MountDitherField, Message.CompletedMountDitherField())
const nameField = label("What should we call it?")
const form = role("form", { name: "Create your organization" })

const invited = update(
	init(user).model,
	Message.LoadedInvitations({
		invitations: [{ id: "orginv_1", orgId: "org_heartbeat", orgName: "Heartbeat", imageUrl: "" }],
	}),
).model

describe("create your first organization", () => {
	test("the name is guessed from the work email and the button follows what is typed", () => {
		scene(
			{ update, view },
			given(init(user).model),
			mounted,
			expectView(role("heading", { name: "Give your team a home" })).toExist(),
			expectView(nameField).toHaveValue("Acme"),
			expectView(text("We guessed from acme.dev. Rename it whenever you like.")).toExist(),
			type(nameField, "Acme Labs"),
			expectView(role("button", { name: "Create Acme Labs" })).toExist(),
		)
	})

	test("creating sends the name and region, then opens the new org", () => {
		scene(
			{ update, view },
			given(init(user).model),
			mounted,
			submit(form),
			Command.expectExact(CreateOrganization({ name: "Acme", region: currentRegion })),
			expectView(role("button", { name: "Create Acme" })).toBeDisabled(),
			Command.resolve(CreateOrganization, Message.SucceededCreate({ orgId: "org_acme" })),
			Command.expectExact(LeaveFor({ orgId: "org_acme", targetUrl: null })),
			Command.resolve(LeaveFor, Message.CompletedLeave()),
		)
	})

	test("a refused create shows the API's reason and lets them try again", () => {
		scene(
			{ update, view },
			given(init(user).model),
			mounted,
			submit(form),
			Command.resolve(CreateOrganization, Message.FailedCreate({ message: "Name is already taken" })),
			expectView(text("Name is already taken")).toExist(),
			expectView(role("button", { name: "Create Acme" })).not.toBeDisabled(),
		)
	})

	test("a failure without a reason still tells them it did not work", () => {
		scene(
			{ update, view },
			given(init(user).model),
			mounted,
			submit(form),
			Command.resolve(CreateOrganization, Message.FailedCreate({ message: "" })),
			expectView(text("Couldn't create your organization. Try again.")).toExist(),
		)
	})

	test("an org created but not opened is opened on retry, never created twice", () => {
		scene(
			{ update, view },
			given(init(user).model),
			mounted,
			submit(form),
			Command.resolve(CreateOrganization, Message.SucceededCreate({ orgId: "org_acme" })),
			Command.resolve(LeaveFor, Message.FailedLeave({ message: "Couldn't open that organization." })),
			expectView(nameField).toBeDisabled(),
			submit(form),
			Command.expectExact(LeaveFor({ orgId: "org_acme", targetUrl: null })),
			Command.resolve(LeaveFor, Message.CompletedLeave()),
		)
	})

	test("a created org reopens in the region it was made in, whatever is picked after", () => {
		const other =
			MapleRegion.literals[0] === currentRegion ? MapleRegion.literals[1] : MapleRegion.literals[0]
		const created = Arr.reduce(
			[
				Message.SubmittedCreate(),
				Message.SucceededCreate({ orgId: "org_acme" }),
				Message.FailedLeave({ message: "Couldn't open that organization." }),
				Message.PickedRegion({ region: other }),
				Message.ChangedName({ value: "Other" }),
			],
			init(user).model,
			(model, message) => update(model, message).model,
		)
		expect(created.region).toBe(currentRegion)
		expect(created.name).toBe("Acme")
		expect(update(created, Message.SubmittedCreate()).commands).toMatchObject([
			{ name: "OpenFirstOrganization", args: { orgId: "org_acme", targetUrl: null } },
		])
	})

	test("a create answer with no create out is dropped", () => {
		const idle = init(user).model
		expect(update(idle, Message.SucceededCreate({ orgId: "org_acme" })).commands ?? []).toEqual([])
		expect(update(idle, Message.FailedCreate({ message: "late" })).model.errorMessage).toBeNull()
	})

	test("a failed invitation read says so instead of looking like none", () => {
		scene(
			{ update, view },
			given(
				update(init(user).model, Message.FailedLoadInvitations({ message: "Session expired" })).model,
			),
			mounted,
			expectView(text("Couldn't check whether anyone invited you: Session expired")).toExist(),
		)
	})

	test("an empty name cannot be submitted", () => {
		scene(
			{ update, view },
			given(init(user).model),
			mounted,
			type(nameField, "   "),
			expectView(role("button", { name: "Create your organization" })).toBeDisabled(),
			submit(form),
			Command.expectNone(),
		)
	})

	test("an invitation can be joined instead of creating a new org", () => {
		scene(
			{ update, view },
			given(invited),
			mounted,
			expectView(text("Heartbeat")).toExist(),
			click(role("button", { name: "Join Heartbeat" })),
			Command.expectExact(JoinInvitation({ invitationId: "orginv_1" })),
			expectView(role("button", { name: "Create Acme" })).toBeDisabled(),
			Command.resolve(JoinInvitation, Message.SucceededJoin({ orgId: "org_heartbeat" })),
			Command.expectExact(LeaveFor({ orgId: "org_heartbeat", targetUrl: null })),
			Command.resolve(LeaveFor, Message.CompletedLeave()),
		)
	})

	test("an org the user already belongs to can be opened instead of creating another", () => {
		scene(
			{ update, view: memberView },
			given(init(user).model),
			mounted,
			click(role("button", { name: "Open Redirect test US" })),
			Command.expectExact(LeaveFor({ orgId: "org_redirect", targetUrl: null })),
			expectView(role("button", { name: "Create Acme" })).toBeDisabled(),
			Command.resolve(LeaveFor, Message.CompletedLeave()),
		)
	})

	test("if Clerk will not open the org, the page stays and says so", () => {
		scene(
			{ update, view: memberView },
			given(init(user).model),
			mounted,
			click(role("button", { name: "Open Redirect test US" })),
			Command.resolve(LeaveFor, Message.FailedLeave({ message: "Couldn't open that organization." })),
			expectView(text("Couldn't open that organization.")).toExist(),
			expectView(role("button", { name: "Open Redirect test US" })).not.toBeDisabled(),
		)
	})

	test("an invitation accepted elsewhere is re-read instead of failing forever", () => {
		scene(
			{ update, view },
			given(invited),
			mounted,
			click(role("button", { name: "Join Heartbeat" })),
			Command.resolve(
				JoinInvitation,
				Message.FailedJoin({ message: "This invitation is no longer pending" }),
			),
			expectView(text("This invitation is no longer pending")).toExist(),
			Command.resolve(LoadInvitations, Message.LoadedInvitations({ invitations: [] })),
			expectView(role("button", { name: "Join Heartbeat" })).not.toExist(),
		)
	})
})
