import { describe, expect, it } from "@effect/vitest"
import {
	ConfigProvider,
	Context,
	Effect,
	Layer,
	ManagedRuntime,
	Schema,
	Array as Arr,
	String as Str,
	Option,
} from "effect"
import { FetchHttpClient, HttpRouter, HttpServer } from "effect/http"
import { HttpApi, HttpApiBuilder } from "effect/http-api"
import { OrgId, UserId } from "@maple/domain/http"
import { MapleApiV2 } from "@maple/domain/http/v2"
import { useFreshTestDb } from "@maple/backend-testing/test-pglite"
import { EnvTestLive } from "@maple/backend-testing/env-test-support"
import { ApiAuthorizationV2Live } from "@maple/backend-core/auth/ApiAuthorizationV2Live"
import { AuditLogService } from "@maple/backend-core/audit/AuditLogService"
import { ApiKeysService } from "@maple/backend-core/org/ApiKeysService"
import { AuthService } from "@maple/backend-core/auth/AuthService"
import { DashboardPersistenceService } from "@maple/backend-observability/dashboards/DashboardPersistenceService"
import { SharedDashboardService } from "@maple/backend-observability/dashboards/SharedDashboardService"
import { LiveActivitiesService } from "@maple/backend-notifications/push/LiveActivitiesService"
import { MobileDevicesService } from "@maple/backend-notifications/push/MobileDevicesService"
import { limitReached, UptimeMonitorAllowance } from "@maple/backend-alerting/uptime/UptimeMonitorAllowance"
import { UptimeMonitorsService } from "@maple/backend-alerting/uptime/UptimeMonitorsService"
import { V2TransportErrorBoundaryLive } from "./error-envelope"
import { ApiV2RateLimiterAllowAllLayer } from "./v2-test-support"
import {
	UPTIME_MAX_BODY_LENGTH,
	UPTIME_MAX_HEADER_VALUE_LENGTH,
	UPTIME_MAX_URL_LENGTH,
} from "@maple/domain/uptime"
import { HttpV2UptimeMonitorsLive } from "./uptime-monitors.http"

/** `/v2/uptime_monitors` over an embedded PGlite with the real service. */

const freshDb = useFreshTestDb()

const ORG = Schema.decodeSync(OrgId)("org_uptime_e2e")
const USER = Schema.decodeSync(UserId)("user_uptime_e2e")

const repeat = (text: string, count: number) => Str.repeat(count)(text)

const testConfig = () =>
	ConfigProvider.layer(
		ConfigProvider.fromUnknown({
			PORT: "3488",
			MCP_PORT: "3489",
			TINYBIRD_HOST: "https://api.tinybird.co",
			TINYBIRD_TOKEN: "test-token",
			MAPLE_AUTH_MODE: "self_hosted",
			MAPLE_ROOT_PASSWORD: "test-root-password",
			MAPLE_DEFAULT_ORG_ID: "default",
			MAPLE_API_BASE_URL: "https://api.maple.test",
			MAPLE_INGEST_KEY_ENCRYPTION_KEY: Buffer.alloc(32, 1).toString("base64"),
			MAPLE_INGEST_KEY_LOOKUP_HMAC_KEY: "maple-test-lookup-secret",
			INTERNAL_SERVICE_TOKEN: "test-internal-token",
		}),
	)

