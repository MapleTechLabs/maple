import { describe, expect, it } from "@effect/vitest"
import {
	DateTime,
	Array as Arr,
	ConfigProvider,
	Context,
	Effect,
	Layer,
	ManagedRuntime,
	Schema,
	String as Str,
	Option,
} from "effect"
import { HttpRouter, HttpServer } from "effect/http"
import { HttpApi, HttpApiBuilder } from "effect/http-api"
import { OrgId, UserId } from "@maple/domain/http"
import { LIST_LIMIT_MAX, MapleApiV2 } from "@maple/domain/http/v2"
import { EnvTestLive } from "@maple/backend-testing/env-test-support"
import { ApiAuthorizationV2Live } from "@maple/backend-core/auth/ApiAuthorizationV2Live"
import { AuditLogService } from "@maple/backend-core/audit/AuditLogService"
import { ApiKeysService } from "@maple/backend-core/org/ApiKeysService"
import { AuthService } from "@maple/backend-core/auth/AuthService"
import {
	DEPLOYMENTS_KEPT_PER_STAGE,
	DeploymentsService,
} from "@maple/backend-observability/deployments/DeploymentsService"
import { OrganizationFeatureFlagsService } from "@maple/backend-core/org/OrganizationFeatureFlagsService"
import {
	DISABLED_ORGANIZATION_FEATURE_FLAGS,
	ENABLED_ORGANIZATION_FEATURE_FLAGS,
	type OrganizationFeatureFlags,
} from "@maple/domain/organization-feature-flags"
import * as PG from "@maple-dev/effect-orm/postgres"
import { Deployments } from "@maple/db/tables"
import { Database, type DatabaseApi } from "@maple/backend-platform/DatabaseLive"
import { DEPLOYMENT_MAX_SNAPSHOT_BYTES, snapshotFromAlchemyState } from "@maple/domain/deployments"
import { useFreshTestDb } from "@maple/backend-testing/test-pglite"
import { V2TransportErrorBoundaryLive } from "./error-envelope"
import { HttpV2DeploymentsLive } from "./deployments.http"
import { ApiV2RateLimiterAllowAllLayer, Phase1ResourceStubsLayer } from "./v2-test-support"

const freshDb = useFreshTestDb()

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

