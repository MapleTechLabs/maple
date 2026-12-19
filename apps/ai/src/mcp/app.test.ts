import { afterEach, describe, expect, it } from "@effect/vitest"
import * as Policy from "@maple/domain/policy"
import { AuthorizationUnavailableError, OrgId, UserId } from "@maple/domain/http"
import { INVESTIGATION_READ_FAMILIES } from "@maple/domain/http/v2"
import {
	ConfigProvider,
	Context,
	Duration,
	Effect,
	Layer,
	Option,
	Schema,
	Tracer,
	Array as Arr,
	String as Str,
} from "effect"
import { HttpRouter } from "effect/http"
import { Env } from "@maple/backend/platform/Env"
import { EdgeCacheServiceLive } from "@maple/backend/platform/CacheBackendLive"
import { CurrentDataScope, effectiveDataScope } from "@maple/backend/services/warehouse/data-scope"
import { cleanupTestDbs, createTestDb, type TestDb } from "@maple/backend/testing/test-pglite"
import { ErrorActorsService } from "@maple/backend/services/errors/ErrorActorsService"
import { ApiKeysService } from "@maple/backend/services/org/ApiKeysService"
import { AuthService } from "@maple/backend/services/auth/AuthService"
import type { RateLimiterApi } from "@maple/backend/services/auth/ApiV2RateLimiter"
import { McpToolRateLimiter } from "@maple/backend/services/auth/McpToolRateLimiter"
import type { McpToolExecutorApi } from "./dispatcher"
import { McpToolExecutorLoader } from "./executor-loader"
import { McpLive, mcpLiveWithFeatureFlags } from "./app"
import { OrganizationFeatureFlagsService } from "@maple/backend/services/org/OrganizationFeatureFlagsService"
import {
	DISABLED_ORGANIZATION_FEATURE_FLAGS,
	ENABLED_ORGANIZATION_FEATURE_FLAGS,
} from "@maple/domain/organization-feature-flags"
import { McpToolCallDeadline } from "./transport/stateless-http"

const createdDbs: TestDb[] = []
afterEach(() => cleanupTestDbs(createdDbs))

const makeMcpToolExecutorStubLayer = (
	execute: McpToolExecutorApi["execute"] = () =>
		Effect.succeed({ content: [{ type: "text" as const, text: "ok" }] }),
) =>
	Layer.effect(
		McpToolExecutorLoader,
		Effect.sync(() => {
			const executor = {
				execute,
				prepareRepository: () => Effect.void,
				prepareConnectedRepositories: () => Effect.void,
				listDataSources: () => Effect.succeed([]),
			}
			return {
				load: Effect.succeed(executor),
				loadReportingBuild: Effect.succeed({ executor, build: "reused" as const }),
				prewarm: Effect.void,
			}
		}),
	)

// Loose shape of the MCP responses the tests read; unknown fields are ignored.
const McpResponseBody = Schema.Struct({
	result: Schema.optionalKey(
		Schema.Struct({
			protocolVersion: Schema.optionalKey(Schema.String),
			serverInfo: Schema.optionalKey(Schema.Struct({ name: Schema.String })),
			capabilities: Schema.optionalKey(Schema.Unknown),
			instructions: Schema.optionalKey(Schema.String),
			structuredContent: Schema.optionalKey(Schema.Unknown),
			contents: Schema.optionalKey(Schema.Unknown),
			tools: Schema.optionalKey(
				Schema.Array(
					Schema.Struct({ name: Schema.String, _meta: Schema.optionalKey(Schema.Unknown) }),
				),
			),
		}),
	),
	error: Schema.optionalKey(Schema.Union([Schema.String, Schema.Struct({ code: Schema.Number })])),
})
const readBody = async (response: Response) =>
	Schema.decodeUnknownSync(McpResponseBody)(await response.clone().json())
const errorCode = (error: (typeof McpResponseBody.Type)["error"]) =>
	typeof error === "object" ? error.code : undefined

const makeRateLimiterStubLayer = (
	check: RateLimiterApi["check"] = () => Effect.succeed("allowed" as const),
) => Layer.succeed(McpToolRateLimiter, { check })

const testConfig = () =>
	ConfigProvider.layer(
		ConfigProvider.fromUnknown({
			TINYBIRD_HOST: "https://api.tinybird.co",
			TINYBIRD_TOKEN: "test-token",
			MAPLE_AUTH_MODE: "self_hosted",
			MAPLE_ROOT_PASSWORD: "test-root-password",
			MAPLE_DEFAULT_ORG_ID: "default",
			MAPLE_APP_BASE_URL: "https://app.example.com",
			MAPLE_API_BASE_URL: "https://api.example.com",
			MAPLE_INGEST_KEY_ENCRYPTION_KEY: Buffer.alloc(32, 3).toString("base64"),
			MAPLE_INGEST_KEY_LOOKUP_HMAC_KEY: "maple-test-lookup-secret",
		}),
	)

