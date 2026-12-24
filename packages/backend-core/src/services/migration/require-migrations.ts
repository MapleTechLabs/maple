import type { OrgId } from "@maple/domain/http"
import { MigrationsDisabledError, MigrationUnavailableError } from "@maple/domain/migration/model"
import { Effect, Option } from "effect"
import type { OrganizationFeatureFlagsServiceApi } from "@maple/backend-core/org/OrganizationFeatureFlagsService"

/**
 * Refuses an organization outside the `migrations` rollout. While its flags can't be read the
 * answer is "try again", not a refusal: a refusal ends an upload that runs for hours.
 */
export const requireMigrations = Effect.fnUntraced(function* (
	featureFlags: Pick<OrganizationFeatureFlagsServiceApi, "known">,
	orgId: OrgId,
) {
	const flags = yield* featureFlags.known(orgId)
	if (Option.isNone(flags)) {
		return yield* new MigrationUnavailableError({
			message: "The organization's feature flags could not be read",
			operation: "flags",
			cause: null,
		})
	}
	if (!flags.value.migrations) {
		return yield* new MigrationsDisabledError({
			message: "Migrations are not available to this organization yet.",
		})
	}
})
