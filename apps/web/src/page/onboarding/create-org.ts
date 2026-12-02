import { MapleRegion } from "@maple/domain/organization-regions"
import { UnauthorizedError } from "@maple/domain/http"
import { Cause, Effect, Option, Schema, String as Str } from "effect"
import { Command, Mount, type Update } from "foldkit"
import { defineMessageUnion } from "@maple/views/data/tagged-union"
import { defineTaggedUnion } from "@maple/views/data/tagged-union"
import { suggestOrganizationName } from "./onboarding-org-name"
import { currentRegion } from "../../platform/region"
import {
	acceptUserInvitation,
	type ClerkUser,
	pendingUserInvitations,
	signOutOfClerk,
	UserInvitation,
} from "../../platform/clerk"
import type { Resources } from "../../platform/resources"
import {
	createdTargetOf,
	createOrganization,
	openOrganization,
	type OrganizationCreateError,
} from "../../native/root/shell/org-switcher"
import { startDitherField } from "@maple/views/ui/dither-field"

// `/org-required`: a signed-in user with no organization names their first one (the name guessed from
// their email), picks its region, or joins an organization that already invited them.

/**
 * One thing at a time. `Created`: Clerk made the org but `setActive` has not landed; it keeps the
 * name and region it was made with, so Create only retries opening that org, in its own region.
 */
export const Phase = defineTaggedUnion({
	Idle: {},
	Creating: { name: Schema.String, region: MapleRegion },
	Created: { orgId: Schema.String, name: Schema.String, region: MapleRegion, isOpening: Schema.Boolean },
	Joining: { id: Schema.String },
	Opening: { id: Schema.String },
})
export type Phase = typeof Phase.Type