const makeHarness = (allowance: Layer.Layer<UptimeMonitorAllowance> = UptimeMonitorAllowance.unmetered) => {
	const testDb = freshDb()
	const envLive = EnvTestLive.pipe(Layer.provideMerge(testConfig()))
	const servicesLive = Layer.mergeAll(
		ApiKeysService.layer,
		AuthService.layer,
		DashboardPersistenceService.layer,
		SharedDashboardService.layer,
		MobileDevicesService.layer,
		LiveActivitiesService.layer,
	).pipe(Layer.provideMerge(Layer.mergeAll(envLive, testDb.layer)))
	const uptimeLive = Layer.effect(UptimeMonitorsService, UptimeMonitorsService.make).pipe(
		Layer.provide(allowance),
		Layer.provide(FetchHttpClient.layer),
		Layer.provide(Layer.mergeAll(envLive, testDb.layer)),
	)

	const routes = HttpApiBuilder.layer(
		HttpApi.make("MapleApiV2").add(MapleApiV2.groups.uptimeMonitors),
	).pipe(
		Layer.provide(HttpV2UptimeMonitorsLive.pipe(Layer.provide(uptimeLive))),
		Layer.provide(V2TransportErrorBoundaryLive),
		Layer.provideMerge(ApiAuthorizationV2Live),
		Layer.provideMerge(AuditLogService.layerMemory),
		Layer.provideMerge(ApiV2RateLimiterAllowAllLayer),
		Layer.provideMerge(servicesLive),
	)
	const { handler, dispose: disposeHandler } = HttpRouter.toWebHandler(
		routes.pipe(Layer.provide(HttpServer.layerServices)),
		{ disableLogger: true },
	)
	const runtime = ManagedRuntime.make(servicesLive)

	const request = async (method: string, path: string, token: string, body?: unknown) => {
		const response = await handler(
			new Request(`http://maple.test${path}`, {
				method,
				headers: {
					authorization: `Bearer ${token}`,
					...(body !== undefined ? { "content-type": "application/json" } : undefined),
				},
				...Option.match(Option.fromUndefinedOr(body), {
					onNone: () => undefined,
					onSome: (body) => ({ body: JSON.stringify(body) }),
				}),
			}),
			Context.empty(),
		)
		const text = await response.text()
		return { status: response.status, body: text.length === 0 ? null : JSON.parse(text) }
	}

	const bootstrapKey = (metadataJson?: Record<string, unknown>, scopes?: ReadonlyArray<string>) =>
		runtime.runPromise(
			Effect.gen(function* () {
				const service = yield* ApiKeysService
				return yield* service.create(ORG, USER, {
					name: "uptime-test",
					metadataJson,
					...Option.match(Option.fromUndefinedOr(scopes), {
						onNone: () => undefined,
						onSome: (scopes) => ({ scopes: [...scopes] }),
					}),
				})
			}),
		)

	return {
		request,
		bootstrapKey,
		dispose: async () => {
			await disposeHandler()
			await runtime.dispose()
		},
	}
}

/** Runs `body` against a fresh harness, disposed however the body ends. */
const withHarness = (
	body: (harness: ReturnType<typeof makeHarness>) => Promise<void>,
	allowance?: Layer.Layer<UptimeMonitorAllowance>,
) =>
	Effect.runPromise(
		Effect.acquireUseRelease(
			Effect.sync(() => makeHarness(allowance)),
			(harness) => Effect.promise(() => body(harness)),
			(harness) => Effect.promise(() => harness.dispose()),
		),
	)

/** A plan that allows one monitor. */
const ONE_MONITOR_PLAN = Layer.succeed(UptimeMonitorAllowance, {
	limit: () => Effect.succeedSome(1),
	track: () => Effect.void,
})

