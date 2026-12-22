/** The Members tab's writes: invitations and removals through clerk-js, role changes through Maple's API. */
import { Command } from "effect/ui"
import { UserId } from "@maple/primitives"
import { failureMessage, toLoadFailure } from "@maple/views/data/load-failure"
import { Number as Num, Array as Arr, Effect, Option, Result, Schema } from "effect"
import { trackProduct } from "../../../data/analytics"
import { MapleInternalApiClient } from "../../../platform/api-clients"
import {
	ClerkActionError,
	type ClerkInvitationResource,
	type ClerkMembershipResource,
	clerkTry,
	currentClerkOrganization,
} from "../../../platform/clerk"
import { setMemberRole } from "../roles/roles"
import { ClerkOrganizationTag, OrganizationAdminsTag } from "../../../queries/settings-general"
import {
	CLERK_PAGE_SIZE,
	InvitationsTag,
	invitationsPage,
	MembersTag,
	membershipsPage,
} from "../../../queries/settings-members"
import { RolesTag } from "../../../queries/settings-roles"
import { MembersTabMessage as Msg, OrgRole, RoleChange } from "./model"

/** The resource behind a row: the list pages are read again until the id turns up. */
const findInPages = <A extends { readonly id: string }>(
	read: (
		page: number,
	) => Effect.Effect<{ readonly data: ReadonlyArray<A>; readonly total_count: number }, ClerkActionError>,
	id: string,
	page = 1,
): Effect.Effect<Option.Option<A>, ClerkActionError> =>
	Effect.flatMap(read(page), (result) => {
		const found = Arr.findFirst(result.data, (item) => item.id === id)
		return Option.isSome(found) || Num.multiply(page, CLERK_PAGE_SIZE) >= result.total_count
			? Effect.succeed(found)
			: findInPages(read, id, Num.increment(page))
	})

const gone = (message: string) => new ClerkActionError({ message, cause: undefined })

const withMembership = <A>(
	id: string,
	use: (member: ClerkMembershipResource) => Effect.Effect<A, ClerkActionError>,
) =>
	currentClerkOrganization.pipe(
		Effect.flatMap((organization) => findInPages((page) => membershipsPage(organization, page), id)),
		Effect.flatMap(
			Option.match({
				onNone: () => Effect.fail(gone("That member is no longer in the organization")),
				onSome: use,
			}),
		),
	)

const withInvitation = <A>(
	id: string,
	use: (invitation: ClerkInvitationResource) => Effect.Effect<A, ClerkActionError>,
) =>
	currentClerkOrganization.pipe(
		Effect.flatMap((organization) => findInPages((page) => invitationsPage(organization, page), id)),
		Effect.flatMap(
			Option.match({
				onNone: () => Effect.fail(gone("That invitation is no longer pending")),
				onSome: use,
			}),
		),
	)

const invite = (email: string, role: OrgRole, fallback: string) =>
	currentClerkOrganization.pipe(
		Effect.flatMap((organization) =>
			clerkTry(fallback, () => organization.inviteMember({ emailAddress: email, role })),
		),
	)

export class RetryMembersOrg extends Command.Service<RetryMembersOrg>()("members/RetryOrg", {
	invalidates: () => [ClerkOrganizationTag],
}) {
	static readonly layer = this.toLayer(() => Effect.void)
}

export class RetryMembers extends Command.Service<RetryMembers>()("members/RetryMembers", {
	invalidates: () => [MembersTag],
}) {
	static readonly layer = this.toLayer(() => Effect.void)
}

export class RetryInvitations extends Command.Service<RetryInvitations>()("members/RetryInvitations", {
	invalidates: () => [InvitationsTag],
}) {
	static readonly layer = this.toLayer(() => Effect.void)
}

export class RetryRoles extends Command.Service<RetryRoles>()("members/RetryRoles", {
	invalidates: () => [RolesTag],
}) {
	static readonly layer = this.toLayer(() => Effect.void)
}

