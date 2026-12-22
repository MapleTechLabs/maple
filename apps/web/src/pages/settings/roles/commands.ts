/** The Roles tab's writes, through the internal API; each change reads the role list again. */
import { RoleRef } from "@maple/domain/http"
import * as Policy from "@maple/domain/policy"
import { Command } from "effect/ui"
import { failureMessage, toLoadFailure } from "@maple/views/data/load-failure"
import { Effect, Schema } from "effect"
import { MapleInternalApiClient } from "../../../platform/api-clients"
import { createRole, deleteRole, RoleDraft } from "./roles"
import { OrganizationAdminsTag } from "../../../queries/settings-general"
import { MembersTag } from "../../../queries/settings-members"
import { RolesTag } from "../../../queries/settings-roles"
import { RolesTabMessage as Msg } from "./model"

export class CreateRole extends Command.Service<CreateRole>()("roles/CreateRole", {
	args: RoleDraft.fields,
	success: Msg,
	invalidates: () => [RolesTag],
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			MapleInternalApiClient,
			(client) => (draft) =>
				createRole(draft).pipe(
					Effect.provideService(MapleInternalApiClient, client),
					Effect.match({
						onSuccess: (role) => Msg.SucceededCreate({ key: role.id, name: role.name }),
						// A taken name or the role limit: said in the dialog, which stays open to fix it.
						onFailure: (error) =>
							Msg.FailedCreate({ error: failureMessage(toLoadFailure(error)) }),
					}),
				),
		),
	)
}

export class DeleteRole extends Command.Service<DeleteRole>()("roles/DeleteRole", {
	args: { roleId: Policy.CustomRoleId, name: Schema.String, reassignTo: Schema.NullOr(RoleRef) },
	success: Msg,
	// Its holders move to another role.
	invalidates: () => [RolesTag, MembersTag, OrganizationAdminsTag],
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			MapleInternalApiClient,
			(client) =>
				({ roleId, name, reassignTo }) =>
					deleteRole(roleId, reassignTo).pipe(
						Effect.provideService(MapleInternalApiClient, client),
						Effect.match({
							onSuccess: () => Msg.SucceededDelete({ name }),
							onFailure: (error) =>
								Msg.FailedDelete({ name, error: failureMessage(toLoadFailure(error)) }),
						}),
					),
		),
	)
}

/** Try again on the list or the holders: both read again. */
export class RetryRoles extends Command.Service<RetryRoles>()("roles/RetryRoles", {
	invalidates: () => [RolesTag],
}) {
	static readonly layer = this.toLayer(() => Effect.void)
}
