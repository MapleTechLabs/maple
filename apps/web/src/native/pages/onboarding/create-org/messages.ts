// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** `/org-required`'s phases and messages, and the Clerk and API requests that answer them. */
import { Command, UiSchema } from "@effect/ui"
import { MapleRegion } from "@maple/domain/organization-regions"
import { Effect, Schema } from "effect"
import { createFailureMessage } from "../../../model/onboarding/create-org"
import { MapleInternalApiClient } from "../../../../platform/api-clients"
import { acceptUserInvitation, pendingUserInvitations, UserInvitation } from "../../../../platform/clerk"
import { signOutClearingSaved } from "../../../queries/persistence"
import { createOrganization, openOrganization } from "../../../root/shell/org-switcher"

/**
 * One thing at a time. `Created`: Clerk made the org but `setActive` has not landed; it keeps the
 * name and region it was made with, so Create only retries opening that org, in its own region.
 */
export const Phase = UiSchema.TaggedEnum({
	Idle: {},
	Creating: { name: Schema.String, region: MapleRegion },
	Created: {
		orgId: Schema.String,
		name: Schema.String,
		region: MapleRegion,
		isOpening: Schema.Boolean,
	},
	Joining: { id: Schema.String },
	Opening: { id: Schema.String },
})
export type Phase = typeof Phase.Type

export const CreateOrgModel = Schema.Struct({
	name: Schema.String,
	/** The work domain the suggested name came from, for the hint under the field. */
	suggestedFrom: Schema.NullOr(Schema.String),
	region: MapleRegion,
	phase: Phase,
	errorMessage: Schema.NullOr(Schema.String),
	/** `null` until Clerk answers; a failed read shows none. */
	invitations: Schema.NullOr(Schema.Array(UserInvitation)),
	/** Clerk could not list the invitations, so their absence says nothing. */
	invitationsError: Schema.NullOr(Schema.String),
})
export type CreateOrgModel = typeof CreateOrgModel.Type

/** A write or a page leave is out: every other action waits for it. */
export const isBusy = (phase: Phase): boolean =>
	phase._tag === "Created" ? phase.isOpening : phase._tag !== "Idle"

/** The name and region are fixed once a create starts, and stay so for the org it made. */
export const isOrgFixed = (phase: Phase): boolean => phase._tag === "Creating" || phase._tag === "Created"

export const CreateOrgMessage = UiSchema.TaggedEnum({
	ChangedName: { value: Schema.String },
	PickedRegion: { region: MapleRegion },
	SubmittedCreate: {},
	SucceededCreate: { orgId: Schema.String },
	FailedCreate: { message: Schema.String },
	LoadedInvitations: { invitations: Schema.Array(UserInvitation) },
	FailedLoadInvitations: { message: Schema.String },
	ClickedJoin: { invitationId: Schema.String },
	SucceededJoin: { orgId: Schema.String },
	FailedJoin: { message: Schema.String },
	ClickedOpen: { orgId: Schema.String, targetUrl: Schema.NullOr(Schema.String) },
	ClickedSignOut: {},
	/** The page is leaving for the new org (`setActive` then reload), or Clerk is signing out. */
	CompletedLeave: {},
	/** Clerk refused to make the org active, so the page stays instead of reloading onto no org. */
	FailedLeave: { message: Schema.String },
})
export type CreateOrgMessage = typeof CreateOrgMessage.Type

/** The invitations Clerk holds for this user. */
export class LoadUserInvitations extends Command.Service<LoadUserInvitations>()(
	"onboarding/LoadUserInvitations",
	{ success: CreateOrgMessage },
) {
	static readonly layer = this.toLayer(() =>
		pendingUserInvitations.pipe(
			Effect.map((invitations) => CreateOrgMessage.LoadedInvitations({ invitations })),
			Effect.catch((error) =>
				Effect.succeed(CreateOrgMessage.FailedLoadInvitations({ message: error.message })),
			),
		),
	)
}

/** `organizationCreation.create`; a 401 a fresh token did not fix asks for a new sign-in. */
export class CreateFirstOrganization extends Command.Service<CreateFirstOrganization>()(
	"onboarding/CreateFirstOrganization",
	{ args: { name: Schema.String, region: MapleRegion }, success: CreateOrgMessage },
) {
	static readonly layer = this.toLayer(
		Effect.gen(function* () {
			const client = yield* MapleInternalApiClient
			return ({ name, region }) =>
				createOrganization(name, region).pipe(
					Effect.provideService(MapleInternalApiClient, client),
					Effect.map((orgId) => CreateOrgMessage.SucceededCreate({ orgId })),
					Effect.catch((error) =>
						Effect.succeed(
							CreateOrgMessage.FailedCreate({ message: createFailureMessage(error) }),
						),
					),
				)
		}),
	)
}

/** Accepts one of the user's invitations: the org it joins. */
export class AcceptUserInvitation extends Command.Service<AcceptUserInvitation>()(
	"onboarding/AcceptUserInvitation",
	{ args: { invitationId: Schema.String }, success: CreateOrgMessage },
) {
	static readonly layer = this.toLayer(({ invitationId }) =>
		acceptUserInvitation(invitationId).pipe(
			Effect.map((orgId) => CreateOrgMessage.SucceededJoin({ orgId })),
			Effect.catch((error) => Effect.succeed(CreateOrgMessage.FailedJoin({ message: error.message }))),
		),
	)
}

/** `setActive`, then a reload onto the org (or its region's app); stays pending while the page leaves. */
export class OpenFirstOrganization extends Command.Service<OpenFirstOrganization>()(
	"onboarding/OpenFirstOrganization",
	{
		args: { orgId: Schema.String, targetUrl: Schema.NullOr(Schema.String) },
		success: CreateOrgMessage,
	},
) {
	static readonly layer = this.toLayer(({ orgId, targetUrl }) =>
		openOrganization(orgId, targetUrl).pipe(
			Effect.as(CreateOrgMessage.CompletedLeave()),
			Effect.catch((error) => Effect.succeed(CreateOrgMessage.FailedLeave({ message: error.message }))),
		),
	)
}

/** Clerk's sign-out; the root's gates take the signed-out session from there. */
export class SignOutOfClerk extends Command.Service<SignOutOfClerk>()("onboarding/SignOutOfClerk", {
	success: CreateOrgMessage,
}) {
	static readonly layer = this.toLayer(() =>
		signOutClearingSaved.pipe(Effect.as(CreateOrgMessage.CompletedLeave())),
	)
}
