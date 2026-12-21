import type { RoleName } from "@maple/domain/http"
import * as Policy from "@maple/domain/policy"
import { Array as Arr, Schema, Option } from "effect"

/**
 * What a credential pins of the person who minted it, so it never carries more than they had: their
 * roles, and for a custom role the permission codes it held then (a custom role's permissions live
 * on the membership, not in the role name). An unpinned standard key resolves as `root`.
 */
export interface PinnedAuthority {
	readonly roles: Array<RoleName>
	readonly permissions?: Array<number>
	readonly namespaces?: Array<string>
}

/** The optional permission codes a role-bearing metadata schema carries next to `roles`. */
export const PinnedPermissionCodes = Schema.optionalKey(Schema.Array(Schema.Int))

/** The optional `service.namespace` allowlist a scoped custom-role credential carries. */
export const PinnedNamespaces = Schema.optionalKey(Schema.Array(Schema.String))

const holdsCustomRole = (roles: ReadonlyArray<string>): boolean =>
	Arr.some(roles, (role) => role === Policy.CUSTOM_ROLE_CLERK_KEY)

/** The authority to pin for a minting tenant. */
export const pinAuthority = (tenant: {
	readonly roles: ReadonlyArray<RoleName>
	readonly permissions: Policy.Grants
	readonly namespaces?: ReadonlyArray<string> | undefined
}): PinnedAuthority => {
	const namespaces =
		tenant.namespaces !== undefined
			? [...Policy.normalizeNamespaces(tenant.namespaces)]
			: Policy.isScoped(tenant.permissions)
				? []
				: undefined
	return holdsCustomRole(tenant.roles)
		? {
				roles: [...tenant.roles],
				permissions: [...Policy.encodePermissions(tenant.permissions)],
				...Option.match(Option.fromUndefinedOr(namespaces), {
					onNone: () => undefined,
					onSome: (namespaces) => ({ namespaces }),
				}),
			}
		: {
				roles: [...tenant.roles],
				...Option.match(Option.fromUndefinedOr(namespaces), {
					onNone: () => undefined,
					onSome: (namespaces) => ({ namespaces }),
				}),
			}
}

/** The permissions a credential pinned to `roles` (and `codes`, for a custom role) acts with. */
export const pinnedGrants = (
	roles: ReadonlyArray<string>,
	codes: ReadonlyArray<number> | undefined,
): Policy.Grants => Policy.grantsOf(roles, Policy.decodeCustomPermissions(codes ?? []))
