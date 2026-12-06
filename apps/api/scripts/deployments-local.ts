// Local sandbox for the deployments API: the real `/v2/deployments` routes, API-key auth and
// DeploymentsService on an embedded Postgres (PGlite, migrated from packages/db), behind a real
// HTTP port. No Docker, Clerk or Workers. Prints the env the `maple` CLI needs.
//
//   bun apps/api/scripts/deployments-local.ts [--port 4377] [--data .maple/deployments-local]
import { parseArgs } from "node:util"
import { Clock, ConfigProvider, Context, Effect, Layer, ManagedRuntime, Schema } from "effect"
import { HttpRouter, HttpServer } from "effect/http"
import { HttpApi, HttpApiBuilder } from "effect/http-api"
import { OrgId, UserId } from "@maple/domain/http"
import { MapleApiV2 } from "@maple/domain/http/v2"
import { Env } from "@maple/backend/platform/Env"
import { ApiAuthorizationV2Live } from "@maple/backend/services/auth/ApiAuthorizationV2Live"
import { AuditLogService } from "@maple/backend/services/audit/AuditLogService"
import { AuthService } from "@maple/backend/services/auth/AuthService"
import { OrganizationFeatureFlagsService } from "@maple/backend/services/org/OrganizationFeatureFlagsService"
import { DeploymentsService } from "@maple/backend/services/deployments/DeploymentsService"
import { ApiKeysService } from "@maple/backend/services/org/ApiKeysService"
import { openLocalPglite } from "@maple/backend/testing/local-pglite"
import { HttpV2DeploymentsLive } from "../src/routes/v2/deployments.http"
import { V2TransportErrorBoundaryLive } from "../src/routes/v2/error-envelope"
import { ApiV2RateLimiterAllowAllLayer, Phase1ResourceStubsLayer } from "../src/routes/v2/v2-test-support"

const { values } = parseArgs({
	options: {
		port: { type: "string", default: "4377" },
		data: { type: "string", default: ".maple/deployments-local" },
	},
})

const config = ConfigProvider.layer(
	ConfigProvider.fromUnknown({
		PORT: values.port,
		MCP_PORT: "0",
		TINYBIRD_HOST: "http://127.0.0.1:1",
		TINYBIRD_TOKEN: "local",
		MAPLE_AUTH_MODE: "self_hosted",
		MAPLE_ROOT_PASSWORD: "local-root-password",
		MAPLE_DEFAULT_ORG_ID: "default",
		MAPLE_INGEST_KEY_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString("base64"),
		MAPLE_INGEST_KEY_LOOKUP_HMAC_KEY: "maple-local-lookup-secret",
		INTERNAL_SERVICE_TOKEN: "local-internal-token",
	}),
)

const ORG = Schema.decodeSync(OrgId)("org_local_deployments")
const USER = Schema.decodeSync(UserId)("user_local_deployments")

const databaseLayer = (await openLocalPglite(values.data)).layer
const servicesLive = Layer.mergeAll(
	ApiKeysService.layer,
	AuthService.layer,
	DeploymentsService.layer.pipe(Layer.provide(OrganizationFeatureFlagsService.allEnabled)),
).pipe(Layer.provideMerge(Layer.mergeAll(Env.layer.pipe(Layer.provide(config)), databaseLayer)))
const routes = HttpApiBuilder.layer(HttpApi.make("MapleApiV2").add(MapleApiV2.groups.deployments)).pipe(
	Layer.provide(HttpV2DeploymentsLive),
	Layer.provide(V2TransportErrorBoundaryLive),
	Layer.provide(Phase1ResourceStubsLayer),
	Layer.provideMerge(ApiAuthorizationV2Live),
	Layer.provideMerge(AuditLogService.layerMemory),
	Layer.provideMerge(ApiV2RateLimiterAllowAllLayer),
	Layer.provideMerge(servicesLive),
)
const { handler } = HttpRouter.toWebHandler(routes.pipe(Layer.provide(HttpServer.layerServices)), {
	disableLogger: true,
})

const runtime = ManagedRuntime.make(servicesLive)
const key = await runtime.runPromise(
	Effect.gen(function* () {
		const keys = yield* ApiKeysService
		const now = yield* Clock.currentTimeMillis
		return yield* keys.create(ORG, USER, { name: `local-${now}`, scopes: ["deployments:write"] })
	}),
)

const server = Bun.serve({ port: Number(values.port), fetch: (request) => handler(request, Context.empty()) })
console.log(`deployments sandbox on ${server.url.href} (data in ${values.data})`)
console.log(`\nexport MAPLE_API_URL=${server.url.origin}`)
console.log(`export MAPLE_API_TOKEN=${key.secret}\n`)
