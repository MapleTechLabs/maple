// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The organization's roles (the Roles and Members tabs) and who holds one, through the internal API. */
import { RoleKey, RoleListResponse, RoleMembersResponse } from "@maple/domain/http"
import * as Policy from "@maple/domain/policy"
import { Query } from "effect/ui"
import { LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { formatWarehouseDateTime, snapRangeForCache } from "@maple/query-client"
import { Number as Num, Array as Arr, Clock, Effect, Schema } from "effect"
import { MapleInternalApiClient } from "../platform/api-clients"
import { listRoleMembers, listRoles } from "../pages/settings/roles/roles"
import { readQuery } from "./define"
import { GetOverviewFacets } from "./overview"

/** A role was created, changed, deleted or given to someone: the list (and its counts) reads again. */
export const RolesTag = Query.Tag("orgRoles")

/** The built-in and custom roles with their member counts and first holders. */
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

/** Who holds a custom role, read when its delete dialog opens on a role someone holds. */
export class ListRoleHolders extends Query.Service<ListRoleHolders>()("maple/ListRoleHolders", {
	args: { roleId: Policy.CustomRoleId },
	success: RoleMembersResponse,
	error: LoadFailure,
	staleTime: "30 seconds",
	tags: [RolesTag],
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			MapleInternalApiClient,
			(client) =>
				({ roleId }: { readonly roleId: Policy.CustomRoleId }) =>
					listRoleMembers(roleId).pipe(
						Effect.provideService(MapleInternalApiClient, client),
						Effect.mapError(toLoadFailure),
					),
		),
	)
}

/** Who holds a role, built-in or custom: the role editor's Members tab. */
export class ListRoleMembers extends Query.Service<ListRoleMembers>()("maple/ListRoleMembers", {
	args: { roleId: RoleKey },
	success: RoleMembersResponse,
	error: LoadFailure,
	staleTime: "30 seconds",
	tags: [RolesTag],
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			MapleInternalApiClient,
			(client) =>
				({ roleId }: { readonly roleId: RoleKey }) =>
					listRoleMembers(roleId).pipe(
						Effect.provideService(MapleInternalApiClient, client),
						Effect.mapError(toLoadFailure),
					),
		),
	)
}

const NAMESPACE_WINDOW_MS = Num.multiply(Num.multiply(Num.multiply(Num.multiply(7, 24), 60), 60), 1000)

/** The namespaces the organization reported under in the last week, for a role's namespace limit. */
export class ListRecentNamespaces extends Query.Service<ListRecentNamespaces>()(
	"maple/ListRecentNamespaces",
	{
		args: { orgId: Schema.String },
		success: Schema.Array(Schema.String),
		error: LoadFailure,
		staleTime: "5 minutes",
	},
) {
	static readonly layer = this.toLayer(({ orgId }: { readonly orgId: string }) =>
		Effect.flatMap(Clock.currentTimeMillis, (now) => {
			const window = snapRangeForCache({
				startTime: formatWarehouseDateTime(Num.subtract(now, NAMESPACE_WINDOW_MS)),
				endTime: formatWarehouseDateTime(now),
			})
			return readQuery(GetOverviewFacets, {
				orgId,
				startTime: window.startTime,
				endTime: window.endTime,
			})
		}).pipe(Effect.map((response) => Arr.map(response.data.namespaces, (item) => item.name))),
	)
}
