import { afterEach, describe, expect, it } from "@effect/vitest"
import { Array as Arr, ConfigProvider, Context, Effect, Layer, ManagedRuntime, Schema } from "effect"
import { HttpRouter, HttpServer } from "effect/http"
import { HttpApi, HttpApiBuilder } from "effect/http-api"
import { OrgId, UserId } from "@maple/domain/http"
import { MapleApiV2 } from "@maple/domain/http/v2"
import { Env } from "@maple/backend/platform/Env"
import { ApiAuthorizationV2Live } from "@maple/backend/services/auth/ApiAuthorizationV2Live"
import { AuditLogService } from "@maple/backend/services/audit/AuditLogService"
import { ApiKeysService } from "@maple/backend/services/org/ApiKeysService"
import { AuthService } from "@maple/backend/services/auth/AuthService"
import { DeploymentsService } from "@maple/backend/services/deployments/DeploymentsService"
import { snapshotFromAlchemyState } from "@maple/domain/deployments"
import { cleanupTestDbs, createTestDb, type TestDb } from "@maple/backend/testing/test-pglite"
import { V2TransportErrorBoundaryLive } from "./error-envelope"
import { HttpV2DeploymentsLive } from "./deployments.http"
import { ApiV2RateLimiterAllowAllLayer, Phase1ResourceStubsLayer } from "./v2-test-support"

const createdDbs: TestDb[] = []
afterEach(() => cleanupTestDbs(createdDbs))

const testConfig = ConfigProvider.layer(
	ConfigProvider.fromUnknown({
		PORT: "3482",
		MCP_PORT: "3483",
		TINYBIRD_HOST: "https://api.tinybird.co",
		TINYBIRD_TOKEN: "test-token",
		MAPLE_AUTH_MODE: "self_hosted",
		MAPLE_ROOT_PASSWORD: "test-root-password",
		MAPLE_DEFAULT_ORG_ID: "default",
		MAPLE_INGEST_KEY_ENCRYPTION_KEY: Buffer.alloc(32, 1).toString("base64"),
		MAPLE_INGEST_KEY_LOOKUP_HMAC_KEY: "maple-test-lookup-secret",
		INTERNAL_SERVICE_TOKEN: "test-internal-token",
	}),
)

const ORG = Schema.decodeSync(OrgId)("org_deployments_e2e")
const OTHER_ORG = Schema.decodeSync(OrgId)("org_deployments_other")
const USER = Schema.decodeSync(UserId)("user_deployments_e2e")

const makeHarness = () => {
	const servicesLive = Layer.mergeAll(
		ApiKeysService.layer,
		AuthService.layer,
		DeploymentsService.layer,
	).pipe(
		Layer.provideMerge(
			Layer.mergeAll(Env.layer.pipe(Layer.provide(testConfig)), createTestDb(createdDbs).layer),
		),
	)
	const routes = HttpApiBuilder.layer(HttpApi.make("MapleApiV2").add(MapleApiV2.groups.deployments)).pipe(
		Layer.provide(HttpV2DeploymentsLive),
		Layer.provide(V2TransportErrorBoundaryLive),
		Layer.provide(Phase1ResourceStubsLayer),
		Layer.provideMerge(ApiAuthorizationV2Live),
		Layer.provideMerge(AuditLogService.layerMemory),
		Layer.provideMerge(ApiV2RateLimiterAllowAllLayer),
		Layer.provideMerge(servicesLive),
	)
	const { handler, dispose } = HttpRouter.toWebHandler(
		routes.pipe(Layer.provide(HttpServer.layerServices)),
		{ disableLogger: true },
	)
	const runtime = ManagedRuntime.make(servicesLive)

	const createKey = (
		options: { scopes?: ReadonlyArray<string>; roles?: ReadonlyArray<string>; org?: OrgId } = {},
	) =>
		runtime.runPromise(
			Effect.gen(function* () {
				const keys = yield* ApiKeysService
				return yield* keys.create(options.org ?? ORG, USER, {
					name: "deployments-test",
					...(options.scopes === undefined ? undefined : { scopes: options.scopes }),
					...(options.roles === undefined
						? undefined
						: {
								metadataJson: {
									source: "maple_cli",
									roles: options.roles,
									deviceName: "laptop",
								},
							}),
				})
			}),
		)

	const request = async (
		method: string,
		path: string,
		token: string,
		body?: {
			readonly bytes: Uint8Array<ArrayBuffer>
			readonly contentType: string
			readonly contentLength?: number
		},
	) => {
		const response = await handler(
			new Request(`http://maple.test${path}`, {
				method,
				headers: {
					authorization: `Bearer ${token}`,
					...(body === undefined ? undefined : { "content-type": body.contentType }),
					...(body?.contentLength === undefined
						? undefined
						: { "content-length": String(body.contentLength) }),
				},
				...(body === undefined ? undefined : { body: body.bytes }),
			}),
			Context.empty(),
		)
		const text = await response.text()
		return { status: response.status, body: text.length > 0 ? JSON.parse(text) : null }
	}

	return {
		createKey,
		request,
		dispose: async () => {
			await dispose()
			await runtime.dispose()
		},
	}
}

