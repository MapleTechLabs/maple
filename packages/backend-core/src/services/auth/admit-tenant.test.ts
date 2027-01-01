import { assert, it } from "@effect/vitest"
import { makeLoginSelfHosted } from "@maple/auth"
import { AuditLogService } from "@maple/backend-core/audit/AuditLogService"
import { ApiKeysService } from "@maple/backend-core/org/ApiKeysService"
import { OrganizationRegionService } from "@maple/backend-core/org/OrganizationRegionService"
import { SessionAuthConfig } from "@maple/backend-platform/SessionAuthConfig"
import { CurrentTenant } from "@maple/domain/http"
import { Array as Arr, ConfigProvider, Effect, Layer, Redacted, Ref } from "effect"
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http"
import { HttpApi, HttpApiEndpoint, HttpApiGroup } from "effect/http-api"
import { ApiAuthorizationLive } from "./ApiAuthorizationLive"
import { type AuditActorInfo, CurrentAuditActor } from "./audit-actor"
import { OrgMembershipService } from "./OrgMembershipService"
import { RegionlessSessionAuthorizationLive, SessionAuthorizationLive } from "./SessionAuthorizationLive"

const layer = Layer.mergeAll(
	SessionAuthorizationLive,
	RegionlessSessionAuthorizationLive,
	ApiAuthorizationLive,
).pipe(
	Layer.provideMerge(
		Layer.mergeAll(
			SessionAuthConfig.layer,
			AuditLogService.layerMemory,
			OrganizationRegionService.servesAll,
			Layer.mock(OrgMembershipService, { directory: "none", verify: () => Effect.succeedNone }),
			Layer.mock(ApiKeysService, { resolveByBearer: () => Effect.succeedNone }),
		),
	),
	Layer.provide(
		ConfigProvider.layer(
			ConfigProvider.fromUnknown({
				MAPLE_AUTH_MODE: "self_hosted",
				MAPLE_ROOT_PASSWORD: "test-root-password",
			}),
		),
	),
)

/** What a security middleware receives for each endpoint; here there is one. */
const called: Array<{ readonly group: HttpApiGroup.Top; readonly endpoint: HttpApiEndpoint.Top }> = []
HttpApi.reflect(
	HttpApi.make("test").add(HttpApiGroup.make("reads").add(HttpApiEndpoint.get("read", "/api/read"))),
	{
		onGroup: () => undefined,
		onEndpoint: ({ group, endpoint }) => void called.push({ group, endpoint }),
	},
)

it.effect("every session layer names the iOS app on the audit actor, and only when the request does", () =>
	Effect.gen(function* () {
		const options = yield* Effect.fromOption(Arr.head(called))
		const { token } = yield* makeLoginSelfHosted(yield* SessionAuthConfig)("test-root-password")
		const session = yield* CurrentTenant.SessionAuthorization
		const regionless = yield* CurrentTenant.RegionlessSessionAuthorization
		const publicApi = yield* CurrentTenant.Authorization

		const actorsFor = (headers: Record<string, string>) =>
			Effect.forEach([session, regionless, publicApi], ({ bearer }) =>
				Effect.gen(function* () {
					const seen = yield* Ref.make<AuditActorInfo | undefined>(undefined)
					const handler = CurrentAuditActor.pipe(
						Effect.flatMap((actor) => Ref.set(seen, actor)),
						Effect.as(HttpServerResponse.empty()),
					)
					yield* bearer(handler, { ...options, credential: Redacted.make(token) })
					return yield* Ref.get(seen)
				}).pipe(
					Effect.provideService(
						HttpServerRequest.HttpServerRequest,
						HttpServerRequest.fromWeb(
							new Request("https://api.test/api/read", {
								headers: { authorization: `Bearer ${token}`, ...headers },
							}),
						),
					),
					Effect.provideService(HttpServerRequest.ParsedSearchParams, {}),
					Effect.provideService(HttpRouter.RouteContext, {
						params: {},
						route: HttpRouter.route("GET", "/api/read", HttpServerResponse.empty()),
					}),
				),
			)

		const dashboard: AuditActorInfo = { type: "user", source: "dashboard" }
		const app: AuditActorInfo = { ...dashboard, client: "mobile" }
		assert.deepStrictEqual(yield* actorsFor({}), [dashboard, dashboard, dashboard])
		assert.deepStrictEqual(yield* actorsFor({ "x-maple-client": "ios" }), [app, app, app])
	}).pipe(Effect.provide(layer)),
)