describe("v2 uptime monitors", () => {
	it("refuses a create past the plan's allowance with a 402 and creates nothing", () =>
		withHarness(async (harness) => {
			const { secret: token } = await harness.bootstrapKey()
			const monitor = (name: string) => ({
				name,
				kind: "http",
				config: { type: "http", url: `https://api.example.com/${name}` },
			})
			expect(
				(await harness.request("POST", "/v2/uptime_monitors", token, monitor("first"))).status,
			).toBe(200)

			const refused = await harness.request("POST", "/v2/uptime_monitors", token, monitor("second"))
			expect(refused.status).toBe(402)
			expect(refused.body.error).toMatchObject({
				code: "uptime_monitor_limit_reached",
				message: limitReached(1).message,
			})
			const listed = await harness.request("GET", "/v2/uptime_monitors", token)
			expect(listed.body.data.map((row: { readonly name: string }) => row.name)).toEqual(["first"])
		}, ONE_MONITOR_PLAN))

	it("creates, lists, retrieves, pauses, resumes and deletes a monitor", () =>
		withHarness(async (harness) => {
			const { secret: token } = await harness.bootstrapKey()

			const created = await harness.request("POST", "/v2/uptime_monitors", token, {
				name: "API health",
				kind: "http",
				config: { type: "http", url: "https://api.example.com/health" },
				interval_seconds: 60,
				service_name: "api",
			})
			expect(created.status).toBe(200)
			expect(created.body.id).toMatch(/^upm_/)
			expect(created.body.alert_rule_id).toMatch(/^alrt_/)
			expect(created.body).toMatchObject({
				object: "uptime_monitor",
				kind: "http",
				enabled: true,
				failures_to_down: 2,
				heartbeat_url: null,
				// Omitted config fields come back with their defaults spelled out.
				config: {
					type: "http",
					url: "https://api.example.com/health",
					method: "GET",
					headers: {},
					assertions: [{ type: "status", op: "is", value: "2xx" }],
					timeout_ms: 20000,
				},
				state: { status: "pending", consecutive_failures: 0, last_check: null, recent: [] },
			})
			const id: string = created.body.id

			const listed = await harness.request("GET", "/v2/uptime_monitors", token)
			expect(listed.status).toBe(200)
			expect(listed.body.data.map((monitor: { id: string }) => monitor.id)).toEqual([id])

			const retrieved = await harness.request("GET", `/v2/uptime_monitors/${id}`, token)
			expect(retrieved.body.name).toBe("API health")

			const paused = await harness.request("PATCH", `/v2/uptime_monitors/${id}`, token, {
				enabled: false,
			})
			expect(paused.status).toBe(200)
			expect(paused.body.enabled).toBe(false)
			expect(paused.body.state.status).toBe("paused")

			const resumed = await harness.request("PATCH", `/v2/uptime_monitors/${id}`, token, {
				enabled: true,
			})
			expect(resumed.body.state.status).toBe("pending")

			const removed = await harness.request("DELETE", `/v2/uptime_monitors/${id}`, token)
			expect(removed.body).toEqual({ id, object: "uptime_monitor", deleted: true })

			const missing = await harness.request("GET", `/v2/uptime_monitors/${id}`, token)
			expect(missing.status).toBe(404)
			expect(missing.body.error._tag).toBe("@maple/http/errors/UptimeMonitorNotFoundError")
		}))

	it("gives a heartbeat monitor its ping URL", () =>
		withHarness(async (harness) => {
			const { secret: token } = await harness.bootstrapKey()
			const created = await harness.request("POST", "/v2/uptime_monitors", token, {
				name: "nightly backup",
				kind: "heartbeat",
				config: {
					type: "heartbeat",
					schedule: { type: "interval", seconds: 86400 },
					grace_seconds: 600,
				},
			})
			expect(created.status).toBe(200)
			expect(created.body.heartbeat_url).toMatch(/^https:\/\/api\.maple\.test\/hb\/[A-Za-z0-9_-]{22,}$/)

			// The ping URL is the credential: a member reads the monitor without it.
			const { secret: member } = await harness.bootstrapKey({
				source: "maple_cli",
				roles: ["org:member"],
				deviceName: "laptop",
			})
			const memberRead = await harness.request("GET", `/v2/uptime_monitors/${created.body.id}`, member)
			expect(memberRead.status).toBe(200)
			expect(memberRead.body.heartbeat_url).toBeNull()
			const memberList = await harness.request("GET", "/v2/uptime_monitors", member)
			expect(memberList.body.data[0].heartbeat_url).toBeNull()
			const adminRead = await harness.request("GET", `/v2/uptime_monitors/${created.body.id}`, token)
			expect(adminRead.body.heartbeat_url).toBe(created.body.heartbeat_url)
		}))

	it("rejects invalid monitors and tests of non-HTTP checks", () =>
		withHarness(async (harness) => {
			const { secret: token } = await harness.bootstrapKey()
			const mismatch = await harness.request("POST", "/v2/uptime_monitors", token, {
				name: "db",
				kind: "tcp",
				config: { type: "http", url: "https://api.example.com" },
			})
			expect(mismatch.status).toBe(400)
			expect(mismatch.body.error._tag).toBe("@maple/http/errors/UptimeMonitorValidationError")

			const privateHost = await harness.request("POST", "/v2/uptime_monitors", token, {
				name: "metadata",
				kind: "http",
				config: { type: "http", url: "http://169.254.169.254/latest/meta-data" },
			})
			expect(privateHost.status).toBe(400)

			// `equals` without a value would compare against nothing.
			const assertion = (extra: Record<string, unknown>) =>
				harness.request("POST", "/v2/uptime_monitors", token, {
					name: "health",
					kind: "http",
					config: {
						type: "http",
						url: "https://api.example.com/health",
						assertions: [
							extra.op === "contains"
								? { type: "header", name: "x-env", ...extra }
								: { type: "json_path", path: "status", ...extra },
						],
					},
				})
			expect((await assertion({ op: "equals" })).status).toBe(400)
			expect((await assertion({ op: "contains", value: "" })).status).toBe(400)

			const tcpTest = await harness.request("POST", "/v2/uptime_monitors/test", token, {
				config: { type: "tcp", host: "db.example.com", port: 5432 },
			})
			expect(tcpTest.status).toBe(400)
			expect(tcpTest.body.error.message).toContain("after it is created")

			const listed = await harness.request("GET", "/v2/uptime_monitors", token)
			expect(listed.body.data).toEqual([])
		}))

	it("shows header values to admins only and keeps redacted values on update", () =>
		withHarness(async (harness) => {
			const { secret: admin } = await harness.bootstrapKey()
			const { secret: member } = await harness.bootstrapKey({
				source: "maple_cli",
				roles: ["org:member"],
				deviceName: "laptop",
			})
			const created = await harness.request("POST", "/v2/uptime_monitors", admin, {
				name: "API health",
				kind: "http",
				config: {
					type: "http",
					url: "https://api.example.com/health",
					headers: { Authorization: "Bearer s3cret", "X-Env": "prod" },
				},
			})
			expect(created.status).toBe(200)
			const id: string = created.body.id

			const adminRead = await harness.request("GET", `/v2/uptime_monitors/${id}`, admin)
			expect(adminRead.body.config.headers).toEqual({ Authorization: "Bearer s3cret", "X-Env": "prod" })

			const memberRead = await harness.request("GET", `/v2/uptime_monitors/${id}`, member)
			expect(memberRead.body.config.headers).toEqual({
				Authorization: "[redacted]",
				"X-Env": "[redacted]",
			})
			const memberList = await harness.request("GET", "/v2/uptime_monitors", member)
			expect(memberList.body.data[0].config.headers).toEqual({
				Authorization: "[redacted]",
				"X-Env": "[redacted]",
			})

			// Round-tripping a redacted config keeps the stored secret and applies the real change.
			const updated = await harness.request("PATCH", `/v2/uptime_monitors/${id}`, admin, {
				config: {
					...memberRead.body.config,
					headers: { Authorization: "[redacted]", "X-Env": "staging" },
				},
			})
			expect(updated.status).toBe(200)
			expect(updated.body.config.headers).toEqual({
				Authorization: "Bearer s3cret",
				"X-Env": "staging",
			})

			// A redacted value for a header that was never stored has nothing to keep.
			const orphan = await harness.request("PATCH", `/v2/uptime_monitors/${id}`, admin, {
				config: { ...memberRead.body.config, headers: { "X-New": "[redacted]" } },
			})
			expect(orphan.status).toBe(400)
			const after = await harness.request("GET", `/v2/uptime_monitors/${id}`, admin)
			expect(after.body.config.headers).toEqual({ Authorization: "Bearer s3cret", "X-Env": "staging" })
		}))

	it("hides a request body and URL credentials from readers, on retrieve and on list", () =>
		withHarness(async (harness) => {
			const { secret: admin } = await harness.bootstrapKey()
			const { secret: member } = await harness.bootstrapKey({
				source: "maple_cli",
				roles: ["org:member"],
				deviceName: "laptop",
			})
			const httpConfig = {
				type: "http",
				url: "https://api.example.com/login?api_key=s3cret-key&page=2",
				method: "POST",
				body: '{"password":"hunter2"}',
			}
			const stepsConfig = {
				type: "multistep",
				steps: [
					{
						name: "Log in",
						method: "POST",
						url: "https://api.example.com/login?client_secret=s3cret-key",
						headers: { "X-Api-Key": "key-123" },
						body: '{"password":"hunter2"}',
						extract: [{ name: "order", from: { type: "json_path", path: "order" } }],
					},
					{ name: "Order", url: "https://api.example.com/orders/{{order}}" },
				],
			}
			const http = await harness.request("POST", "/v2/uptime_monitors", admin, {
				name: "Login",
				kind: "http",
				config: httpConfig,
			})
			const flow = await harness.request("POST", "/v2/uptime_monitors", admin, {
				name: "Login flow",
				kind: "multistep",
				config: stepsConfig,
			})
			expect([http.status, flow.status]).toEqual([200, 200])

			// A writer sees what was saved.
			const adminHttp = await harness.request("GET", `/v2/uptime_monitors/${http.body.id}`, admin)
			expect(adminHttp.body.config).toMatchObject({ url: httpConfig.url, body: httpConfig.body })
			const adminFlow = await harness.request("GET", `/v2/uptime_monitors/${flow.body.id}`, admin)
			expect(adminFlow.body.config.steps[0]).toMatchObject({
				url: stepsConfig.steps[0]?.url,
				body: '{"password":"hunter2"}',
				headers: { "X-Api-Key": "key-123" },
			})

			const readableHttp = {
				url: "https://api.example.com/login?api_key=[redacted]&page=[redacted]",
				body: "[redacted]",
			}
			const readableSteps = [
				{
					url: "https://api.example.com/login?client_secret=[redacted]",
					body: "[redacted]",
					headers: { "X-Api-Key": "[redacted]" },
				},
				{ url: "https://api.example.com/orders/{{order}}" },
			]
			const memberHttp = await harness.request("GET", `/v2/uptime_monitors/${http.body.id}`, member)
			expect(memberHttp.body.config).toMatchObject(readableHttp)
			const memberFlow = await harness.request("GET", `/v2/uptime_monitors/${flow.body.id}`, member)
			expect(memberFlow.body.config.steps).toMatchObject(readableSteps)
			expect(memberFlow.body.config.steps[1].body).toBeUndefined()

			const memberList = await harness.request("GET", "/v2/uptime_monitors", member)
			expect(memberList.status).toBe(200)
			const listed = JSON.stringify(memberList.body)
			expect(listed).not.toContain("hunter2")
			expect(listed).not.toContain("s3cret-key")
			expect(listed).not.toContain("key-123")
			const adminList = await harness.request("GET", "/v2/uptime_monitors", admin)
			expect(JSON.stringify(adminList.body)).toContain("hunter2")

			// A hidden body sent back keeps the stored one, alongside a real change.
			const updated = await harness.request("PATCH", `/v2/uptime_monitors/${flow.body.id}`, admin, {
				config: {
					...stepsConfig,
					steps: [
						{
							...stepsConfig.steps[0],
							body: "[redacted]",
							headers: { "X-Api-Key": "[redacted]" },
						},
						{ name: "Order", url: "https://api.example.com/v2/orders/{{order}}" },
					],
				},
			})
			expect(updated.status).toBe(200)
			expect(updated.body.config.steps[0]).toMatchObject({
				body: '{"password":"hunter2"}',
				headers: { "X-Api-Key": "key-123" },
			})
			expect(updated.body.config.steps[1].url).toBe("https://api.example.com/v2/orders/{{order}}")

			// A URL as a reader was sent it is refused, not saved with the marker as its value.
			const reused = await harness.request("PATCH", `/v2/uptime_monitors/${http.body.id}`, admin, {
				config: { ...httpConfig, url: memberHttp.body.config.url },
			})
			expect(reused.status).toBe(400)
			const reusedStep = await harness.request("PATCH", `/v2/uptime_monitors/${flow.body.id}`, admin, {
				config: {
					...stepsConfig,
					steps: [{ ...stepsConfig.steps[0], url: memberFlow.body.config.steps[0].url }],
				},
			})
			expect(reusedStep.status).toBe(400)
			const kept = await harness.request("GET", `/v2/uptime_monitors/${http.body.id}`, admin)
			expect(kept.body.config.url).toBe(httpConfig.url)
		}))

	it("answers an oversized config with a 400 that does not echo it", () =>
		withHarness(async (harness) => {
			const { secret: token } = await harness.bootstrapKey()
			const monitor = (config: Record<string, unknown>) => ({ name: "Big", kind: "http", config })
			const responses = [
				await harness.request(
					"POST",
					"/v2/uptime_monitors",
					token,
					monitor({
						type: "http",
						url: "https://api.example.com/",
						method: "POST",
						body: repeat("b", UPTIME_MAX_BODY_LENGTH + 1),
					}),
				),
				await harness.request(
					"POST",
					"/v2/uptime_monitors",
					token,
					monitor({
						type: "http",
						url: `https://api.example.com/${repeat("p", UPTIME_MAX_URL_LENGTH)}`,
					}),
				),
				await harness.request(
					"POST",
					"/v2/uptime_monitors",
					token,
					monitor({
						type: "http",
						url: "https://api.example.com/",
						headers: { "x-token": repeat("v", UPTIME_MAX_HEADER_VALUE_LENGTH + 1) },
					}),
				),
			]
			expect(Arr.map(responses, (response) => response.status)).toEqual([400, 400, 400])
			expect(Arr.every(responses, (response) => JSON.stringify(response.body).length < 2_000)).toBe(
				true,
			)
			expect((await harness.request("GET", "/v2/uptime_monitors", token)).body.data).toEqual([])
		}))

	it("enforces the uptime_monitors read and write scopes derived from the route", () =>
		withHarness(async (harness) => {
			const { secret: full } = await harness.bootstrapKey()
			const created = await harness.request("POST", "/v2/uptime_monitors", full, {
				name: "API health",
				kind: "http",
				config: {
					type: "http",
					url: "https://api.example.com/health",
					headers: { Authorization: "Bearer s3cret" },
				},
			})
			expect(created.status).toBe(200)
			const path = `/v2/uptime_monitors/${created.body.id}`
			const httpConfig = { type: "http", url: "https://api.example.com/health" }

			// A key resolves with the default key role, so the read scope is what makes it a reader.
			const { secret: reader } = await harness.bootstrapKey(undefined, ["uptime_monitors:read"])
			const listed = await harness.request("GET", "/v2/uptime_monitors", reader)
			expect(listed.status).toBe(200)
			expect(listed.body.data[0].config.headers).toEqual({ Authorization: "[redacted]" })
			const read = await harness.request("GET", path, reader)
			expect(read.status).toBe(200)
			expect(read.body.config.headers).toEqual({ Authorization: "[redacted]" })
			const denied = [
				await harness.request("POST", "/v2/uptime_monitors", reader, {
					name: "Denied",
					kind: "http",
					config: httpConfig,
				}),
				await harness.request("POST", "/v2/uptime_monitors/test", reader, { config: httpConfig }),
				await harness.request("PATCH", path, reader, { name: "Renamed" }),
				await harness.request("DELETE", path, reader),
			]
			expect(Arr.map(denied, (response) => [response.status, response.body.error.code])).toEqual(
				Arr.map(denied, () => [403, "insufficient_scope"]),
			)

			const { secret: writer } = await harness.bootstrapKey(undefined, ["uptime_monitors:write"])
			const renamed = await harness.request("PATCH", path, writer, { name: "Renamed" })
			expect(renamed.status).toBe(200)
			expect(renamed.body.name).toBe("Renamed")
			expect((await harness.request("DELETE", path, writer)).status).toBe(200)
		}))

	it("refuses writes from non-admin members but lets them read", () =>
		withHarness(async (harness) => {
			const { secret: token } = await harness.bootstrapKey({
				source: "maple_cli",
				roles: ["org:member"],
				deviceName: "laptop",
			})
			const create = await harness.request("POST", "/v2/uptime_monitors", token, {
				name: "API health",
				kind: "http",
				config: { type: "http", url: "https://api.example.com/health" },
			})
			expect(create.status).toBe(403)
			const test = await harness.request("POST", "/v2/uptime_monitors/test", token, {
				config: { type: "http", url: "https://api.example.com/health" },
			})
			expect(test.status).toBe(403)
			const listed = await harness.request("GET", "/v2/uptime_monitors", token)
			expect(listed.status).toBe(200)
		}))
})