const json = (value: unknown) => ({
	bytes: new TextEncoder().encode(JSON.stringify(value)),
	contentType: "application/json",
})

/** A two-Worker Alchemy stack as `alchemy state read --recursive` prints it. */
const alchemyState = (apiVersion: string) => ({
	"app/prd/api": {
		resourceType: "Cloudflare.Worker",
		fqn: "api",
		status: "updated",
		attr: { workerName: "app-api", versionId: apiVersion },
		bindings: [
			{
				data: {
					bindings: [
						{ type: "plain_text", name: "MAPLE_SERVICE_NAME", text: "api" },
						{ type: "r2_bucket", name: "BLOBS", bucketName: "app-blobs" },
					],
				},
			},
		],
	},
	"app/prd/web": {
		resourceType: "Cloudflare.Worker",
		fqn: "web",
		status: "updated",
		attr: { workerName: "app-web" },
		bindings: [{ data: { bindings: [{ type: "service", name: "API", service: "app-api" }] } }],
	},
	"app/prd/blobs": {
		resourceType: "Cloudflare.R2.Bucket",
		fqn: "blobs",
		status: "created",
		attr: { bucketName: "app-blobs" },
	},
})

describe("v2 deployments over HTTP", () => {
	it("records two deploys of a stack and diffs the second against the first when read", async () => {
		const harness = makeHarness()
		const key = await harness.createKey({ scopes: ["deployments:write"] })
		const record = (apiVersion: string, release: string) =>
			harness.request(
				"POST",
				"/v2/deployments",
				key.secret,
				json({
					stack: "app",
					stage: "prd",
					release,
					environment: "production",
					snapshot: snapshotFromAlchemyState(alchemyState(apiVersion)).snapshot,
				}),
			)

		const first = await record("v1", "aaa111")
		expect(first.status).toBe(200)
		expect(first.body).toMatchObject({
			object: "deployment",
			stack: "app",
			stage: "prd",
			release: "aaa111",
			outcome: "succeeded",
			resource_count: 3,
			edge_count: 2,
		})
		expect(first.body.id).toMatch(/^depl_/)
		const second = await record("v2", "bbb222")
		expect(second.status).toBe(200)

		const listed = await harness.request("GET", "/v2/deployments?stack=app&stage=prd", key.secret)
		expect(listed.body.data.map((d: { release: string }) => d.release)).toEqual(["bbb222", "aaa111"])

		const detail = await harness.request("GET", `/v2/deployments/${second.body.id}`, key.secret)
		expect(detail.status).toBe(200)
		expect(detail.body.previous_id).toBe(first.body.id)
		expect(detail.body.diff).toEqual({
			added: [],
			removed: [],
			changed: [{ fqn: "api", type: "Cloudflare.Worker", keys: ["versionId"] }],
			unsettled: [],
			edgesAdded: [],
			edgesRemoved: [],
		})
		expect(detail.body.snapshot.resources.find((r: { fqn: string }) => r.fqn === "api").service).toBe(
			"api",
		)
		await harness.dispose()
	})

	it("returns the first record for a retried idempotency key, and records a rollback anew", async () => {
		const harness = makeHarness()
		const key = await harness.createKey({ scopes: ["deployments:write"] })
		const body = (release: string, idempotency_key: string) =>
			json({ stack: "api", stage: "prd", services: ["api"], release, idempotency_key })

		const a = await harness.request("POST", "/v2/deployments", key.secret, body("aaa", "run-1"))
		const retry = await harness.request("POST", "/v2/deployments", key.secret, body("aaa", "run-1"))
		expect(retry.body.id).toBe(a.body.id)
		await harness.request("POST", "/v2/deployments", key.secret, body("bbb", "run-2"))
		await harness.request("POST", "/v2/deployments", key.secret, body("aaa", "run-3"))

		const listed = await harness.request("GET", "/v2/deployments", key.secret)
		expect(listed.body.data.map((d: { release: string }) => d.release)).toEqual(["aaa", "bbb", "aaa"])
		await harness.dispose()
	})

	it("keeps each org's records and idempotency keys to itself", async () => {
		const harness = makeHarness()
		const mine = await harness.createKey({ scopes: ["deployments:write"] })
		const theirs = await harness.createKey({ scopes: ["deployments:write"], org: OTHER_ORG })
		const body = (release: string) =>
			json({ stack: "api", stage: "prd", services: ["api"], release, idempotency_key: "run-1" })

		const a = await harness.request("POST", "/v2/deployments", mine.secret, body("aaa"))
		const b = await harness.request("POST", "/v2/deployments", theirs.secret, body("bbb"))
		expect(b.status).toBe(200)
		expect(b.body.id).not.toBe(a.body.id)
		expect(b.body.release).toBe("bbb")

		expect((await harness.request("GET", `/v2/deployments/${a.body.id}`, theirs.secret)).status).toBe(404)
		const listed = await harness.request("GET", "/v2/deployments", theirs.secret)
		expect(listed.body.data.map((d: { id: string }) => d.id)).toEqual([b.body.id])
		await harness.dispose()
	})

	it("refuses a record with neither snapshot nor service, and a snapshot carrying a non-identity value", async () => {
		const harness = makeHarness()
		const key = await harness.createKey({ scopes: ["deployments:write"] })

		const empty = await harness.request(
			"POST",
			"/v2/deployments",
			key.secret,
			json({ stack: "a", stage: "b" }),
		)
		expect(empty.status).toBe(400)
		expect(empty.body.error._tag).toBe("@maple/http/deployments/DeploymentInvalidError")

		const snapshot = snapshotFromAlchemyState(alchemyState("v1")).snapshot
		const leaky = {
			...snapshot,
			resources: Arr.map(snapshot.resources, (r) => ({
				...r,
				ids: { ...r.ids, password: "hunter2-hunter2" },
			})),
		}
		const refused = await harness.request(
			"POST",
			"/v2/deployments",
			key.secret,
			json({ stack: "a", stage: "b", snapshot: leaky }),
		)
		expect(refused.status).toBe(400)
		const extra = await harness.request(
			"POST",
			"/v2/deployments",
			key.secret,
			json({ stack: "a", stage: "b", services: ["x"], props: { secret: "x" } }),
		)
		expect(extra.status).toBe(400)
		await harness.dispose()
	})

	it("keeps deployments from members and from keys without the deployments scope", async () => {
		const harness = makeHarness()
		const member = await harness.createKey({ roles: ["org:member"] })
		const otherScope = await harness.createKey({ scopes: ["source_maps:write"] })
		const body = json({ stack: "a", stage: "b", services: ["x"] })

		expect((await harness.request("POST", "/v2/deployments", member.secret, body)).status).toBe(403)
		expect((await harness.request("GET", "/v2/deployments", member.secret)).status).toBe(403)
		expect((await harness.request("POST", "/v2/deployments", otherScope.secret, body)).status).toBe(403)
		await harness.dispose()
	})
})
