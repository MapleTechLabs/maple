import { CurrentTenant } from "@maple/domain/http"
import { V2InsufficientPermissions } from "@maple/domain/http/v2"
import { CurrentAuditActor } from "@maple/backend-core/auth/audit-actor"
import { ApiKeysService } from "@maple/backend-core/org/ApiKeysService"
import type { OrgId } from "@maple/primitives"
import { Context, Effect } from "effect"

/**
 * Refuses the key of a migration's agent. It ends with the migration, so it gets hold of no credential
 * that would outlive it. `what` completes "so it cannot ...".
 */
export const refuseMigrationAgent = Effect.fnUntraced(function* (
	apiKeys: Context.Service.Shape<typeof ApiKeysService>,
	orgId: OrgId,
	what: string,
) {
	const actor = yield* CurrentAuditActor
	if (actor?.type !== "api_key" || actor.apiKeyId === undefined) return
	const isAgent = yield* apiKeys.isMigrationKey(orgId, actor.apiKeyId).pipe(
		// Every endpoint can answer with this one.
		Effect.mapError(
			(error) => new CurrentTenant.AuthorizationUnavailableError({ message: error.message }),
		),
	)
	if (isAgent) {
		return yield* V2InsufficientPermissions.make(
			`The key of a migration's agent ends with the migration, so it cannot ${what}. Ask the person to do it in Maple.`,
		)
	}
})
