// Local sandbox for the deployments API: the real `/v2/deployments` routes, API-key auth and
// DeploymentsService on an embedded Postgres (PGlite, migrated from packages/db), behind a real
// HTTP port. No Docker, Clerk or Workers. Prints the env the `maple` CLI needs.
//
//   bun apps/api/scripts/deployments-local.ts [--port 4377] [--data .maple/deployments-local]
import { snapshotFromAlchemyState } from "@maple/domain/deployments"
import { parseArgs } from "node:util"
import {
	DateTime,
	Number as Num,
	Clock,
	ConfigProvider,
	Context,
	Effect,
	Layer,
	ManagedRuntime,
	Schema,
} from "effect"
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
		demo: { type: "boolean", default: false },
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
		MAPLE_SESSION_SIGNING_SECRET: Buffer.alloc(32, 9).toString("base64"),
		MAPLE_DEFAULT_ORG_ID: "default",
		MAPLE_INGEST_KEY_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString("base64"),
		MAPLE_INGEST_KEY_LOOKUP_HMAC_KEY: "maple-local-lookup-secret",
		INTERNAL_SERVICE_TOKEN: "local-internal-token",
	}),
)

const ORG = Schema.decodeSync(OrgId)("org_local_deployments")
const USER = Schema.decodeSync(UserId)("user_local_deployments")

const { layer: databaseLayer, close } = await openLocalPglite(values.demo ? "memory://" : values.data)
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
const { handler, dispose } = HttpRouter.toWebHandler(routes.pipe(Layer.provide(HttpServer.layerServices)), {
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

const server = Bun.serve({
	hostname: "127.0.0.1",
	port: values.demo ? 0 : Number(values.port),
	fetch: (request) => handler(request, Context.empty()),
})
// Use a disposable database, an ephemeral loopback port and a fresh scoped token.
// Exercise the same HTTP handlers and CLI commands a developer uses in CI.
async function demo() {
	const cli = async (...args: string[]) => {
		console.log("\n$ maple deployments " + args.join(" "))
		const child = Bun.spawn(
			[
				process.execPath,
				import.meta.dir + "/../../cli/src/bin.ts",
				"deployments",
				...args,
				"--format",
				"table",
			],
			{
				env: {
					PATH: process.env.PATH,
					MAPLE_API_URL: server.url.origin,
					MAPLE_API_TOKEN: key.secret,
				},
				stdout: "inherit",
				stderr: "inherit",
			},
		)
		if ((await child.exited) !== 0) throw new Error("Deployments CLI failed")
	}
	const now = DateTime.nowUnsafe().epochMilliseconds
	const attempt = async (failed: boolean) => {
		const finish = Num.subtract(now, failed ? 0 : 3600000)
		const release = failed ? "a93d721" : "816be19"
		const { snapshot } = snapshotFromAlchemyState(
			{
				api: {
					fqn: "api",
					resourceType: "Cloudflare.Worker",
					status: "updated",
					attr: { workerName: "shop-api", versionId: release },
					bindings: [
						{
							data: {
								bindings: failed
									? [{ type: "service", name: "SEARCH", service: "shop-search" }]
									: [],
							},
						},
					],
				},
				search: {
					fqn: "search",
					resourceType: "Cloudflare.Worker",
					status: failed ? "updating" : "created",
					attr: { workerName: "shop-search" },
				},
			},
			new Map([
				["api", "shop-api"],
				["search", "shop-search"],
			]),
			{ region: "eu", releases: new Map([["search", "b081f4d"]]) },
		)
		const response = await fetch(new URL("/v2/deployments", server.url), {
			method: "POST",
			headers: { "Content-Type": "application/json", Authorization: "Bearer " + key.secret },
			body: JSON.stringify({
				stack: "shop",
				stage: "prd-eu",
				environment: "production",
				release,
				outcome: failed ? "failed" : "succeeded",
				started_at: DateTime.formatIso(DateTime.makeUnsafe(Num.subtract(finish, 90000))),
				finished_at: DateTime.formatIso(DateTime.makeUnsafe(finish)),
				snapshot,
			}),
		})
		if (!response.ok) throw new Error("Recording failed: " + (await response.text()))
		return Schema.decodeUnknownSync(Schema.Struct({ id: Schema.String }))(await response.json()).id
	}
	console.log("Local sandbox · temporary database · synthetic Alchemy state")
	await attempt(false)
	const id = await attempt(true)
	await cli(
		"record",
		"--stack",
		"billing",
		"--stage",
		"prd",
		"--environment",
		"production",
		"--service",
		"billing-api",
		"--release",
		"cdf1120",
	)
	await cli("list")
	await cli("show", id)
}
if (values.demo) {
	try {
		await demo()
	} finally {
		await server.stop(true)
		await dispose()
		await runtime.dispose()
		await close()
	}
} else {
	console.log(`deployments sandbox on ${server.url.href} (data in ${values.data})`)
	console.log(`\nexport MAPLE_API_URL=${server.url.origin}`)
	console.log(`export MAPLE_API_TOKEN=${key.secret}\n`)
}
