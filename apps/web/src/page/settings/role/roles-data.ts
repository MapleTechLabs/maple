// The role list as the role editor reads it, carried over from the retired Foldkit Roles tab.
import { RoleListResponse, RoleMembersResponse } from "@maple/domain/http"
import * as Policy from "@maple/domain/policy"
import { AsyncData } from "foldkit"
import { LoadFailure } from "@maple/views/data/load-failure"
import { builtInEntries, type RoleEntry, roleEntries } from "../../../native/pages/settings/roles/roles"

export const RoleListData = AsyncData.Schema(RoleListResponse, LoadFailure)
export const RoleMembersData = AsyncData.Schema(RoleMembersResponse, LoadFailure)

/** The viewer may create, change and delete roles (`roles:manage`). */
export const canManageRoles = (model: Readonly<{ grants: ReadonlyArray<Policy.Permission> }>): boolean =>
	Policy.can(model.grants, "roles:manage")

/** Every role, the built-in ones until the list loads. */
export const entriesOf = (
	model: Readonly<{ list: typeof RoleListData.schema.Type }>,
): ReadonlyArray<RoleEntry> =>
	AsyncData.getOrElse(AsyncData.map(model.list, roleEntries), () => builtInEntries)