describe("MCP HTTP authorization", () => {
	it("challenges unauthenticated clients before MCP initialization", async () => {
		const db = createTestDb(createdDbs)
		const base = Layer.mergeAll(
			db.layer,
			Env.layer.pipe(Layer.provide(testConfig())),
			EdgeCacheServiceLive,
		)
		const services = Layer.mergeAll(
			ApiKeysService.layer,
			ErrorActorsService.layer,
			AuthService.layer,
			makeMcpToolExecutorStubLayer(),
			makeRateLimiterStubLayer(),
		).pipe(Layer.provideMerge(base))
		const routes = McpLive.pipe(Layer.provideMerge(services))
		const { handler, dispose } = HttpRouter.toWebHandler(routes, { disableLogger: true })
		try {
			const response = await handler(
				new Request("https://api.example.com/mcp", {
					method: "POST",
					headers: {
						"content-type": "application/json",
						host: "api.example.com",
						"x-forwarded-proto": "https",
					},
					body: JSON.stringify({
						jsonrpc: "2.0",
						id: 1,
						method: "initialize",
						params: {
							protocolVersion: "2025-11-25",
							capabilities: {},
							clientInfo: { name: "test", version: "1.0.0" },
						},
					}),
				}),
				Context.empty(),
			)
			expect(response.status).toBe(401)
			expect(response.headers.get("www-authenticate")).toContain(
				'resource_metadata="https://api.example.com/.well-known/oauth-protected-resource/mcp"',
			)
			expect(response.headers.get("www-authenticate")).toContain('scope="mcp:tools"')
			// No token was sent, so there is none to call invalid: the client starts OAuth, not a refresh.
			expect(response.headers.get("www-authenticate")).not.toContain("invalid_token")
		} finally {
			await dispose()
		}
	})

	describe("the session fallback", () => {
		/** One `initialize` against the server, with `auth` standing in for the session resolver. */
		const initialize = async (
			auth: Layer.Layer<AuthService, never, Layer.Services<typeof AuthService.layer>>,
			headers: Record<string, string>,
		) => {
			const db = createTestDb(createdDbs)
			const base = Layer.mergeAll(
				db.layer,
				Env.layer.pipe(Layer.provide(testConfig())),
				EdgeCacheServiceLive,
			)
			const services = Layer.mergeAll(
				ApiKeysService.layer,
				ErrorActorsService.layer,
				auth,
				makeMcpToolExecutorStubLayer(),
				makeRateLimiterStubLayer(),
			).pipe(Layer.provideMerge(base))
			const { handler, dispose } = HttpRouter.toWebHandler(McpLive.pipe(Layer.provideMerge(services)), {
				disableLogger: true,
			})
			const response = await handler(
				new Request("https://api.example.com/mcp", {
					method: "POST",
					headers: { "content-type": "application/json", ...headers },
					body: JSON.stringify({
						jsonrpc: "2.0",
						id: 1,
						method: "initialize",
						params: {
							protocolVersion: "2025-11-25",
							capabilities: {},
							clientInfo: { name: "test", version: "1.0.0" },
						},
					}),
				}),
				Context.empty(),
			)
			await dispose()
			return response
		}

		/** The real service with its session lookup failing the way an auth provider outage does. */
		const authProviderAway = Layer.effect(
			AuthService,
			Effect.gen(function* () {
				const auth = yield* AuthService
				return {
					...auth,
					resolveMcpTenant: () =>
						Effect.fail(
							new AuthorizationUnavailableError({ message: "The auth provider is away" }),
						),
				}
			}),
		).pipe(Layer.provide(AuthService.layer))

		it("answers 503, not a sign-in challenge, while the auth provider is away", async () => {
			const response = await initialize(authProviderAway, { authorization: "Bearer aaa.bbb.ccc" })

			expect(response.status).toBe(503)
			expect(response.headers.get("www-authenticate")).toBeNull()
		})

		it("calls a session token nobody issued invalid", async () => {
			const response = await initialize(AuthService.layer, { authorization: "Bearer aaa.bbb.ccc" })

			expect(response.status).toBe(401)
			expect(response.headers.get("www-authenticate")).toContain('error="invalid_token"')
		})
	})

	it("accepts an audience-bound OAuth key behind a forwarded HTTPS proxy", async () => {
		const db = createTestDb(createdDbs)
		const base = Layer.mergeAll(
			db.layer,
			Env.layer.pipe(Layer.provide(testConfig())),
			EdgeCacheServiceLive,
		)
		let executedOrgId: string | undefined
		const services = Layer.mergeAll(
			ApiKeysService.layer,
			ErrorActorsService.layer,
			AuthService.layer,
			makeMcpToolExecutorStubLayer((tenant) => {
				executedOrgId = tenant.orgId
				return Effect.succeed({ content: [{ type: "text" as const, text: "ok" }] })
			}),
			makeRateLimiterStubLayer(),
		).pipe(Layer.provideMerge(base))
		const orgId = Schema.decodeSync(OrgId)("org_test")
		const userId = Schema.decodeSync(UserId)("user_test")
		const key = await Effect.runPromise(
			Effect.gen(function* () {
				const apiKeys = yield* ApiKeysService
				return yield* apiKeys.create(orgId, userId, {
					name: "OAuth MCP test",
					kind: "mcp",
					scopes: ["mcp:tools"],
					metadataJson: {
						source: "maple_mcp_oauth",
						roles: ["org:member"],
						clientId: "client_test",
						resource: "https://api.example.com/mcp",
					},
				})
			}).pipe(Effect.provide(services)),
		)
		const routes = McpLive.pipe(Layer.provideMerge(services))
		const { handler, dispose } = HttpRouter.toWebHandler(routes, { disableLogger: true })
		try {
			const response = await handler(
				new Request("http://internal-worker.invalid/mcp", {
					method: "POST",
					headers: {
						authorization: `Bearer ${key.secret}`,
						accept: "application/json, text/event-stream",
						"content-type": "application/json",
						host: "internal-worker.invalid",
						"x-forwarded-host": "api.example.com",
						"x-forwarded-proto": "https",
					},
					body: JSON.stringify({
						jsonrpc: "2.0",
						id: 1,
						method: "initialize",
						params: {
							protocolVersion: "2025-06-18",
							capabilities: {},
							clientInfo: { name: "test", version: "1.0.0" },
						},
					}),
				}),
				Context.empty(),
			)
			expect(response.status).toBe(200)

			// Stateless: no session id is issued, and the follow-ups below need none.
			expect(response.headers.get("mcp-session-id")).toBeNull()
			await handler(
				new Request("http://internal-worker.invalid/mcp", {
					method: "POST",
					headers: {
						authorization: `Bearer ${key.secret}`,
						accept: "application/json, text/event-stream",
						"content-type": "application/json",
						host: "internal-worker.invalid",
						"x-forwarded-host": "api.example.com",
						"x-forwarded-proto": "https",
						"mcp-protocol-version": "2025-06-18",
					},
					body: JSON.stringify({
						jsonrpc: "2.0",
						method: "notifications/initialized",
					}),
				}),
				Context.empty(),
			)
			const called = await handler(
				new Request("http://internal-worker.invalid/mcp", {
					method: "POST",
					headers: {
						authorization: `Bearer ${key.secret}`,
						accept: "application/json, text/event-stream",
						"content-type": "application/json",
						host: "internal-worker.invalid",
						"x-forwarded-host": "api.example.com",
						"x-forwarded-proto": "https",
						"mcp-protocol-version": "2025-06-18",
					},
					body: JSON.stringify({
						jsonrpc: "2.0",
						id: 2,
						method: "tools/call",
						params: { name: "inspect_trace", arguments: {} },
					}),
				}),
				Context.empty(),
			)
			const calledBody = await called.clone().text()
			expect({ status: called.status, body: calledBody }).toEqual({
				status: 200,
				body: expect.any(String),
			})
			expect(executedOrgId).toBe(orgId)
		} finally {
			await dispose()
		}
	})

	it("answers a newer client in the newest revision it implements, never with a 400", async () => {
		// Regression: some MCP clients advertise a newer `Mcp-Protocol-Version`
		// header on the very first `initialize` request — where per the MCP spec
		// that header is only the client's preference and negotiation belongs in
		// the body. McpServer rejected it with a bare 400 before parsing the
		// body, and a client that reads 400 as "wrong transport" retries over SSE
		// and gets 405 from a POST-only route, so it never connects.
		//
		// A revision we implement is answered as itself: Effect's client, and
		// gateways built on it such as Executor's remote MCP proxy, refuses a
		// server that answers an older revision than the one it asked for.
		// Anything newer is negotiated down to the newest one we implement.
		const db = createTestDb(createdDbs)
		const base = Layer.mergeAll(
			db.layer,
			Env.layer.pipe(Layer.provide(testConfig())),
			EdgeCacheServiceLive,
		)
		const services = Layer.mergeAll(
			ApiKeysService.layer,
			ErrorActorsService.layer,
			AuthService.layer,
			makeMcpToolExecutorStubLayer(),
			makeRateLimiterStubLayer(),
		).pipe(Layer.provideMerge(base))
		const orgId = Schema.decodeSync(OrgId)("org_test")
		const userId = Schema.decodeSync(UserId)("user_test")
		const key = await Effect.runPromise(
			Effect.gen(function* () {
				const apiKeys = yield* ApiKeysService
				return yield* apiKeys.create(orgId, userId, { name: "Newer protocol test", kind: "mcp" })
			}).pipe(Effect.provide(services)),
		)
		const routes = McpLive.pipe(Layer.provideMerge(services))
		const { handler, dispose } = HttpRouter.toWebHandler(routes, { disableLogger: true })
		try {
			for (const asked of ["2025-11-25", "2026-07-28"]) {
				const headers = (extra: Record<string, string> = {}) => ({
					authorization: `Bearer ${key.secret}`,
					accept: "application/json, text/event-stream",
					"content-type": "application/json",
					host: "api.example.com",
					"x-forwarded-proto": "https",
					"mcp-protocol-version": asked,
					...extra,
				})
				const initialized = await handler(
					new Request("https://api.example.com/mcp", {
						method: "POST",
						headers: headers(),
						body: JSON.stringify({
							jsonrpc: "2.0",
							id: 1,
							method: "initialize",
							params: {
								protocolVersion: asked,
								capabilities: {},
								clientInfo: { name: "test", version: "1.0.0" },
							},
						}),
					}),
					Context.empty(),
				)
				const initializedBody = await readBody(initialized)
				expect({ asked, status: initialized.status, protocolVersion: initializedBody.result?.protocolVersion }).toEqual({
					asked,
					status: 200,
					protocolVersion: "2025-11-25",
				})

				// The client keeps sending its own version on follow-ups, and the
				// transport issues no session id to send back with it.
				const called = await handler(
					new Request("https://api.example.com/mcp", {
						method: "POST",
						headers: headers(),
						body: JSON.stringify({
							jsonrpc: "2.0",
							id: 2,
							method: "tools/call",
							params: { name: "inspect_trace", arguments: {} },
						}),
					}),
					Context.empty(),
				)
				expect({ asked, status: called.status }).toEqual({ asked, status: 200 })
			}
		} finally {
			await dispose()
		}
	})
	it("answers a 2026-07-28 client's server/discover with the unsupported-version error, not method-not-found", async () => {
		// A 2026-07-28 client opens with `server/discover` and steps down to `initialize` only on
		// the standard -32022. Effect's McpClient refuses the RpcServer's own error envelope as a
		// malformed message (its `_tag` is an excess property), so routing the request into the
		// negotiated revision — where it is an unknown method — left such clients unable to connect
		// and never falling back: Executor's RemoteMcp.proxy asked, read a broken server, gave up.
		const db = createTestDb(createdDbs)
		const base = Layer.mergeAll(
			db.layer,
			Env.layer.pipe(Layer.provide(testConfig())),
			EdgeCacheServiceLive,
		)
		const services = Layer.mergeAll(
			ApiKeysService.layer,
			ErrorActorsService.layer,
			AuthService.layer,
			makeMcpToolExecutorStubLayer(),
			makeRateLimiterStubLayer(),
		).pipe(Layer.provideMerge(base))
		const orgId = Schema.decodeSync(OrgId)("org_test")
		const userId = Schema.decodeSync(UserId)("user_test")
		const key = await Effect.runPromise(
			Effect.gen(function* () {
				const apiKeys = yield* ApiKeysService
				return yield* apiKeys.create(orgId, userId, { name: "Discover test", kind: "mcp" })
			}).pipe(Effect.provide(services)),
		)
		const routes = McpLive.pipe(Layer.provideMerge(services))
		const { handler, dispose } = HttpRouter.toWebHandler(routes, { disableLogger: true })
		try {
			const discovered = await handler(
				new Request("https://api.example.com/mcp", {
					method: "POST",
					headers: {
						authorization: `Bearer ${key.secret}`,
						accept: "application/json, text/event-stream",
						"content-type": "application/json",
						host: "api.example.com",
						"x-forwarded-proto": "https",
						"mcp-protocol-version": "2026-07-28",
					},
					body: JSON.stringify({
						jsonrpc: "2.0",
						id: 1,
						method: "server/discover",
						params: { _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28" } },
					}),
				}),
				Context.empty(),
			)
			const body = (await discovered.json()) as {
				id: number
				error: { code: number; message: string; data?: unknown; _tag?: string }
			}
			expect({
				status: discovered.status,
				id: body.id,
				code: body.error?.code,
				excessTag: body.error?._tag,
				data: body.error?.data,
			}).toEqual({
				status: 200,
				id: 1,
				code: -32022,
				excessTag: undefined,
				data: { supported: ["2025-11-25", "2025-06-18"] },
			})
			expect(body.error.message).toContain("2025-11-25")
		} finally {
			await dispose()
		}
	})

	it("serves every request without prior session state", async () => {
		// Regression: Effect's HTTP transport pins each negotiated session to a map
		// created per layer build — per isolate on Workers — and answers a session id
		// it did not issue with a bare 404. Every call after `initialize` therefore
		// failed whenever it landed on another isolate, which in production was about
		// half of them. Maple's transport is stateless: it issues no session id, and
		// serves a request that carries a stale one anyway.
		const db = createTestDb(createdDbs)
		const base = Layer.mergeAll(
			db.layer,
			Env.layer.pipe(Layer.provide(testConfig())),
			EdgeCacheServiceLive,
		)
		const services = Layer.mergeAll(
			ApiKeysService.layer,
			ErrorActorsService.layer,
			AuthService.layer,
			makeMcpToolExecutorStubLayer(),
			makeRateLimiterStubLayer(),
		).pipe(Layer.provideMerge(base))
		const orgId = Schema.decodeSync(OrgId)("org_test")
		const userId = Schema.decodeSync(UserId)("user_test")
		const key = await Effect.runPromise(
			Effect.gen(function* () {
				const apiKeys = yield* ApiKeysService
				return yield* apiKeys.create(orgId, userId, { name: "Stateless test", kind: "mcp" })
			}).pipe(Effect.provide(services)),
		)
		const headers = (extra: Record<string, string> = {}) => ({
			authorization: `Bearer ${key.secret}`,
			accept: "application/json, text/event-stream",
			"content-type": "application/json",
			host: "api.example.com",
			"x-forwarded-proto": "https",
			...extra,
		})

		const first = HttpRouter.toWebHandler(McpLive.pipe(Layer.provideMerge(services)), {
			disableLogger: true,
		})
		try {
			const initialized = await first.handler(
				new Request("https://api.example.com/mcp", {
					method: "POST",
					headers: headers(),
					body: JSON.stringify({
						jsonrpc: "2.0",
						id: 1,
						method: "initialize",
						params: {
							protocolVersion: "2025-06-18",
							capabilities: {},
							clientInfo: { name: "test", version: "1.0.0" },
						},
					}),
				}),
				Context.empty(),
			)
			// No session id on the wire is what keeps clients off the 404 branch.
			expect({
				status: initialized.status,
				sessionId: initialized.headers.get("mcp-session-id"),
			}).toEqual({ status: 200, sessionId: null })
		} finally {
			await first.dispose()
		}

		// A build that never saw the handshake above, as the next isolate would not.
		const second = HttpRouter.toWebHandler(McpLive.pipe(Layer.provideMerge(services)), {
			disableLogger: true,
		})
		try {
			const listed = await second.handler(
				new Request("https://api.example.com/mcp", {
					method: "POST",
					headers: headers({ "mcp-protocol-version": "2025-06-18" }),
					body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
				}),
				Context.empty(),
			)
			const body = await listed.clone().text()
			expect({ status: listed.status, defect: Str.includes("A defect occurred")(body) }).toEqual({
				status: 200,
				defect: false,
			})
			expect(body).toContain("inspect_trace")
			// Claude's connector directory reads `annotations.title`; stock effect drops it for
			// 2025-06-18+ (patches/effect@*.patch).
			// SAFETY: a 200 `tools/list` response; a different body fails the expectation below.
			const inspectTrace = Option.getOrUndefined(
				Arr.findFirst(
					(
						JSON.parse(body) as {
							result: {
								tools: Array<{
									name: string
									title?: string
									annotations?: { title?: string }
								}>
							}
						}
					).result.tools,
					(tool) => tool.name === "inspect_trace",
				),
			)
			expect({ title: inspectTrace?.title, annotationTitle: inspectTrace?.annotations?.title }).toEqual(
				{
					title: "Inspect Trace",
					annotationTitle: "Inspect Trace",
				},
			)

			// A session id left over from an earlier isolate is ignored, not rejected.
			const stale = await second.handler(
				new Request("https://api.example.com/mcp", {
					method: "POST",
					headers: headers({
						"mcp-session-id": "00000000-0000-4000-8000-000000000000",
						"mcp-protocol-version": "2025-06-18",
					}),
					body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/list" }),
				}),
				Context.empty(),
			)
			expect(stale.status).toBe(200)
			expect(await stale.text()).toContain("inspect_trace")
		} finally {
			await second.dispose()
		}
	})

	it("refuses an over-budget credential with 429 and Retry-After", async () => {
		const db = createTestDb(createdDbs)
		const base = Layer.mergeAll(
			db.layer,
			Env.layer.pipe(Layer.provide(testConfig())),
			EdgeCacheServiceLive,
		)
		const limitedKeys: string[] = []
		let executed = false
		const services = Layer.mergeAll(
			ApiKeysService.layer,
			ErrorActorsService.layer,
			AuthService.layer,
			makeMcpToolExecutorStubLayer(() => {
				executed = true
				return Effect.succeed({ content: [{ type: "text" as const, text: "ok" }] })
			}),
			makeRateLimiterStubLayer((key) => {
				limitedKeys.push(key)
				return Effect.succeed("limited" as const)
			}),
		).pipe(Layer.provideMerge(base))
		const orgId = Schema.decodeSync(OrgId)("org_test")
		const userId = Schema.decodeSync(UserId)("user_test")
		const key = await Effect.runPromise(
			Effect.gen(function* () {
				const apiKeys = yield* ApiKeysService
				return yield* apiKeys.create(orgId, userId, { name: "Rate limit test", kind: "mcp" })
			}).pipe(Effect.provide(services)),
		)
		const routes = McpLive.pipe(Layer.provideMerge(services))
		const { handler, dispose } = HttpRouter.toWebHandler(routes, { disableLogger: true })
		try {
			const response = await handler(
				new Request("https://api.example.com/mcp", {
					method: "POST",
					headers: {
						authorization: `Bearer ${key.secret}`,
						accept: "application/json, text/event-stream",
						"content-type": "application/json",
						host: "api.example.com",
						"x-forwarded-proto": "https",
					},
					body: JSON.stringify({
						jsonrpc: "2.0",
						id: 1,
						method: "initialize",
						params: {
							protocolVersion: "2025-06-18",
							capabilities: {},
							clientInfo: { name: "test", version: "1.0.0" },
						},
					}),
				}),
				Context.empty(),
			)
			const body = await readBody(response)
			expect({
				status: response.status,
				retryAfter: response.headers.get("retry-after"),
				error: body.error,
				executed,
			}).toEqual({ status: 429, retryAfter: "10", error: "rate_limited", executed: false })
			// Buckets are per internal key id, so a rolled key gets a fresh budget
			// and the raw secret never reaches the counter key.
			expect(limitedKeys).toEqual([`key:${key.id}`])
		} finally {
			await dispose()
		}
	})

	it("answers JSON-RPC when the request body cannot be read", async () => {
		// Regression: `Effect.orDie(request.text)` turned an unreadable body into a
		// defect, which escaped every boundary and left a bare 500 logged only as
		// alchemy's `HTTP handler failed`. In production the cause was workerd
		// refusing a body stream owned by another invocation ("Cannot perform I/O
		// on behalf of a different request") — ~10 MCP calls a day, each opaque to
		// the client. An unreadable body is a request we can still answer.
		const db = createTestDb(createdDbs)
		const base = Layer.mergeAll(
			db.layer,
			Env.layer.pipe(Layer.provide(testConfig())),
			EdgeCacheServiceLive,
		)
		const services = Layer.mergeAll(
			ApiKeysService.layer,
			ErrorActorsService.layer,
			AuthService.layer,
			makeMcpToolExecutorStubLayer(),
			makeRateLimiterStubLayer(),
		).pipe(Layer.provideMerge(base))
		const orgId = Schema.decodeSync(OrgId)("org_test")
		const userId = Schema.decodeSync(UserId)("user_test")
		const key = await Effect.runPromise(
			Effect.gen(function* () {
				const apiKeys = yield* ApiKeysService
				return yield* apiKeys.create(orgId, userId, { name: "Unreadable body test", kind: "mcp" })
			}).pipe(Effect.provide(services)),
		)
		const routes = McpLive.pipe(Layer.provideMerge(services))
		const { handler, dispose } = HttpRouter.toWebHandler(routes, { disableLogger: true })
		try {
			const response = await handler(
				new Request("https://api.example.com/mcp", {
					method: "POST",
					headers: {
						authorization: `Bearer ${key.secret}`,
						accept: "application/json, text/event-stream",
						"content-type": "application/json",
						host: "api.example.com",
						"x-forwarded-proto": "https",
					},
					body: new ReadableStream({
						start: (controller) =>
							controller.error(
								new Error("Cannot perform I/O on behalf of a different request"),
							),
					}),
					// @ts-expect-error -- undici requires this for a stream body; not in the DOM lib.
					duplex: "half",
				}),
				Context.empty(),
			)
			const body = await readBody(response)
			expect({ status: response.status, code: errorCode(body.error) }).toEqual({
				status: 200,
				code: -32700,
			})
		} finally {
			await dispose()
		}
	})

	it("advertises tools on a cold initialize and registers them for the first tools request", async () => {
		// Tools register before the first `tools/*` request, not on `initialize`: loading the
		// catalog was ~40% of a cold `initialize`. The server only reports `tools` once one is
		// registered, so the transport has to state it, or clients would never list them.
		const db = createTestDb(createdDbs)
		const base = Layer.mergeAll(
			db.layer,
			Env.layer.pipe(Layer.provide(testConfig())),
			EdgeCacheServiceLive,
		)
		const services = Layer.mergeAll(
			ApiKeysService.layer,
			ErrorActorsService.layer,
			AuthService.layer,
			makeMcpToolExecutorStubLayer(),
			makeRateLimiterStubLayer(),
		).pipe(Layer.provideMerge(base))
		const orgId = Schema.decodeSync(OrgId)("org_test")
		const userId = Schema.decodeSync(UserId)("user_test")
		const key = await Effect.runPromise(
			Effect.gen(function* () {
				const apiKeys = yield* ApiKeysService
				return yield* apiKeys.create(orgId, userId, { name: "Lazy tools test", kind: "mcp" })
			}).pipe(Effect.provide(services)),
		)
		const post = (body: unknown) =>
			new Request("https://api.example.com/mcp", {
				method: "POST",
				headers: {
					authorization: `Bearer ${key.secret}`,
					accept: "application/json, text/event-stream",
					"content-type": "application/json",
					host: "api.example.com",
					"x-forwarded-proto": "https",
					"mcp-protocol-version": "2025-06-18",
				},
				body: JSON.stringify(body),
			})
		const { handler, dispose } = HttpRouter.toWebHandler(McpLive.pipe(Layer.provideMerge(services)), {
			disableLogger: true,
		})
		try {
			const initialized = await handler(
				post({
					jsonrpc: "2.0",
					id: 1,
					method: "initialize",
					params: {
						protocolVersion: "2025-06-18",
						capabilities: {},
						clientInfo: { name: "test", version: "1.0.0" },
					},
				}),
				Context.empty(),
			)
			const result = (await readBody(initialized)).result
			expect({
				status: initialized.status,
				serverName: result?.serverInfo?.name,
				capabilities: result?.capabilities,
			}).toEqual({
				status: 200,
				serverName: "maple-observability",
				capabilities: expect.objectContaining({
					tools: { listChanged: true },
					prompts: { listChanged: true },
					resources: expect.any(Object),
				}),
			})

			const listed = await handler(
				post({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
				Context.empty(),
			)
			const tools: ReadonlyArray<{ readonly name: string }> =
				(await readBody(listed)).result?.tools ?? []
			expect({
				status: listed.status,
				hasInspectTrace: Arr.some(tools, (tool) => tool.name === "inspect_trace"),
			}).toEqual({
				status: 200,
				hasInspectTrace: true,
			})
			const uri = "ui://maple/investigate-v1.html"
			for (const name of [
				"inspect_trace",
				"query_data",
				"search_logs",
				"service_map",
				"get_dashboard",
				"preview_dashboard",
				"inspect_chart_data",
				"search_traces",
				"find_slow_traces",
			]) {
				expect(
					Option.getOrUndefined(Arr.findFirst(tools, (tool) => tool.name === name)),
				).toMatchObject({ _meta: { ui: { resourceUri: uri } } })
			}
			expect(
				Option.getOrUndefined(Arr.findFirst(tools, (tool) => tool.name === "list_services")),
			).not.toHaveProperty("_meta.ui")
			const resource = await handler(
				post({ jsonrpc: "2.0", id: 3, method: "resources/read", params: { uri } }),
				Context.empty(),
			)
			expect(await readBody(resource)).toMatchObject({
				result: {
					contents: [
						{
							uri,
							mimeType: "text/html;profile=mcp-app",
							text: expect.stringContaining("ui/initialize"),
						},
					],
				},
			})
		} finally {
			await dispose()
		}
	})
})

describe("MCP tools/list per credential", () => {
	it("hides from each credential the tools its key or permissions refuse, in the isolate that shows them to a full key", async () => {
		const db = createTestDb(createdDbs)
		const base = Layer.mergeAll(
			db.layer,
			Env.layer.pipe(Layer.provide(testConfig())),
			EdgeCacheServiceLive,
		)
		const services = Layer.mergeAll(
			ApiKeysService.layer,
			ErrorActorsService.layer,
			AuthService.layer,
			makeMcpToolExecutorStubLayer(),
			makeRateLimiterStubLayer(),
		).pipe(Layer.provideMerge(base))
		const orgId = Schema.decodeSync(OrgId)("org_test")
		const userId = Schema.decodeSync(UserId)("user_test")
		const [full, readOnly, analyst, member, telemetryOnly] = await Effect.runPromise(
			Effect.gen(function* () {
				const apiKeys = yield* ApiKeysService
				return [
					yield* apiKeys.create(orgId, userId, { name: "Full key", kind: "mcp" }),
					yield* apiKeys.create(orgId, userId, {
						name: "Read-only key",
						scopes: Arr.map(INVESTIGATION_READ_FAMILIES, (family) => `${family}:read`),
					}),
					// A key minted for a person acts with that person's org roles.
					yield* apiKeys.create(orgId, userId, {
						name: "Analyst's key",
						metadataJson: { source: "maple_cli", roles: ["org:analyst"], deviceName: "laptop" },
					}),
					yield* apiKeys.create(orgId, userId, {
						name: "Member's key",
						metadataJson: { source: "maple_cli", roles: ["org:member"], deviceName: "laptop" },
					}),
					// A custom role's permissions are pinned on the key as codes.
					yield* apiKeys.create(orgId, userId, {
						name: "Custom role's key",
						metadataJson: {
							source: "maple_cli",
							roles: ["org:custom"],
							permissions: [...Policy.encodePermissions(["telemetry:read"])],
							deviceName: "laptop",
						},
					}),
				] as const
			}).pipe(Effect.provide(services)),
		)
		const { handler, dispose } = HttpRouter.toWebHandler(McpLive.pipe(Layer.provideMerge(services)), {
			disableLogger: true,
		})
		const listFor = async (secret: string) => {
			const response = await handler(
				new Request("https://api.example.com/mcp", {
					method: "POST",
					headers: {
						authorization: `Bearer ${secret}`,
						accept: "application/json, text/event-stream",
						"content-type": "application/json",
						host: "api.example.com",
						"x-forwarded-proto": "https",
						"mcp-protocol-version": "2025-06-18",
					},
					body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
				}),
				Context.empty(),
			)
			const names = Arr.map((await readBody(response)).result?.tools ?? [], (tool) => tool.name)
			return {
				status: response.status,
				write: names.includes("create_alert_rule"),
				dashboard: names.includes("create_dashboard"),
				read: names.includes("inspect_trace"),
				feedback: names.includes("send_maple_feedback"),
				acknowledge: names.includes("acknowledge_alert_incident"),
				sql: names.includes("run_sql"),
			}
		}
		try {
			expect(await listFor(full.secret)).toEqual({
				status: 200,
				write: true,
				dashboard: true,
				read: true,
				feedback: true,
				acknowledge: true,
				sql: true,
			})
			expect(await listFor(readOnly.secret)).toEqual({
				status: 200,
				write: false,
				dashboard: false,
				read: true,
				feedback: true,
				acknowledge: false,
				sql: true,
			})
			// An analyst builds dashboards and operates nothing else.
			expect(await listFor(analyst.secret)).toEqual({
				status: 200,
				write: false,
				dashboard: true,
				read: true,
				feedback: true,
				acknowledge: false,
				sql: true,
			})
			// A member responds to incidents, and sets up no alerting.
			expect(await listFor(member.secret)).toEqual({
				status: 200,
				write: false,
				dashboard: true,
				read: true,
				feedback: true,
				acknowledge: true,
				sql: true,
			})
			// A custom role that only reads telemetry sees the read tools and changes nothing.
			expect(await listFor(telemetryOnly.secret)).toEqual({
				status: 200,
				write: false,
				dashboard: false,
				read: true,
				feedback: true,
				acknowledge: false,
				sql: false,
			})
		} finally {
			await dispose()
		}
	})
})

describe("MCP retired tool names", () => {
	it("run as the tool that replaced them, with what the old name stood for", async () => {
		const calls: Array<{ readonly name: string; readonly input: unknown }> = []
		const db = createTestDb(createdDbs)
		const base = Layer.mergeAll(
			db.layer,
			Env.layer.pipe(Layer.provide(testConfig())),
			EdgeCacheServiceLive,
		)
		const services = Layer.mergeAll(
			ApiKeysService.layer,
			ErrorActorsService.layer,
			AuthService.layer,
			makeMcpToolExecutorStubLayer((_tenant, name, input) =>
				Effect.sync(() => {
					calls.push({ name, input })
					return {
						content: [{ type: "text" as const, text: "ok" }],
						structuredContent: { action: "delete", result: { deleted: true } },
					}
				}),
			),
			makeRateLimiterStubLayer(),
		).pipe(Layer.provideMerge(base))
		const key = await Effect.runPromise(
			Effect.gen(function* () {
				const apiKeys = yield* ApiKeysService
				return yield* apiKeys.create(
					Schema.decodeSync(OrgId)("org_test"),
					Schema.decodeSync(UserId)("user_test"),
					{ name: "Retired names test", kind: "mcp" },
				)
			}).pipe(Effect.provide(services)),
		)
		const { handler, dispose } = HttpRouter.toWebHandler(McpLive.pipe(Layer.provideMerge(services)), {
			disableLogger: true,
		})
		const call = (id: number, name: string, args: Record<string, unknown>) =>
			handler(
				new Request("https://api.example.com/mcp", {
					method: "POST",
					headers: {
						authorization: `Bearer ${key.secret}`,
						accept: "application/json, text/event-stream",
						"content-type": "application/json",
						host: "api.example.com",
						"x-forwarded-proto": "https",
						"mcp-protocol-version": "2025-06-18",
					},
					body: JSON.stringify({
						jsonrpc: "2.0",
						id,
						method: "tools/call",
						params: { name, arguments: args },
					}),
				}),
				Context.empty(),
			)
		try {
			// A family's retired name is its action; a renamed tool keeps its arguments as sent.
			const retired = await call(1, "delete_slo", { slo: "Checkout", confirm: true })
			await call(2, "search_data_sources", { query: "payments" })
			const family = await call(3, "manage_slo", { action: "update", slo: "Checkout" })
			// A client holding the old tool list holds its output schema too: it gets that shape.
			expect((await readBody(retired)).result?.structuredContent).toEqual({ deleted: true })
			expect((await readBody(family)).result?.structuredContent).toEqual({
				action: "delete",
				result: { deleted: true },
			})
			expect(calls).toEqual([
				{ name: "manage_slo", input: { slo: "Checkout", confirm: true, action: "delete" } },
				{ name: "list_data_sources", input: { query: "payments" } },
				{ name: "manage_slo", input: { action: "update", slo: "Checkout" } },
			])
		} finally {
			await dispose()
		}
	})
})

describe("MCP data sources per org", () => {
	it("lists the data source tools and names them in the instructions only for an org with data sources", async () => {
		const db = createTestDb(createdDbs)
		const base = Layer.mergeAll(
			db.layer,
			Env.layer.pipe(Layer.provide(testConfig())),
			EdgeCacheServiceLive,
		)
		const services = Layer.mergeAll(
			ApiKeysService.layer,
			ErrorActorsService.layer,
			AuthService.layer,
			makeMcpToolExecutorStubLayer(),
			makeRateLimiterStubLayer(),
		).pipe(Layer.provideMerge(base))
		const key = await Effect.runPromise(
			Effect.gen(function* () {
				const apiKeys = yield* ApiKeysService
				return yield* apiKeys.create(
					Schema.decodeSync(OrgId)("org_test"),
					Schema.decodeSync(UserId)("user_test"),
					{ name: "Data sources test", kind: "mcp" },
				)
			}).pipe(Effect.provide(services)),
		)
		const seenBy = async (flags: Layer.Layer<OrganizationFeatureFlagsService>) => {
			const { handler, dispose } = HttpRouter.toWebHandler(
				mcpLiveWithFeatureFlags(flags).pipe(Layer.provideMerge(services)),
				{ disableLogger: true },
			)
			const post = (body: unknown) =>
				handler(
					new Request("https://api.example.com/mcp", {
						method: "POST",
						headers: {
							authorization: `Bearer ${key.secret}`,
							accept: "application/json, text/event-stream",
							"content-type": "application/json",
							host: "api.example.com",
							"x-forwarded-proto": "https",
							"mcp-protocol-version": "2025-06-18",
						},
						body: JSON.stringify(body),
					}),
					Context.empty(),
				)
			try {
				const initialized = await readBody(
					await post({
						jsonrpc: "2.0",
						id: 1,
						method: "initialize",
						params: {
							protocolVersion: "2025-06-18",
							capabilities: {},
							clientInfo: { name: "test", version: "1.0.0" },
						},
					}),
				)
				const listed = await readBody(await post({ jsonrpc: "2.0", id: 2, method: "tools/list" }))
				const names = Arr.map(listed.result?.tools ?? [], (tool) => tool.name)
				return {
					instructed: Str.includes("list_data_sources")(initialized.result?.instructions ?? ""),
					listed: Arr.filter(names, (name) => Str.includes("data_source")(name)),
					otherTools: names.includes("inspect_trace"),
				}
			} finally {
				await dispose()
			}
		}
		const fixed = OrganizationFeatureFlagsService.fixed
		expect(await seenBy(fixed(ENABLED_ORGANIZATION_FEATURE_FLAGS))).toEqual({
			instructed: true,
			listed: ["list_data_sources", "query_data_source"],
			otherTools: true,
		})
		expect(await seenBy(fixed(DISABLED_ORGANIZATION_FEATURE_FLAGS))).toEqual({
			instructed: false,
			listed: [],
			otherTools: true,
		})
		// Flags that cannot be read hide nothing, since the session would never see the tools again;
		// the instructions stay silent, and the tools themselves still refuse an org without them.
		expect(await seenBy(OrganizationFeatureFlagsService.unreadable)).toEqual({
			instructed: false,
			listed: ["list_data_sources", "query_data_source"],
			otherTools: true,
		})
	})
})

const ToolCallBody = Schema.Struct({
	id: Schema.Number,
	result: Schema.optionalKey(
		Schema.Struct({
			isError: Schema.optionalKey(Schema.Boolean),
			content: Schema.optionalKey(Schema.Array(Schema.Struct({ text: Schema.String }))),
		}),
	),
})

describe("MCP tool call deadline", () => {
	const setup = async (execute: McpToolExecutorApi["execute"]) => {
		const db = createTestDb(createdDbs)
		const base = Layer.mergeAll(
			db.layer,
			Env.layer.pipe(Layer.provide(testConfig())),
			EdgeCacheServiceLive,
		)
		const services = Layer.mergeAll(
			ApiKeysService.layer,
			ErrorActorsService.layer,
			AuthService.layer,
			makeMcpToolExecutorStubLayer(execute),
			makeRateLimiterStubLayer(),
			Layer.succeed(McpToolCallDeadline, {
				deadline: Duration.millis(100),
				interruptGrace: Duration.millis(50),
			}),
		).pipe(Layer.provideMerge(base))
		const key = await Effect.runPromise(
			Effect.gen(function* () {
				const apiKeys = yield* ApiKeysService
				return yield* apiKeys.create(
					Schema.decodeSync(OrgId)("org_test"),
					Schema.decodeSync(UserId)("user_test"),
					{ name: "Deadline test", kind: "mcp" },
				)
			}).pipe(Effect.provide(services)),
		)
		const web = HttpRouter.toWebHandler(McpLive.pipe(Layer.provideMerge(services)), {
			disableLogger: true,
		})
		const call = (id: number, name: string) =>
			web.handler(
				new Request("https://api.example.com/mcp", {
					method: "POST",
					headers: {
						authorization: `Bearer ${key.secret}`,
						accept: "application/json, text/event-stream",
						"content-type": "application/json",
						host: "api.example.com",
						"x-forwarded-proto": "https",
						"mcp-protocol-version": "2025-06-18",
					},
					body: JSON.stringify({
						jsonrpc: "2.0",
						id,
						method: "tools/call",
						params: { name, arguments: {} },
					}),
				}),
				Context.empty(),
			)
		return { call, dispose: web.dispose }
	}

	it("answers a call that outlives the deadline with a budget error and stops the tool", async () => {
		// Regression: a call that never finished sent nothing until the client's own 300 s idle
		// timer gave up, so the agent saw a dead connection instead of a reason to narrow the query.
		let interrupted = false
		const { call, dispose } = await setup(() =>
			Effect.never.pipe(
				Effect.onInterrupt(() =>
					Effect.sync(() => {
						interrupted = true
					}),
				),
			),
		)
		try {
			const response = await call(7, "run_sql")
			const body = Schema.decodeUnknownSync(ToolCallBody)(await response.json())
			expect({
				status: response.status,
				id: body.id,
				isError: body.result?.isError,
				text: body.result?.content?.[0]?.text,
				interrupted,
			}).toEqual({
				status: 200,
				id: 7,
				isError: true,
				text: expect.stringMatching(
					/^Query too expensive: run_sql ran past the server's 0\.1s deadline/,
				),
				interrupted: true,
			})
		} finally {
			await dispose()
		}
	})

	it("answers on time even when the tool ignores its interrupt", async () => {
		const { call, dispose } = await setup(() =>
			Effect.uninterruptible(Effect.sleep("2 seconds")).pipe(
				Effect.as({ content: [{ type: "text" as const, text: "late" }] }),
			),
		)
		try {
			const started = performance.now()
			const response = await call(9, "query_data")
			const body = Schema.decodeUnknownSync(ToolCallBody)(await response.json())
			expect({
				id: body.id,
				isError: body.result?.isError,
				answeredBeforeTool: performance.now() - started < 1500,
			}).toEqual({ id: 9, isError: true, answeredBeforeTool: true })
		} finally {
			await dispose()
		}
	})

	it("leaves a call that finishes in time untouched", async () => {
		const { call, dispose } = await setup(() =>
			Effect.succeed({ content: [{ type: "text" as const, text: "fast" }] }),
		)
		try {
			const response = await call(8, "list_services")
			const body = Schema.decodeUnknownSync(ToolCallBody)(await response.json())
			expect({
				id: body.id,
				isError: body.result?.isError,
				text: body.result?.content?.[0]?.text,
			}).toEqual({
				id: 8,
				isError: undefined,
				text: "fast",
			})
		} finally {
			await dispose()
		}
	})
})

describe("MCP server spans", () => {
	it("follow the OpenTelemetry MCP conventions", async () => {
		const spans: Array<Tracer.NativeSpan> = []
		const tracer = Tracer.make({
			span(options) {
				const span = new Tracer.NativeSpan(options)
				spans.push(span)
				return span
			},
		})
		const db = createTestDb(createdDbs)
		const base = Layer.mergeAll(
			db.layer,
			Env.layer.pipe(Layer.provide(testConfig())),
			EdgeCacheServiceLive,
		)
		const services = Layer.mergeAll(
			ApiKeysService.layer,
			ErrorActorsService.layer,
			AuthService.layer,
			// The tool fails the way a tool does: a result with `isError`, not a JSON-RPC error.
			makeMcpToolExecutorStubLayer(() =>
				Effect.succeed({
					isError: true,
					content: [{ type: "text" as const, text: "Invalid input (`trace_id`): bad input" }],
					failureCategory: "invalid_input",
				}),
			),
			makeRateLimiterStubLayer(),
		).pipe(Layer.provideMerge(base))
		const orgId = Schema.decodeSync(OrgId)("org_test")
		const userId = Schema.decodeSync(UserId)("user_test")
		const key = await Effect.runPromise(
			Effect.gen(function* () {
				const apiKeys = yield* ApiKeysService
				return yield* apiKeys.create(orgId, userId, { name: "Span conventions test", kind: "mcp" })
			}).pipe(Effect.provide(services)),
		)
		const routes = McpLive.pipe(Layer.provideMerge(services))
		const { handler, dispose } = HttpRouter.toWebHandler(routes, { disableLogger: true })
		const post = (body: unknown) =>
			handler(
				new Request("https://api.example.com/mcp", {
					method: "POST",
					headers: {
						authorization: `Bearer ${key.secret}`,
						accept: "application/json, text/event-stream",
						"content-type": "application/json",
						host: "api.example.com",
						"x-forwarded-proto": "https",
						"user-agent": "claude-code/2.1.312 (cli)",
					},
					body: JSON.stringify(body),
				}),
				Context.make(Tracer.Tracer, tracer),
			)
		const callerTrace = "4bf92f3577b34da6a3ce929d0e0e4736"
		const callerSpan = "00f067aa0ba902b7"
		try {
			await post({
				jsonrpc: "2.0",
				id: 1,
				method: "initialize",
				params: {
					protocolVersion: "2025-06-18",
					capabilities: {},
					clientInfo: { name: "claude-code", version: "2.1.312" },
				},
			})
			const called = await post({
				jsonrpc: "2.0",
				id: 2,
				method: "tools/call",
				// An unsampled caller: Maple still records its own server.
				params: {
					name: "inspect_trace",
					arguments: {},
					_meta: { traceparent: `00-${callerTrace}-${callerSpan}-00` },
				},
			})
			expect(called.status).toBe(200)
		} finally {
			await dispose()
		}

		const server = Arr.filter(
			spans,
			(span) => span.kind === "server" && span.sampled && span.attributes.has("mcp.method.name"),
		)
		expect(
			Arr.map(server, (span) => ({
				name: span.name,
				sampled: span.sampled,
				method: span.attributes.get("mcp.method.name"),
				client: span.attributes.get("maple.mcp.client.name"),
				tool: span.attributes.get("gen_ai.tool.name"),
				operation: span.attributes.get("gen_ai.operation.name"),
				errorType: span.attributes.get("error.type"),
				errorMessage: span.attributes.get("error.message"),
				errorCategory: span.attributes.get("maple.mcp.error.category"),
				requestId: span.attributes.get("jsonrpc.request.id"),
				userAgent: span.attributes.get("user_agent.original"),
				user: span.attributes.get("user.id"),
			})),
		).toEqual([
			{
				name: "initialize",
				sampled: true,
				method: "initialize",
				client: "claude-code",
				tool: undefined,
				operation: undefined,
				errorType: undefined,
				errorMessage: undefined,
				errorCategory: undefined,
				requestId: "1",
				userAgent: "claude-code/2.1.312 (cli)",
				user: "user_test",
			},
			{
				name: "tools/call inspect_trace",
				sampled: true,
				method: "tools/call",
				client: undefined,
				tool: "inspect_trace",
				operation: "execute_tool",
				errorType: "tool_error",
				// Why it failed rides on the span, so the hub can group failures by cause.
				errorMessage: "Invalid input (`trace_id`): bad input",
				errorCategory: "invalid_input",
				requestId: "2",
				userAgent: "claude-code/2.1.312 (cli)",
				user: "user_test",
			},
		])

		// The handshake the transport synthesises for the tool call is not recorded.
		const handshakes = Arr.filter(
			spans,
			(span) => span.attributes.get("jsonrpc.request.id") === "__maple/mcp/synthetic-initialize",
		)
		expect(Arr.map(handshakes, (span) => span.sampled)).toEqual([false])

		// The caller's span is the parent; the HTTP request's span is only a link.
		const toolCall = server[1]
		const parent = toolCall === undefined ? Option.none() : toolCall.parent
		expect(Option.map(parent, (span) => ({ traceId: span.traceId, spanId: span.spanId }))).toEqual(
			Option.some({ traceId: callerTrace, spanId: callerSpan }),
		)
		expect(Arr.map(toolCall?.links ?? [], (link) => link.span._tag === "Span" && link.span.name)).toEqual(
			["POST"],
		)
		// Without a caller span the HTTP span is the parent, and not linked a second time.
		const initialize = server[0]
		expect(initialize?.links).toEqual([])
	})

	it("propagates a namespace-scoped API key's namespaces and CurrentDataScope into MCP tool calls", async () => {
		const db = createTestDb(createdDbs)
		const base = Layer.mergeAll(
			db.layer,
			Env.layer.pipe(Layer.provide(testConfig())),
			EdgeCacheServiceLive,
		)
		let seenTenantNamespaces: ReadonlyArray<string> | undefined
		let seenRequestScope: Policy.DataScope | undefined
		let seenEffectiveScope: Policy.DataScope | undefined
		const services = Layer.mergeAll(
			ApiKeysService.layer,
			ErrorActorsService.layer,
			AuthService.layer,
			makeMcpToolExecutorStubLayer((tenant) =>
				Effect.gen(function* () {
					seenTenantNamespaces = tenant.namespaces
					seenRequestScope = yield* CurrentDataScope
					seenEffectiveScope = yield* effectiveDataScope(tenant)
					return { content: [{ type: "text" as const, text: "ok" }] }
				}),
			),
			makeRateLimiterStubLayer(),
		).pipe(Layer.provideMerge(base))

		const orgId = Schema.decodeSync(OrgId)("org_test")
		const userId = Schema.decodeSync(UserId)("user_test")
		const key = await Effect.runPromise(
			Effect.gen(function* () {
				const apiKeys = yield* ApiKeysService
				return yield* apiKeys.create(orgId, userId, {
					name: "Namespace-scoped MCP key",
					kind: "mcp",
					metadataJson: {
						source: "maple_mcp",
						roles: ["org:custom"],
						permissions: Policy.encodePermissions([Policy.SCOPED_READ]),
						namespaces: ["checkout", "payments"],
					},
				})
			}).pipe(Effect.provide(services)),
		)
		const routes = McpLive.pipe(Layer.provideMerge(services))
		const { handler, dispose } = HttpRouter.toWebHandler(routes, { disableLogger: true })
		try {
			const response = await handler(
				new Request("https://api.example.com/mcp", {
					method: "POST",
					headers: {
						authorization: `Bearer ${key.secret}`,
						accept: "application/json, text/event-stream",
						"content-type": "application/json",
						host: "api.example.com",
						"x-forwarded-proto": "https",
					},
					body: JSON.stringify({
						jsonrpc: "2.0",
						id: 1,
						method: "tools/call",
						params: { name: "send_maple_feedback", arguments: {} },
					}),
				}),
				Context.empty(),
			)
			expect(response.status).toBe(200)
			expect(seenTenantNamespaces).toEqual(["checkout", "payments"])
			expect(seenRequestScope).toEqual({ _tag: "Namespaces", namespaces: ["checkout", "payments"] })
			expect(seenEffectiveScope).toEqual({ _tag: "Namespaces", namespaces: ["checkout", "payments"] })
		} finally {
			await dispose()
		}
	})
})
