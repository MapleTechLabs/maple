import { MapleRegion } from "@maple/domain/organization-regions"
import { UnauthorizedError } from "@maple/domain/http"
import { Cause, Option, Schema } from "effect"
import { defineTaggedUnion } from "@maple/views/data/tagged-union"
import { suggestOrganizationName } from "./onboarding-org-name"
import { currentRegion } from "../../../platform/region"
import { type ClerkUser, UserInvitation } from "../../../platform/clerk"
import { type OrganizationCreateError } from "../../../root/shell/org-switcher"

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

export const SIGN_IN_EXPIRED_MESSAGE =
	"Your sign-in expired before the organization was created. Reload the page to sign in again."

/** A 401 that a fresh token did not fix: another click cannot help, signing in again can. */
export const createFailureMessage = (error: OrganizationCreateError): string =>
	Cause.isCause(error.cause) &&
	Option.exists(Cause.findErrorOption(error.cause), Schema.is(UnauthorizedError))
		? SIGN_IN_EXPIRED_MESSAGE
		: error.message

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
