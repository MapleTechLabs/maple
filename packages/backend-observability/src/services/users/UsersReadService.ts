import type {
	UserActivityRequest,
	UserDetailRequest,
	UserRowsRequest,
	UsersAnalyticsIntervalRequest,
	UsersAnalyticsRequest,
	UsersFacetsRequest,
	UsersGroupsRequest,
	UsersListRequest,
	TenantContext,
} from "@maple/domain/http"
import { Context, Effect, Layer } from "effect"
import { Database } from "@maple/backend-platform/DatabaseLive"
import { WarehouseQueryService } from "@maple/backend-core/warehouse/WarehouseQueryService"
import {
	readUsersActivitySeries,
	readUsersLifecycle,
	readUsersRetention,
	readUsersScopes,
} from "./user-analytics"
import {
	type ActivityOptions,
	readUserActivity,
	readUserCalendar,
	readUserEvents,
	readUserIssues,
	readUserLogs,
	readUserOverview,
	readUserProfile,
	readUserSessions,
	readUserTraces,
	readUsersFacets,
	readUsersGroups,
	readUsersList,
	type UsersListOptions,
} from "./users-reads"

// The one entry point to the users reads (dashboard handler, v2 API, MCP tools): the warehouse and
// the database are captured here, so a call needs only its tenant and request.
const make = Effect.gen(function* () {
	const warehouse = yield* WarehouseQueryService
	const database = yield* Database
	const provide = <A, E>(read: Effect.Effect<A, E, WarehouseQueryService | Database>) =>
		read.pipe(
			Effect.provideService(WarehouseQueryService, warehouse),
			Effect.provideService(Database, database),
		)
	return {
		list: (tenant: TenantContext, request: UsersListRequest, options?: UsersListOptions) =>
			provide(readUsersList(tenant, request, options)),
		groups: (tenant: TenantContext, request: UsersGroupsRequest) =>
			provide(readUsersGroups(tenant, request)),
		facets: (tenant: TenantContext, request: UsersFacetsRequest) =>
			provide(readUsersFacets(tenant, request)),
		overview: (tenant: TenantContext, request: UserDetailRequest, options?: ActivityOptions) =>
			provide(readUserOverview(tenant, request, options)),
		profile: (tenant: TenantContext, request: UserDetailRequest) =>
			provide(readUserProfile(tenant, request)),
		activity: (tenant: TenantContext, request: UserActivityRequest, options?: ActivityOptions) =>
			provide(readUserActivity(tenant, request, options)),
		issues: (tenant: TenantContext, request: UserDetailRequest) =>
			provide(readUserIssues(tenant, request)),
		sessions: (tenant: TenantContext, request: UserRowsRequest) =>
			provide(readUserSessions(tenant, request)),
		events: (tenant: TenantContext, request: UserRowsRequest) => provide(readUserEvents(tenant, request)),
		traces: (tenant: TenantContext, request: UserRowsRequest) => provide(readUserTraces(tenant, request)),
		logs: (tenant: TenantContext, request: UserRowsRequest) => provide(readUserLogs(tenant, request)),
		calendar: (tenant: TenantContext, request: UserDetailRequest) =>
			provide(readUserCalendar(tenant, request)),
		analyticsActivity: (tenant: TenantContext, request: UsersAnalyticsRequest) =>
			provide(readUsersActivitySeries(tenant, request)),
		analyticsLifecycle: (tenant: TenantContext, request: UsersAnalyticsIntervalRequest) =>
			provide(readUsersLifecycle(tenant, request)),
		analyticsRetention: (tenant: TenantContext, request: UsersAnalyticsIntervalRequest) =>
			provide(readUsersRetention(tenant, request)),
		analyticsScopes: (tenant: TenantContext, request: UsersFacetsRequest) =>
			provide(readUsersScopes(tenant, request)),
	}
})

export class UsersReadService extends Context.Service<UsersReadService>()(
	"@maple/backend/services/users/UsersReadService",
	{ make },
) {
	static readonly layer = Layer.effect(this, this.make).pipe(Layer.provide(WarehouseQueryService.layer))
}
