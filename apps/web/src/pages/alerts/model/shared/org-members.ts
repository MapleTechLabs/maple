import type { OrgMembersResponse } from "@maple/domain/http"
import { UserId } from "@maple/domain/http"
import * as Policy from "@maple/domain/policy"
import { failureMessage, toLoadFailure } from "@maple/views/data/load-failure"
import { Array as Arr, Effect, Option, Schema } from "effect"
import { MapleInternalApiClient } from "../../../../platform/api-clients"

// The org's members as the on-call pickers and names read them. The API lists them server-side:
// Clerk refuses the browser's membership list to roles without its memberships read permission.

export const OrgMember = Schema.Struct({
	userId: UserId,
	name: Schema.String,
	email: Schema.String,
	/** `""` without an uploaded image: the warm initials tile stands in. */
	imageUrl: Schema.String,
	/** Holds `incidents:respond`. */
	canRespondToIncidents: Schema.Boolean,
})

export type OrgMember = typeof OrgMember.Type

/** Every listed member, named by first and last name, else by email. */
export const membersOf = (response: OrgMembersResponse): ReadonlyArray<OrgMember> =>
	Arr.map(response.members, (member) => ({
		userId: member.userId,
		name: member.name || member.identifier || "Unknown member",
		email: member.identifier,
		imageUrl: member.imageUrl ?? "",
		canRespondToIncidents: Policy.can(member.permissions, "incidents:respond"),
	}))

export const listOrgMembers: Effect.Effect<
	ReadonlyArray<OrgMember>,
	string,
	MapleInternalApiClient
> = Effect.flatMap(MapleInternalApiClient, (client) => client.roles.directory()).pipe(
	Effect.mapBoth({
		onSuccess: membersOf,
		onFailure: (error) => failureMessage(toLoadFailure(error)),
	}),
)

/**
 * A member by id; someone who left the org reads as "A former member". Until the members load, or
 * after a failed read, an unknown id reads neutrally as "Member".
 */
export const memberName = (
	members: ReadonlyArray<OrgMember> | null,
	userId: string,
	/** What someone who left the org reads as, where the default does not fit. */
	formerName = "A former member",
): string =>
	Option.getOrElse(
		Option.map(
			Arr.findFirst(members ?? [], (member) => member.userId === userId),
			(member) => member.name,
		),
		() => (members === null ? "Member" : formerName),
	)

export const memberOf = (
	members: ReadonlyArray<OrgMember> | null,
	userId: string,
): Option.Option<OrgMember> => Arr.findFirst(members ?? [], (member) => member.userId === userId)

/** A member's avatar as a `personLabel` option: no key when the member is unknown. */
export const memberImageOf = (
	members: ReadonlyArray<OrgMember> | null,
	userId: string,
): { readonly imageUrl?: string } =>
	Option.match(memberOf(members, userId), {
		onNone: () => ({}),
		onSome: (member) => ({ imageUrl: member.imageUrl }),
	})
