import { HttpApiBuilder } from "effect/http-api"
import { CurrentTenant, MapleInternalApi, type TenantContext } from "@maple/domain/http"
import { Effect } from "effect"
import { UsersReadService } from "@maple/backend-observability/users/UsersReadService"

/** The users pages' reads (`/users`, `/users/$userId`), scoped by `CurrentTenant`, through `UsersReadService`. */
const withTenant =
	<Payload, A, E>(read: (tenant: TenantContext, payload: Payload) => Effect.Effect<A, E>) =>
	({ payload }: { readonly payload: Payload }) =>
		Effect.flatMap(CurrentTenant.Context, (tenant) => read(tenant, payload))

export const HttpUsersInternalLive = HttpApiBuilder.group(MapleInternalApi, "usersInternal", (handlers) =>
	Effect.gen(function* () {
		const users = yield* UsersReadService
		return handlers
			.handle("list", withTenant(users.list))
			.handle("groups", withTenant(users.groups))
			.handle("facets", withTenant(users.facets))
			.handle("profile", withTenant(users.profile))
			.handle("activity", withTenant(users.activity))
			.handle("overview", withTenant(users.overview))
			.handle("sessions", withTenant(users.sessions))
			.handle("events", withTenant(users.events))
			.handle("traces", withTenant(users.traces))
			.handle("logs", withTenant(users.logs))
			.handle("issues", withTenant(users.issues))
			.handle("calendar", withTenant(users.calendar))
			.handle("analyticsActivity", withTenant(users.analyticsActivity))
			.handle("analyticsLifecycle", withTenant(users.analyticsLifecycle))
			.handle("analyticsRetention", withTenant(users.analyticsRetention))
			.handle("analyticsScopes", withTenant(users.analyticsScopes))
	}),
)
