/** Members as Settings names them: a display name, and the admin a locked control points to. */
import type { RoleMemberResponse } from "@maple/domain/http"
import { Array as Arr, Effect, Option, Predicate } from "effect"
import { MapleInternalApiClient } from "../../../../platform/api-clients"

interface MemberName {
	readonly firstName?: string | null
	readonly lastName?: string | null
	readonly identifier?: string | null
}

/** A member's display name: full name, else their sign-in identifier, else nothing. */
export const memberDisplayName = (user: MemberName | null | undefined): string | undefined => {
	const fullName = Arr.join(
		Arr.filter(
			[user?.firstName, user?.lastName],
			(part): part is string => Predicate.isNotNullish(part) && part !== "",
		),
		" ",
	)
	return fullName || user?.identifier || undefined
}

/** The organization's admins, read through the API: Clerk refuses the browser's list to most roles. */
export const listAdmins = Effect.flatMap(MapleInternalApiClient, (client) =>
	client.roles.members({ params: { roleId: "admin" } }),
).pipe(Effect.map((response) => response.members))

/** The first admin who is not the viewer: the notice never tells someone to ask themselves. */
export const otherAdminName = (
	admins: ReadonlyArray<Pick<RoleMemberResponse, "userId" | "name" | "identifier">>,
	viewerId: string | null | undefined,
): string | null =>
	Option.getOrNull(
		Option.map(
			Arr.findFirst(admins, (admin) => admin.userId !== viewerId),
			(admin) => admin.name || admin.identifier || null,
		),
	)