export class InviteMember extends Command.Service<InviteMember>()("members/InviteMember", {
	args: { email: Schema.String, role: OrgRole },
	success: Msg,
	invalidates: () => [InvitationsTag],
}) {
	static readonly layer = this.toLayer(
		Effect.succeed(({ email, role }) =>
			invite(email, role, "Couldn't send invitation").pipe(
				Effect.match({
					onSuccess: () => Msg.SucceededInvite({ email, role }),
					onFailure: (error) => Msg.FailedInvite({ error: error.message }),
				}),
			),
		),
	)
}

/** A sent invitation is the `member_invited` product event. */
export class TrackMemberInvited extends Command.Service<TrackMemberInvited>()("members/TrackMemberInvited", {
	args: { role: OrgRole },
}) {
	static readonly layer = this.toLayer(
		Effect.succeed(({ role }) => trackProduct("member_invited", { role })),
	)
}

/** Through Maple's API, which keeps a custom role's permissions on the membership in step. */
export class SetMemberRole extends Command.Service<SetMemberRole>()("members/SetMemberRole", {
	args: RoleChange.fields,
	success: Msg,
	// The role counts change too, and whether the viewer is the only admin.
	invalidates: () => [MembersTag, RolesTag, OrganizationAdminsTag],
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			MapleInternalApiClient,
			(client) => (change) =>
				setMemberRole(UserId.make(change.userId), change.ref).pipe(
					Effect.provideService(MapleInternalApiClient, client),
					Effect.match({
						onSuccess: () => Msg.SucceededRoleChange(change),
						onFailure: (error) =>
							Msg.FailedRoleChange({ ...change, error: failureMessage(toLoadFailure(error)) }),
					}),
				),
		),
	)
}

export class RemoveMember extends Command.Service<RemoveMember>()("members/RemoveMember", {
	args: { memberId: Schema.String, name: Schema.String },
	success: Msg,
	invalidates: () => [MembersTag, RolesTag, OrganizationAdminsTag],
}) {
	static readonly layer = this.toLayer(
		Effect.succeed(({ memberId, name }) =>
			withMembership(memberId, (member) =>
				clerkTry("Couldn't remove member", () => member.destroy()),
			).pipe(
				Effect.match({
					onSuccess: () => Msg.SucceededRemove({ name }),
					onFailure: (error) => Msg.FailedRemove({ error: error.message }),
				}),
			),
		),
	)
}

export class RevokeInvitation extends Command.Service<RevokeInvitation>()("members/RevokeInvitation", {
	args: { id: Schema.String, email: Schema.String },
	success: Msg,
	invalidates: () => [InvitationsTag],
}) {
	static readonly layer = this.toLayer(
		Effect.succeed(({ id, email }) =>
			withInvitation(id, (invitation) =>
				clerkTry("Couldn't revoke invitation", () => invitation.revoke()),
			).pipe(
				Effect.match({
					onSuccess: () => Msg.SucceededRevoke({ email }),
					onFailure: (error) => Msg.FailedRevoke({ error: error.message }),
				}),
			),
		),
	)
}

/** Clerk has no resend: revoke the old invitation, then invite the same email with the same role. */
export class ResendInvitation extends Command.Service<ResendInvitation>()("members/ResendInvitation", {
	args: { id: Schema.String, email: Schema.String, role: OrgRole },
	success: Msg,
	invalidates: () => [InvitationsTag],
}) {
	static readonly layer = this.toLayer(
		Effect.succeed(({ id, email, role }) =>
			Effect.gen(function* () {
				const revoked = yield* withInvitation(id, (invitation) =>
					clerkTry("Couldn't resend invitation", () => invitation.revoke()),
				).pipe(Effect.result)
				if (Result.isFailure(revoked))
					return Msg.SettledResend({ id, email, isRevoked: false, error: revoked.failure.message })
				const sent = yield* invite(
					email,
					role,
					`The old invitation was revoked but a new one could not be sent. Invite ${email} again.`,
				).pipe(Effect.result)
				return Msg.SettledResend({
					id,
					email,
					isRevoked: true,
					error: Result.isFailure(sent) ? sent.failure.message : null,
				})
			}),
		),
	)
}