const makeHarness = (flags: OrganizationFeatureFlags = ENABLED_ORGANIZATION_FEATURE_FLAGS) => {
	const servicesLive = Layer.mergeAll(
		ApiKeysService.layer,
		AuthService.layer,
		DeploymentsService.layer.pipe(Layer.provide(OrganizationFeatureFlagsService.fixed(flags))),
	).pipe(
		Layer.provideMerge(Layer.mergeAll(EnvTestLive.pipe(Layer.provideMerge(testConfig)), freshDb().layer)),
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
					...Option.match(Option.fromUndefinedOr(options.scopes), {
						onNone: () => undefined,
						onSome: (scopes) => ({ scopes }),
					}),
					...Option.match(Option.fromUndefinedOr(options.roles), {
						onNone: () => undefined,
						onSome: (roles) => ({
							metadataJson: {
								source: "maple_cli",
								roles,
								deviceName: "laptop",
							},
						}),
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
					...Option.match(Option.fromUndefinedOr(body), {
						onNone: () => undefined,
						onSome: (body) => ({ "content-type": body.contentType }),
					}),
					...Option.match(Option.fromUndefinedOr(body?.contentLength), {
						onNone: () => undefined,
						onSome: (contentLength) => ({ "content-length": String(contentLength) }),
					}),
				},
				...Option.match(Option.fromUndefinedOr(body), {
					onNone: () => undefined,
					onSome: (body) => ({ body: body.bytes }),
				}),
			}),
			Context.empty(),
		)
		const text = await response.text()
		return { status: response.status, body: text.length > 0 ? JSON.parse(text) : null }
	}

	/** Runs a query against the harness's database, to age records or count what is left. */
	const db = <A, E>(f: (database: DatabaseApi) => Effect.Effect<A, E>) =>
		runtime.runPromise(
			Effect.gen(function* () {
				return yield* f(yield* Database)
			}),
		)

	return {
		createKey,
		request,
		db,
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
	it("filters historical snapshots by environment and stack before paginating", async () => {
		const harness = makeHarness()
		const key = await harness.createKey({ scopes: ["deployments:write"] })
		const now = DateTime.nowUnsafe().epochMilliseconds
		const at = (minutes: number) => DateTime.formatIso(DateTime.makeUnsafe(now - minutes * 60_000))
		const post = async (stack: string, environment: string, minutes: number, graph = true) => {
			const result = await harness.request(
				"POST",
				"/v2/deployments",
				key.secret,
				json({
					stack,
					stage: "prd",
					environment,
					finished_at: at(minutes),
					...(graph ? { snapshot: snapshotFromAlchemyState({}).snapshot } : { services: ["api"] }),
				}),
			)
			expect(result.status).toBe(200)
			return result.body.id
		}
		const quiet = await post("quiet", "production", 60)
		const latest = await post("busy", "production", 30)
		await post("busy", "production", 40)
		await post("release-only", "production", 35, false)
		await post("preview", "staging", 32)
		await post("busy", "production", 10)
		// A newer staging snapshot must not hide production. Across the first cursor
		// boundary, zeta precedes busy by finish time despite sorting after it by name.
		const newest = await post("zeta", "production", 25)
		const staging = await post("busy", "staging", 15)
		const filtered =
			"/v2/deployments?limit=1&latest_snapshots=true&environment=production&finished_to=" +
			encodeURIComponent(at(15))
		const first = await harness.request("GET", filtered, key.secret)
		expect(first.body.data).toMatchObject([{ id: newest }])
		expect(first.body.has_more).toBe(true)
		const second = await harness.request(
			"GET",
			filtered + "&cursor=" + encodeURIComponent(first.body.next_cursor),
			key.secret,
		)
		expect(second.body.data).toMatchObject([{ id: latest }])
		const path =
			"/v2/deployments?limit=2&latest_snapshots=true&environment=production&finished_to=" +
			encodeURIComponent(at(30))
		const page = await harness.request("GET", path, key.secret)
		expect(page.status).toBe(200)
		expect(page.body.data).toMatchObject([{ id: latest }, { id: quiet }])
		expect(page.body.has_more).toBe(false)
		const both = await harness.request(
			"GET",
			"/v2/deployments?environment=production&environment=staging&finished_to=" +
				encodeURIComponent(at(15)) +
				"&limit=1",
			key.secret,
		)
		expect(both.body.data).toMatchObject([{ id: staging }])
		await harness.dispose()
	})

	it("bounds repeated deployment environment filters", async () => {
		const harness = makeHarness()
		const key = await harness.createKey({ scopes: ["deployments:read"] })
		const filters = Arr.join(
			Arr.makeBy(LIST_LIMIT_MAX, (i) => "environment=e" + i),
			"&",
		)
		const path = "/v2/deployments?" + filters
		expect((await harness.request("GET", path, key.secret)).status).toBe(200)
		expect((await harness.request("GET", path + "&environment=extra", key.secret)).status).toBe(400)
		await harness.dispose()
	})

	it("distinguishes cleared graphs from release-only records in the deployment list", async () => {
		const harness = makeHarness()
		const key = await harness.createKey({ scopes: ["deployments:write"] })
		for (const fields of [{ snapshot: snapshotFromAlchemyState({}).snapshot }, { services: ["api"] }]) {
			const result = await harness.request(
				"POST",
				"/v2/deployments",
				key.secret,
				json({ stack: "empty", stage: "prd", ...fields }),
			)
			expect(result.status).toBe(200)
		}
		const listed = await harness.request("GET", "/v2/deployments?stack=empty", key.secret)
		expect(listed.body.data).toMatchObject([
			{ has_snapshot: false, resource_count: 0 },
			{ has_snapshot: true, resource_count: 0 },
		])
	})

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
					snapshot: snapshotFromAlchemyState(alchemyState(apiVersion), new Map(), {
						region: "eu",
						releases: new Map([["api", "independent"]]),
					}).snapshot,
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
		expect(first.body.services).toEqual(["api"])
		expect(first.body.id).toMatch(/^depl_/)
		const second = await record("v2", "bbb222")
		expect(second.status).toBe(200)

		const listed = await harness.request("GET", "/v2/deployments?stack=app&stage=prd", key.secret)
		expect(listed.body.data.map((d: { release: string }) => d.release)).toEqual(["bbb222", "aaa111"])

		const detail = await harness.request("GET", `/v2/deployments/${second.body.id}`, key.secret)
		expect(detail.status).toBe(200)
		expect(detail.body.snapshot.region).toBe("eu")
		expect(detail.body.snapshot.resources).toContainEqual(
			expect.objectContaining({ service: "api", release: "independent" }),
		)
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
		const withAccount = (type: string) =>
			harness.request(
				"POST",
				"/v2/deployments",
				key.secret,
				json({
					stack: "a",
					stage: "b",
					snapshot: {
						...snapshot,
						resources: Arr.map(snapshot.resources, (r) =>
							r.type === type ? { ...r, ids: { ...r.ids, accountId: "account-1" } } : r,
						),
					},
				}),
			)
		expect((await withAccount("Cloudflare.Worker")).status).toBe(200)
		expect((await withAccount("Cloudflare.R2.Bucket")).status).toBe(400)
		const extra = await harness.request(
			"POST",
			"/v2/deployments",
			key.secret,
			json({ stack: "a", stage: "b", services: ["x"], props: { secret: "x" } }),
		)
		expect(extra.status).toBe(400)
		await harness.dispose()
	})

	it("lets analysts and members read deploys but not record them, and keys without the scope do neither", async () => {
		const harness = makeHarness()
		const analyst = await harness.createKey({ roles: ["org:analyst"] })
		const member = await harness.createKey({ roles: ["org:member"] })
		const reader = await harness.createKey({ scopes: ["deployments:read"] })
		const otherScope = await harness.createKey({ scopes: ["source_maps:write"] })
		const body = json({ stack: "a", stage: "b", services: ["x"] })

		for (const key of [analyst, member, reader]) {
			expect((await harness.request("POST", "/v2/deployments", key.secret, body)).status).toBe(403)
			expect((await harness.request("GET", "/v2/deployments", key.secret)).status).toBe(200)
		}
		expect((await harness.request("POST", "/v2/deployments", otherScope.secret, body)).status).toBe(403)
		expect((await harness.request("GET", "/v2/deployments", otherScope.secret)).status).toBe(403)
		await harness.dispose()
	})

	it("refuses recording and reading for an org outside the deployments rollout", async () => {
		const harness = makeHarness(DISABLED_ORGANIZATION_FEATURE_FLAGS)
		const key = await harness.createKey({ scopes: ["deployments:write"] })
		const recorded = await harness.request(
			"POST",
			"/v2/deployments",
			key.secret,
			json({ stack: "a", stage: "b", services: ["x"] }),
		)
		expect(recorded.status).toBe(403)
		expect(recorded.body.error._tag).toBe("@maple/http/deployments/DeploymentsDisabledError")
		expect((await harness.request("GET", "/v2/deployments", key.secret)).status).toBe(403)
		await harness.dispose()
	})

	it("stores when the deploy ran, defaulting the finish to arrival, and refuses times out of order", async () => {
		const harness = makeHarness()
		const key = await harness.createKey({ scopes: ["deployments:write"] })
		const post = (times: Record<string, string>) =>
			harness.request(
				"POST",
				"/v2/deployments",
				key.secret,
				json({ stack: "a", stage: "b", services: ["x"], ...times }),
			)
		// An hour ago, so it stays inside the 90-day window whenever the test runs.
		const minutesAgo = (m: number) =>
			DateTime.formatIso(DateTime.makeUnsafe(DateTime.nowUnsafe().epochMilliseconds - m * 60_000))
		const start = minutesAgo(60)
		const finish = minutesAgo(56)

		const timed = await post({ started_at: start, finished_at: finish })
		expect(timed.body).toMatchObject({ started_at: start, finished_at: finish })
		const untimed = await post({})
		expect(untimed.body.started_at).toBeNull()
		expect(untimed.body.finished_at).toBe(untimed.body.created_at)

		const backwards = await post({ started_at: minutesAgo(55), finished_at: finish })
		expect(backwards.status).toBe(400)
		expect(backwards.body.error.param).toBe("started_at")
		expect((await post({ finished_at: "2099-01-01T00:00:00.000Z" })).status).toBe(400)
		const ancient = await post({ started_at: "1970-01-01T00:00:00.000Z" })
		expect(ancient.status).toBe(400)
		expect(ancient.body.error.param).toBe("started_at")
		await harness.dispose()
	})

	it("refuses a snapshot over the byte cap", async () => {
		const harness = makeHarness()
		const key = await harness.createKey({ scopes: ["deployments:write"] })
		const snapshot = snapshotFromAlchemyState(alchemyState("v1")).snapshot
		const padded = {
			...snapshot,
			resources: Arr.makeBy(1000, (i) => ({
				fqn: `worker-${i}`,
				type: "Cloudflare.Worker",
				status: "created",
				ids: { workerName: Str.repeat(1000)("w") },
			})),
		}
		const refused = await harness.request(
			"POST",
			"/v2/deployments",
			key.secret,
			json({ stack: "a", stage: "b", snapshot: padded }),
		)
		expect(JSON.stringify(padded).length).toBeGreaterThan(DEPLOYMENT_MAX_SNAPSHOT_BYTES)
		expect(refused.status).toBe(400)
		expect(refused.body.error.param).toBe("snapshot")
		await harness.dispose()
	})

	it("deletes records past retention and beyond a stage's newest ones when the next deploy lands", async () => {
		const harness = makeHarness()
		const key = await harness.createKey({ scopes: ["deployments:write"] })
		const post = (stack: string, release: string) =>
			harness.request(
				"POST",
				"/v2/deployments",
				key.secret,
				json({ stack, stage: "prd", services: ["x"], release }),
			)
		const old = await post("retired", "r0")
		// Age the retired stage's record past retention.
		await harness.db((database) =>
			database.execute((db) =>
				db.run(
					PG.update(Deployments)
						.set({ createdAt: DateTime.nowUnsafe().epochMilliseconds - 91 * 86_400_000 })
						.where(($) => [$.stack.eq("retired")]),
				),
			),
		)
		for (let i = 0; i <= DEPLOYMENTS_KEPT_PER_STAGE; i++) await post("busy", `r${i}`)

		const count = (stack: string) =>
			harness.db((database) =>
				database.execute((db) =>
					db.run(
						PG.from(Deployments)
							.select(($) => ({ id: $.id }))
							.where(($) => [$.stack.eq(stack)]),
					),
				),
			)
		expect(await count("retired")).toEqual([])
		expect((await count("busy")).length).toBe(DEPLOYMENTS_KEPT_PER_STAGE)
		expect((await harness.request("GET", `/v2/deployments/${old.body.id}`, key.secret)).status).toBe(404)
		await harness.dispose()
	}, 60_000)
})
