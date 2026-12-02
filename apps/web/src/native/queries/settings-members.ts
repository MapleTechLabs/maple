// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The Members tab's reads: the organization's memberships and pending invitations off clerk-js, and its roles. */
import { RoleListResponse } from "@maple/domain/http"
import * as Policy from "@maple/domain/policy"
import { Query } from "@effect/ui"
import { LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { Array as Arr, Effect, Option, Schema } from "effect"
import { MapleInternalApiClient } from "../../platform/api-clients"
import {
	type ClerkInvitationResource,
	type ClerkMembershipResource,
	type ClerkOrganizationResource,
	clerkTry,
	currentClerkOrganization,
} from "../../platform/clerk"
import { memberDisplayName } from "../../page/settings/kit/members"
import { listRoles } from "../../page/settings/roles/roles"

/** Clerk's default page size for its paginated lists. */
export const CLERK_PAGE_SIZE = 10

export const MemberRow = Schema.Struct({
	id: Schema.String,
	name: Schema.String,
	identifier: Schema.String,
	/** `publicUserData.imageUrl`, `""` without one. */
	imageUrl: Schema.String,
	/** The member's user id, which a role change addresses. */
	userId: Schema.String,
	role: Schema.String,
	/** On `org:custom`, the custom role the membership names; `null` on a built-in role. */
	customRoleId: Schema.NullOr(Schema.String),
	createdAtMs: Schema.Number,
	isCurrentUser: Schema.Boolean,
})
export type MemberRow = typeof MemberRow.Type

export const InvitationRow = Schema.Struct({
	id: Schema.String,
	email: Schema.String,
	role: Schema.String,
	createdAtMs: Schema.Number,
})
export type InvitationRow = typeof InvitationRow.Type

const PageOf = <S extends Schema.Top>(row: S) =>
	Schema.Struct({ rows: Schema.Array(row), total: Schema.Number, page: Schema.Number })
export const MembersPage = PageOf(MemberRow)
export type MembersPage = typeof MembersPage.Type
export const InvitationsPage = PageOf(InvitationRow)
export type InvitationsPage = typeof InvitationsPage.Type

/** A membership, an invitation or a role changed: the lists read again. */
export const MembersTag = Query.Tag("clerkMembers")
export const InvitationsTag = Query.Tag("clerkInvitations")
export const RolesTag = Query.Tag("orgRoles")

const memberRow = (member: ClerkMembershipResource, userId: string | null): MemberRow => ({
	id: member.id,
	name: memberDisplayName(member.publicUserData) ?? "Unknown",
	identifier: member.publicUserData?.identifier ?? "",
	// Clerk's generated silhouette is not the member's; the warm initials tile stands in.
	imageUrl: member.publicUserData?.hasImage === true ? member.publicUserData.imageUrl : "",
	userId: member.publicUserData?.userId ?? "",
	role: member.role,
	customRoleId:
		member.role === Policy.CUSTOM_ROLE_CLERK_KEY
			? Option.getOrNull(
					Option.map(
						Policy.membershipRoleFromMetadata(member.publicMetadata),
						(role): string => role.id,
					),
				)
			: null,
	createdAtMs: member.createdAt.getTime(),
	isCurrentUser: userId !== null && member.publicUserData?.userId === userId,
})

const invitationRow = (invitation: ClerkInvitationResource): InvitationRow => ({
	id: invitation.id,
	email: invitation.emailAddress,
	role: invitation.role,
	createdAtMs: invitation.createdAt.getTime(),
})

export const membershipsPage = (organization: ClerkOrganizationResource, page: number) =>
	clerkTry("Couldn't load members", () =>
		organization.getMemberships({ initialPage: page, pageSize: CLERK_PAGE_SIZE }),
	)

export const invitationsPage = (organization: ClerkOrganizationResource, page: number) =>
	clerkTry("Couldn't load invitations", () =>
		organization.getInvitations({ initialPage: page, pageSize: CLERK_PAGE_SIZE, status: ["pending"] }),
	)

/** The page after `last`, while the pages read so far hold fewer rows than the list's total. */
const nextPage = (last: { readonly page: number; readonly total: number }) =>
	last.page * CLERK_PAGE_SIZE < last.total ? Option.some(last.page + 1) : Option.none()

/** The active organization's memberships, a page at a time (Load more). */
export class ListMembers extends Query.InfiniteService<ListMembers>()("maple/ListMembers", {
	args: { orgId: Schema.String },
	page: MembersPage,
	items: (page: MembersPage) => page.rows,
	key: (row) => row.id,
	cursor: Schema.Number,
	next: nextPage,
	error: LoadFailure,
	staleTime: "30 seconds",
	tags: [MembersTag],
}) {
	static readonly layer = this.toLayer((_args, cursor) => {
		const page = Option.getOrElse(cursor, () => 1)
		return currentClerkOrganization.pipe(
			Effect.flatMap((organization) => membershipsPage(organization, page)),
			Effect.mapBoth({
				onSuccess: (result): MembersPage => {
					const userId = window.Clerk?.user?.id ?? null
					return {
						rows: Arr.map(result.data, (member) => memberRow(member, userId)),
						total: result.total_count,
						page,
					}
				},
				onFailure: toLoadFailure,
			}),
		)
	})
}

/** The pending invitations; Clerk answers 403 to a member, so only managers read them. */
export class ListInvitations extends Query.InfiniteService<ListInvitations>()("maple/ListInvitations", {
	args: { orgId: Schema.String },
	page: InvitationsPage,
	items: (page: InvitationsPage) => page.rows,
	key: (row) => row.id,
	cursor: Schema.Number,
	next: nextPage,
	error: LoadFailure,
	staleTime: "30 seconds",
	tags: [InvitationsTag],
}) {
	static readonly layer = this.toLayer((_args, cursor) => {
		const page = Option.getOrElse(cursor, () => 1)
		return currentClerkOrganization.pipe(
			Effect.flatMap((organization) => invitationsPage(organization, page)),
			Effect.mapBoth({
				onSuccess: (result): InvitationsPage => ({
					rows: Arr.map(result.data, invitationRow),
					total: result.total_count,
					page,
				}),
				onFailure: toLoadFailure,
			}),
		)
	})
}

/** The built-in and custom roles with their member counts. */
export class ListOrgRoles extends Query.Service<ListOrgRoles>()("maple/ListOrgRoles", {
	args: { orgId: Schema.String },
	success: RoleListResponse,
	error: LoadFailure,
	staleTime: "30 seconds",
	tags: [RolesTag],
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			MapleInternalApiClient,
			(client) => () =>
				listRoles.pipe(
					Effect.provideService(MapleInternalApiClient, client),
					Effect.mapError(toLoadFailure),
				),
		),
	)
}
