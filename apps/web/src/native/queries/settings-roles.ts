// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The organization's roles (the Roles and Members tabs) and who holds one, through the internal API. */
import { RoleListResponse, RoleMembersResponse } from "@maple/domain/http"
import * as Policy from "@maple/domain/policy"
import { Query } from "@effect/ui"
import { LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { Effect, Schema } from "effect"
import { MapleInternalApiClient } from "../../platform/api-clients"
import { listRoleMembers, listRoles } from "../../page/settings/roles/roles"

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