export const Model = Schema.TaggedStruct("OrgRequired", {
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
export type Model = typeof Model.Type

export const Message = defineMessageUnion({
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
	CompletedMountDitherField: {},
})
export type Message = typeof Message.Type

export const LoadInvitations = Command.define("LoadUserInvitations", {
	messages: [Message.LoadedInvitations, Message.FailedLoadInvitations],
	execute: pendingUserInvitations.pipe(
		Effect.map((invitations) => Message.LoadedInvitations({ invitations })),
		Effect.catch((error) => Effect.succeed(Message.FailedLoadInvitations({ message: error.message }))),
	),
})

export const SIGN_IN_EXPIRED_MESSAGE =
	"Your sign-in expired before the organization was created. Reload the page to sign in again."

/** A 401 that a fresh token did not fix: another click cannot help, signing in again can. */
export const createFailureMessage = (error: OrganizationCreateError): string =>
	Cause.isCause(error.cause) &&
	Option.exists(Cause.findErrorOption(error.cause), Schema.is(UnauthorizedError))
		? SIGN_IN_EXPIRED_MESSAGE
		: error.message

export const CreateOrganization = Command.define("CreateFirstOrganization", {
	args: { name: Schema.String, region: MapleRegion },
	messages: [Message.SucceededCreate, Message.FailedCreate],
	execute: ({ name, region }) =>
		createOrganization(name, region).pipe(
			Effect.map((orgId) => Message.SucceededCreate({ orgId })),
			Effect.catch((error) =>
				Effect.succeed(Message.FailedCreate({ message: createFailureMessage(error) })),
			),
		),
})

export const JoinInvitation = Command.define("AcceptUserInvitation", {
	args: { invitationId: Schema.String },
	messages: [Message.SucceededJoin, Message.FailedJoin],
	execute: ({ invitationId }) =>
		acceptUserInvitation(invitationId).pipe(
			Effect.map((orgId) => Message.SucceededJoin({ orgId })),
			Effect.catch((error) => Effect.succeed(Message.FailedJoin({ message: error.message }))),
		),
})

/** Stays pending while the page reloads onto the org; the root's gates take it from there. */
export const LeaveFor = Command.define("OpenFirstOrganization", {
	args: { orgId: Schema.String, targetUrl: Schema.NullOr(Schema.String) },
	messages: [Message.CompletedLeave, Message.FailedLeave],
	execute: ({ orgId, targetUrl }) =>
		openOrganization(orgId, targetUrl).pipe(
			Effect.as(Message.CompletedLeave()),
			Effect.catch((error) => Effect.succeed(Message.FailedLeave({ message: error.message }))),
		),
})

const SignOut = Command.define("OrgRequiredSignOut", {
	messages: [Message.CompletedLeave],
	execute: signOutOfClerk.pipe(Effect.as(Message.CompletedLeave())),
})

/** The preview's dithered backdrop, drawn until the canvas unmounts. */
export const MountDitherField = Mount.define("MountOnboardingDitherField", {
	messages: [Message.CompletedMountDitherField],
	execute: ({ element }) =>
		Effect.acquireRelease(
			Effect.sync(() =>
				element instanceof HTMLCanvasElement ? startDitherField(element) : () => undefined,
			),
			(stop) => Effect.sync(stop),
		).pipe(Effect.as(Message.CompletedMountDitherField())),
})

type Result = Update.Return<Model, Message, Resources>

/** The form before anything is typed: the name suggested from the user's email or name. */
export const initialModel = (maybeUser: Option.Option<ClerkUser>): Model => {
	const suggestion = suggestOrganizationName(
		Option.getOrNull(Option.flatMapNullishOr(maybeUser, (user) => user.email)),
		Option.getOrNull(Option.flatMapNullishOr(maybeUser, (user) => user.fullName)),
	)
	return Model.make({
		name: suggestion.name,
		suggestedFrom: suggestion.domain,
		region: currentRegion,
		phase: Phase.Idle(),
		errorMessage: null,
		invitations: null,
		invitationsError: null,
	})
}

export const init = (maybeUser: Option.Option<ClerkUser>): Result => ({
	model: initialModel(maybeUser),
	commands: [LoadInvitations()],
})

/** A write or a page leave is out: every other action waits for it. */
export const isBusy = (phase: Phase): boolean =>
	phase._tag === "Created" ? phase.isOpening : phase._tag !== "Idle"

/** The name and region are fixed once a create starts, and stay so for the org it made. */
export const isOrgFixed = (phase: Phase): boolean => phase._tag === "Creating" || phase._tag === "Created"

export const update = (model: Model, message: Message): Result =>
	Message.match<Result>(message, {
		ChangedName: ({ value }) =>
			isOrgFixed(model.phase) ? { model } : { model: { ...model, name: value, errorMessage: null } },
		PickedRegion: ({ region }) =>
			isBusy(model.phase) || isOrgFixed(model.phase) ? { model } : { model: { ...model, region } },
		SubmittedCreate: () => {
			const { phase } = model
			if (isBusy(phase)) return { model }
			if (phase._tag === "Created")
				return {
					model: { ...model, phase: { ...phase, isOpening: true }, errorMessage: null },
					commands: [LeaveFor({ orgId: phase.orgId, targetUrl: createdTargetOf(phase.region) })],
				}
			const name = Str.trim(model.name)
			return name === ""
				? { model }
				: {
						model: {
							...model,
							phase: Phase.Creating({ name: model.name, region: model.region }),
							errorMessage: null,
						},
						commands: [CreateOrganization({ name: model.name, region: model.region })],
					}
		},
		SucceededCreate: ({ orgId }) => {
			const { phase } = model
			if (phase._tag !== "Creating") return { model }
			return {
				model: {
					...model,
					name: phase.name,
					region: phase.region,
					phase: Phase.Created({ orgId, name: phase.name, region: phase.region, isOpening: true }),
				},
				commands: [LeaveFor({ orgId, targetUrl: createdTargetOf(phase.region) })],
			}
		},
		FailedCreate: ({ message: failure }) =>
			model.phase._tag !== "Creating"
				? { model }
				: {
						model: {
							...model,
							phase: Phase.Idle(),
							errorMessage:
								Str.trim(failure) || "Couldn't create your organization. Try again.",
						},
					},
		LoadedInvitations: ({ invitations }) => ({
			model: { ...model, invitations, invitationsError: null },
		}),
		FailedLoadInvitations: ({ message: failure }) => ({
			model: {
				...model,
				invitations: [],
				invitationsError: Str.trim(failure) || "Clerk did not answer.",
			},
		}),
		ClickedJoin: ({ invitationId }) =>
			isBusy(model.phase) || model.phase._tag === "Created"
				? { model }
				: {
						model: { ...model, phase: Phase.Joining({ id: invitationId }), errorMessage: null },
						commands: [JoinInvitation({ invitationId })],
					},
		// An invited org may live in another region: the reload lands on its wrong-region notice, one click from there.
		SucceededJoin: ({ orgId }) =>
			model.phase._tag !== "Joining"
				? { model }
				: { model, commands: [LeaveFor({ orgId, targetUrl: null })] },
		FailedJoin: ({ message: failure }) =>
			model.phase._tag !== "Joining"
				? { model }
				: {
						model: {
							...model,
							phase: Phase.Idle(),
							errorMessage: Str.trim(failure) || "Couldn't join that organization. Try again.",
						},
						// Accepted in another tab: the re-read drops the row, and the org shows up among the user's own.
						commands: [LoadInvitations()],
					},
		ClickedOpen: ({ orgId, targetUrl }) =>
			isBusy(model.phase) || model.phase._tag === "Created"
				? { model }
				: {
						model: { ...model, phase: Phase.Opening({ id: orgId }), errorMessage: null },
						commands: [LeaveFor({ orgId, targetUrl })],
					},
		ClickedSignOut: () => ({ model, commands: [SignOut()] }),
		CompletedLeave: () => ({ model }),
		// A created org stays the one Create opens; anything else goes back to idle.
		FailedLeave: ({ message: failure }) => ({
			model: {
				...model,
				phase: model.phase._tag === "Created" ? { ...model.phase, isOpening: false } : Phase.Idle(),
				errorMessage: failure,
			},
		}),
		CompletedMountDitherField: () => ({ model }),
	})
