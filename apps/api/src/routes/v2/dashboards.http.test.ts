import { describe, expect, it } from "@effect/vitest"
import { vi } from "vitest"
import {
	DateTime,
	ConfigProvider,
	Context,
	Effect,
	Layer,
	ManagedRuntime,
	Option,
	Ref,
	Schema,
	Array as Arr,
	Record as Rec,
	String as Str,
} from "effect"
import { HttpRouter, HttpServer } from "effect/http"
import { HttpApi, HttpApiBuilder } from "effect/http-api"
import {
	DashboardNotFoundError,
	DashboardPersistenceError,
	OrgId,
	RoleName,
	UserId,
} from "@maple/domain/http"
import { AlertRuleId } from "@maple/primitives"
import * as Policy from "@maple/domain/policy"
import { alertChartId, alertSeriesChartId } from "@maple/backend-platform/signed-ids"
import { DashboardPublicId, DashboardTemplatePublicId, MapleApiV2 } from "@maple/domain/http/v2"
import { EnvTestLive } from "@maple/backend-testing/env-test-support"
import { useFreshTestDb, executeSql, queryFirstRow } from "@maple/backend-testing/test-pglite"
import { ApiKeysService } from "@maple/backend-core/org/ApiKeysService"
import { AuthService } from "@maple/backend-core/auth/AuthService"
import { DashboardPersistenceService } from "@maple/backend-observability/dashboards/DashboardPersistenceService"
import { SharedDashboardService } from "@maple/backend-observability/dashboards/SharedDashboardService"
import { ApiAuthorizationV2Live } from "@maple/backend-core/auth/ApiAuthorizationV2Live"
import { AuditLogService } from "@maple/backend-core/audit/AuditLogService"
import { V2TransportErrorBoundaryLive } from "./error-envelope"
import {
	ApiV2RateLimiterAllowAllLayer,
	TelemetryServiceStubsLayer,
	WarehouseServiceStubLayer,
} from "./v2-test-support"
import { DashboardWidgetDataService } from "@maple/backend-observability/dashboards/DashboardWidgetDataService"
import { PromqlQueryService } from "@maple/backend-core/promql/PromqlQueryService"
import { HttpV2DashboardsLive } from "./dashboards.http"
import { HttpV2SharePublicLive } from "./share.http"
import { OrganizationService } from "@maple/backend-core/org/OrganizationService"
import { nodeExporterDashboard } from "@maple/backend-observability/dashboards/grafana-dashboard-import.fixtures"
import { ShareRateLimiter } from "@maple/backend-core/auth/ShareRateLimiter"

const freshDb = useFreshTestDb()
const encodeDashboardPublicId = Schema.encodeUnknownSync(DashboardPublicId)
const USER_OTHER = Schema.decodeSync(UserId)("user_other_org")

const testConfig = () =>
	ConfigProvider.layer(
		ConfigProvider.fromUnknown({
			PORT: "3478",
			MCP_PORT: "3479",
			TINYBIRD_HOST: "https://api.tinybird.co",
			TINYBIRD_TOKEN: "test-token",
			MAPLE_AUTH_MODE: "self_hosted",
			MAPLE_ROOT_PASSWORD: "test-root-password",
			MAPLE_DEFAULT_ORG_ID: "default",
			MAPLE_INGEST_KEY_ENCRYPTION_KEY: Buffer.alloc(32, 1).toString("base64"),
			MAPLE_INGEST_KEY_LOOKUP_HMAC_KEY: "maple-test-lookup-secret",
			MAPLE_SHARE_TOKEN_HMAC_KEY: "maple-test-share-secret",
			INTERNAL_SERVICE_TOKEN: "test-internal-token",
		}),
	)

type Harness = ReturnType<typeof makeHarness>

/** How the next `DashboardPersistenceService.get` should fail, if at all. */
type DashboardGetFailure = "missing" | "unavailable"

/**
 * The share group over a widget-data fake that echoes the variables it was handed, so a test can
 * see which ones a share let through, and an empty organization directory: the self-hosted shape,
 * whose preview card carries no byline.
 */
const SharePublicLive = HttpV2SharePublicLive.pipe(
	Layer.provide(
		Layer.succeed(DashboardWidgetDataService, {
			variableOptions: () => Effect.succeed({}),
			resolve: () => Effect.die("share widget data is not exercised by this harness"),
			resolveBatch: (_orgId, document) =>
				Effect.succeed({
					results: [],
					variables: Rec.fromEntries(
						Arr.map(document.variables ?? [], (variable) => [variable.name, ""]),
					),
				}),
		}),
	),
	Layer.provide(
		Layer.succeed(OrganizationService, {
			retrieve: (orgId) =>
				Effect.succeed({ id: orgId, name: null, slug: null, imageUrl: null, createdAtMs: null }),
			create: () => Effect.die("organization creation is not exercised by this harness"),
			chooseRegion: () => Effect.die("organization regions are not exercised by this harness"),
		}),
	),
	Layer.provide(Layer.succeed(ShareRateLimiter, { check: () => Effect.succeed("allowed" as const) })),
)

/** `viewer` stands in for a signed-in Clerk session holding those permissions; a self-hosted one holds all. */
const makeHarness = (viewer?: Policy.Grants) => {
	const testDb = freshDb()
	const envLive = EnvTestLive.pipe(Layer.provideMerge(testConfig()))
	// Passthrough unless a test arms a failure: the real store cannot fail a read
	// on demand, nor keep a share live once its dashboard row is gone.
	const dashboardGetFailure = Ref.makeUnsafe(Option.none<DashboardGetFailure>())
	const persistenceLive = Layer.effect(
		DashboardPersistenceService,
		Effect.gen(function* () {
			const live = yield* DashboardPersistenceService
			return {
				...live,
				get: (orgId: OrgId, dashboardId: Parameters<typeof live.get>[1]) =>
					Ref.get(dashboardGetFailure).pipe(
						Effect.flatMap(
							Option.match({
								onNone: () => live.get(orgId, dashboardId),
								onSome: (failure) =>
									failure === "missing"
										? Effect.fail(
												new DashboardNotFoundError({
													dashboardId,
													message: "Dashboard not found",
												}),
											)
										: Effect.fail(
												new DashboardPersistenceError({
													message: "connection reset",
												}),
											),
							}),
						),
					),
			}
		}),
	).pipe(Layer.provide(DashboardPersistenceService.layer))
	const authLive =
		viewer === undefined
			? AuthService.layer
			: Layer.effect(
					AuthService,
					Effect.gen(function* () {
						const live = yield* AuthService
						return {
							...live,
							resolveTenant: () =>
								Effect.succeed({
									orgId: Schema.decodeSync(OrgId)("org_dashboard_e2e"),
									userId: Schema.decodeSync(UserId)("user_dashboard_viewer"),
									roles: [Schema.decodeSync(RoleName)("org:custom")],
									permissions: viewer,
									authMode: "clerk" as const,
								}),
						}
					}),
				).pipe(Layer.provide(AuthService.layer))
	const servicesLive = Layer.mergeAll(
		ApiKeysService.layer,
		authLive,
		persistenceLive,
		SharedDashboardService.layer,
	).pipe(Layer.provideMerge(Layer.mergeAll(envLive, testDb.layer)))

	const routes = HttpApiBuilder.layer(
		HttpApi.make("MapleApiV2").add(MapleApiV2.groups.dashboards, MapleApiV2.groups.sharePublic),
	).pipe(
		Layer.provide(
			Layer.mergeAll(
				// Real widget evaluation over the inert warehouse and query engine below.
				HttpV2DashboardsLive.pipe(
					Layer.provide(
						Layer.effect(DashboardWidgetDataService, DashboardWidgetDataService.make).pipe(
							// Over the inert warehouse below, not the real one `PromqlQueryService.layer` brings.
							Layer.provide(Layer.effect(PromqlQueryService, PromqlQueryService.make)),
						),
					),
				),
				SharePublicLive,
			),
		),
		Layer.provide(Layer.merge(WarehouseServiceStubLayer, TelemetryServiceStubsLayer)),
		Layer.provide(V2TransportErrorBoundaryLive),
		Layer.provideMerge(ApiAuthorizationV2Live),
		Layer.provideMerge(AuditLogService.layerMemory),
		Layer.provideMerge(ApiV2RateLimiterAllowAllLayer),
		Layer.provideMerge(servicesLive),
	)
	const { handler, dispose: disposeHandler } = HttpRouter.toWebHandler(
		routes.pipe(Layer.provide(HttpServer.layerServices)),
		{
			disableLogger: true,
		},
	)
	const runtime = ManagedRuntime.make(servicesLive)
	const ORG = Schema.decodeSync(OrgId)("org_dashboard_e2e")
	const USER = Schema.decodeSync(UserId)("user_dashboard_e2e")

	// `roles` makes it a key minted for a person, which acts with that person's org roles; `permissions`
	// is what an `org:custom` person holds.
	const bootstrapKey = (
		scopes?: ReadonlyArray<string>,
		roles?: ReadonlyArray<string>,
		permissions?: Policy.Grants,
	) =>
		runtime.runPromise(
			Effect.gen(function* () {
				const service = yield* ApiKeysService
				return yield* service.create(ORG, USER, {
					name: "dashboard-test",
					...Option.match(Option.fromUndefinedOr(scopes), {
						onNone: () => undefined,
						onSome: (scopes) => ({ scopes }),
					}),
					...Option.match(Option.fromUndefinedOr(roles), {
						onNone: () => undefined,
						onSome: (roles) => ({
							metadataJson: {
								source: "maple_cli",
								roles,
								deviceName: "laptop",
								...Option.match(Option.fromUndefinedOr(permissions), {
									onNone: () => undefined,
									onSome: (permissions) => ({
										permissions: Policy.encodePermissions(permissions),
									}),
								}),
							},
						}),
					}),
				})
			}),
		)

	// A self-hosted root session: a dashboard user, which carries no scopes.
	const bootstrapSession = () =>
		runtime.runPromise(
			Effect.gen(function* () {
				const auth = yield* AuthService
				return (yield* auth.loginSelfHosted("test-root-password")).token
			}),
		)

	// `token` is optional so the same helper can call the share group, which is
	// the one v2 surface a caller reaches with no credential at all.
	const request = async (method: string, path: string, token?: string, body?: unknown) => {
		const response = await handler(
			new Request(`http://maple.test${path}`, {
				method,
				headers: {
					...Option.match(Option.fromUndefinedOr(token), {
						onNone: () => undefined,
						onSome: (token) => ({ authorization: `Bearer ${token}` }),
					}),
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

	return {
		bootstrapKey,
		bootstrapSession,
		request,
		testDb,
		runtime,
		ORG,
		failDashboardGet: (failure: DashboardGetFailure) =>
			Effect.runSync(Ref.set(dashboardGetFailure, Option.some(failure))),
		dispose: async () => {
			await disposeHandler()
			await runtime.dispose()
		},
	}
}

describe("v2 dashboards over HTTP", () => {
	it("supports headless CRUD and version restore with v2 wire conventions", async () => {
		const harness = makeHarness()
		const key = await harness.bootstrapKey(["dashboards:write"])

		const created = await harness.request("POST", "/v2/dashboards", key.secret, {
			name: "Operations",
			description: "Production overview",
			tags: ["production"],
			time_range: { type: "relative", value: "12h" },
			widgets: [],
			variables: [],
		})
		expect(created.status).toBe(200)
		expect(created.body.object).toBe("dashboard")
		expect(created.body.id).toMatch(/^dash_/)
		expect(created.body.time_range).toEqual({ type: "relative", value: "12h" })
		expect(created.body.txid).toMatch(/^\d+$/)
		expect("timeRange" in created.body).toBe(false)

		const id: string = created.body.id
		const listed = await harness.request("GET", "/v2/dashboards?limit=1", key.secret)
		expect(listed.status).toBe(200)
		expect(listed.body).toMatchObject({ object: "list", has_more: false, next_cursor: null })
		expect(listed.body.data[0].id).toBe(id)
		expect("txid" in listed.body.data[0]).toBe(false)

		const retrieved = await harness.request("GET", `/v2/dashboards/${id}`, key.secret)
		expect(retrieved.status).toBe(200)
		expect(retrieved.body.description).toBe("Production overview")

		const updated = await harness.request("PATCH", `/v2/dashboards/${id}`, key.secret, {
			name: "Operations v2",
			description: null,
			time_range: {
				type: "absolute",
				start_time: "2026-07-15T00:00:00.000Z",
				end_time: "2026-07-16T00:00:00.000Z",
			},
		})
		expect(updated.status).toBe(200)
		expect(updated.body.name).toBe("Operations v2")
		expect(updated.body.description).toBeNull()
		expect(updated.body.time_range.start_time).toBe("2026-07-15T00:00:00.000Z")
		expect(updated.body.txid).toMatch(/^\d+$/)

		const versions = await harness.request("GET", `/v2/dashboards/${id}/versions?limit=100`, key.secret)
		expect(versions.status).toBe(200)
		expect(versions.body.object).toBe("list")
		expect(versions.body.data.length).toBeGreaterThanOrEqual(2)
		expect(versions.body.data[0].id).toMatch(/^dbv_/)
		expect(versions.body.data[0].dashboard_id).toBe(id)

		const oldest = versions.body.data.at(-1)
		const detail = await harness.request("GET", `/v2/dashboards/${id}/versions/${oldest.id}`, key.secret)
		expect(detail.status).toBe(200)
		expect(detail.body.snapshot.object).toBe("dashboard")
		expect(detail.body.snapshot.name).toBe("Operations")
		// The CAS counter belongs to the live row, never to a history snapshot.
		expect("version" in detail.body.snapshot).toBe(false)

		const restored = await harness.request(
			"POST",
			`/v2/dashboards/${id}/versions/${oldest.id}/restore`,
			key.secret,
		)
		expect(restored.status).toBe(200)
		expect(restored.body.name).toBe("Operations")
		expect(restored.body.txid).toMatch(/^\d+$/)

		const deleted = await harness.request("DELETE", `/v2/dashboards/${id}`, key.secret)
		expect(deleted.status).toBe(200)
		expect(deleted.body).toMatchObject({ id, object: "dashboard", deleted: true })
		expect(deleted.body.txid).toMatch(/^\d+$/)

		const missing = await harness.request("GET", `/v2/dashboards/${id}`, key.secret)
		expect(missing.status).toBe(404)
		expect(missing.body.error).toMatchObject({
			type: "not_found_error",
			code: "dashboard_not_found",
		})
		await harness.dispose()
	})

	it("imports a Grafana dashboard with its sections, PromQL widgets, warnings and stats", async () => {
		const harness = makeHarness()
		const key = await harness.bootstrapKey(["dashboards:write"])

		const imported = await harness.request("POST", "/v2/dashboards/import/grafana", key.secret, {
			dashboard: { dashboard: nodeExporterDashboard, meta: {} },
		})
		expect(imported.status).toBe(200)
		expect(imported.body.object).toBe("dashboard_import")
		expect(imported.body.stats).toEqual({ panels: 7, converted: 7, placeholders: 0 })
		expect(imported.body.warnings).toContain(
			'Interval variable "resolution" was not imported; its references now use $__interval in PromQL and $__interval_s (seconds) in ClickHouse SQL.',
		)
		expect(imported.body.dashboard.txid).toMatch(/^\d+$/)

		const stored = await harness.request(
			"GET",
			`/v2/dashboards/${imported.body.dashboard.id}`,
			key.secret,
		)
		expect(stored.body.name).toBe("Node overview")
		expect(stored.body.sections).toHaveLength(2)
		const cpu = stored.body.widgets.find(
			(widget: { display: { title: string } }) => widget.display.title === "CPU basic",
		)
		expect(cpu.data_source).toMatchObject({ kind: "promql", legend_format: "{{mode}}" })

		const refused = await harness.request("POST", "/v2/dashboards/import/grafana", key.secret, {
			dashboard: { kind: "Dashboard", spec: {} },
		})
		expect(refused.status).toBe(400)
		await harness.dispose()
	})

	it("keeps a Grafana import's report across edits until a PATCH dismisses it", async () => {
		const harness = makeHarness()
		const key = await harness.bootstrapKey(["dashboards:write"])
		const imported = await harness.request("POST", "/v2/dashboards/import/grafana", key.secret, {
			dashboard: nodeExporterDashboard,
		})
		const path = `/v2/dashboards/${imported.body.dashboard.id}`
		const report = { source: "grafana", items: imported.body.warnings }
		expect((await harness.request("GET", path, key.secret)).body.import_report).toEqual(report)

		const renamed = await harness.request("PATCH", path, key.secret, { name: "Renamed" })
		expect(renamed.status).toBe(200)
		expect((await harness.request("GET", path, key.secret)).body.import_report).toEqual(report)

		const dismissed = await harness.request("PATCH", path, key.secret, { import_report: null })
		expect(dismissed.status).toBe(200)
		const after = await harness.request("GET", path, key.secret)
		expect(after.body.import_report).toBeUndefined()
		expect(after.body.name).toBe("Renamed")
		await harness.dispose()
	})

	it("rejects stale dashboard versions without overwriting the first edit and permits blind writes", async () => {
		const harness = makeHarness()
		const key = await harness.bootstrapKey(["dashboards:write"])
		const created = await harness.request("POST", "/v2/dashboards", key.secret, {
			name: "v1",
			widgets: [],
		})
		expect(created.body.version).toBe(1)
		const path = `/v2/dashboards/${created.body.id}`

		const retrieved = await harness.request("GET", path, key.secret)
		const listed = await harness.request("GET", "/v2/dashboards", key.secret)
		expect(retrieved.body.version).toBe(created.body.version)
		expect(listed.body.data[0].version).toBe(retrieved.body.version)

		const saved = await harness.request("PATCH", path, key.secret, {
			name: "edited",
			expected_version: retrieved.body.version,
		})
		expect(saved.status).toBe(200)
		expect(saved.body.version).toBe(retrieved.body.version + 1)
		expect((await harness.request("GET", path, key.secret)).body.version).toBe(saved.body.version)

		const resent = await harness.request("PATCH", path, key.secret, {
			name: "stale",
			expected_version: retrieved.body.version,
		})
		expect(resent.status).toBe(409)
		expect(resent.body.error.code).toBe("dashboard_concurrent_update")
		expect((await harness.request("GET", path, key.secret)).body.name).toBe("edited")

		const blind = await harness.request("PATCH", path, key.secret, { name: "third" })
		expect(blind.status).toBe(200)
		expect((await harness.request("GET", path, key.secret)).body.name).toBe("third")
		await harness.dispose()
	})

	it("pages the list newest first through an opaque cursor", async () => {
		const harness = makeHarness()
		const key = await harness.bootstrapKey(["dashboards:write"])
		const names = ["a", "b", "c"]
		for (const name of names) {
			expect(
				(await harness.request("POST", "/v2/dashboards", key.secret, { name, widgets: [] })).status,
			).toBe(200)
		}

		const first = await harness.request("GET", "/v2/dashboards?limit=2", key.secret)
		expect(first.body).toMatchObject({ object: "list", has_more: true })
		const second = await harness.request(
			"GET",
			`/v2/dashboards?limit=2&cursor=${encodeURIComponent(first.body.next_cursor)}`,
			key.secret,
		)
		expect(second.body).toMatchObject({ has_more: false, next_cursor: null })
		const seen = Arr.map(
			[...first.body.data, ...second.body.data],
			(dashboard: { name: string }) => dashboard.name,
		)
		expect([...seen].sort()).toEqual(names)

		// A foreign scheme, an id that is not base64url, and a timestamp past the safe range.
		const tampered = [
			"off_2",
			"dsh_1_A",
			`dsh_${Str.repeat(16)("z")}_${Str.split("_")(first.body.next_cursor)[2]}`,
		]
		for (const cursor of tampered) {
			const invalid = await harness.request(
				"GET",
				`/v2/dashboards?cursor=${encodeURIComponent(cursor)}`,
				key.secret,
			)
			expect(invalid.status).toBe(400)
			expect(invalid.body.error.param).toBe("cursor")
		}
		await harness.dispose()
	})

	it("reports corrupt stored dashboards separately from retryable persistence failures", async () => {
		const harness = makeHarness()
		const key = await harness.bootstrapKey(["dashboards:write"])
		const created = await harness.request("POST", "/v2/dashboards", key.secret, {
			name: "Corrupt me",
			widgets: [],
		})
		expect(created.status).toBe(200)

		await executeSql(
			harness.testDb,
			"update dashboards set payload_json = '\"not-a-dashboard\"'::jsonb where org_id = $1",
			["org_dashboard_e2e"],
		)

		const response = await harness.request("GET", `/v2/dashboards/${created.body.id}`, key.secret)
		expect(response.status).toBe(500)
		expect(response.body.error).toMatchObject({
			_tag: "@maple/http/errors/DashboardStoredConfigInvalidError",
			code: "dashboard_stored_config_invalid",
			retryable: false,
			recovery: "contact_support",
		})
		expect(JSON.stringify(response.body)).not.toContain("not-a-dashboard")

		await harness.dispose()
	})

	// A widget may pin its own window; the field is optional, snake_cased on the
	// wire, and must survive a round-trip without leaking onto unpinned widgets.
	it("round-trips a per-widget time range", async () => {
		const harness = makeHarness()
		const key = await harness.bootstrapKey(["dashboards:write"])

		const widget = (id: string, timeRange?: unknown) => ({
			id,
			visualization: "stat",
			data_source: { kind: "query", result_shape: "timeseries", queries: [] },
			display: { title: id },
			layout: { x: 0, y: 0, w: 3, h: 3 },
			...Option.match(Option.fromUndefinedOr(timeRange), {
				onNone: () => undefined,
				onSome: (timeRange) => ({ time_range: timeRange }),
			}),
		})

		const created = await harness.request("POST", "/v2/dashboards", key.secret, {
			name: "Mixed ranges",
			time_range: { type: "relative", value: "7d" },
			widgets: [widget("pinned", { type: "relative", value: "30m" }), widget("follows")],
		})
		expect(created.status).toBe(200)
		expect(created.body.widgets[0].time_range).toEqual({ type: "relative", value: "30m" })
		expect("time_range" in created.body.widgets[1]).toBe(false)
		expect("timeRange" in created.body.widgets[0]).toBe(false)

		const id: string = created.body.id
		const patched = await harness.request("PATCH", `/v2/dashboards/${id}`, key.secret, {
			widgets: [
				widget("pinned", {
					type: "absolute",
					start_time: "2026-07-15T00:00:00.000Z",
					end_time: "2026-07-16T00:00:00.000Z",
				}),
			],
		})
		expect(patched.status).toBe(200)
		expect(patched.body.widgets[0].time_range).toEqual({
			type: "absolute",
			start_time: "2026-07-15T00:00:00.000Z",
			end_time: "2026-07-16T00:00:00.000Z",
		})

		// Re-sending the widget without the field is how an override is removed.
		const cleared = await harness.request("PATCH", `/v2/dashboards/${id}`, key.secret, {
			widgets: [widget("pinned")],
		})
		expect(cleared.status).toBe(200)
		expect("time_range" in cleared.body.widgets[0]).toBe(false)

		await harness.dispose()
	})

	it("enforces dashboard read/write scopes", async () => {
		const harness = makeHarness()
		const key = await harness.bootstrapKey(["dashboards:read"])
		const list = await harness.request("GET", "/v2/dashboards", key.secret)
		expect(list.status).toBe(200)

		const create = await harness.request("POST", "/v2/dashboards", key.secret, { name: "Denied" })
		expect(create.status).toBe(403)
		expect(create.body.error).toMatchObject({
			type: "permission_error",
			code: "insufficient_scope",
		})
		await harness.dispose()
	})

	it("lets an analyst build, publish and delete a dashboard", async () => {
		const harness = makeHarness()
		const key = await harness.bootstrapKey(undefined, ["org:analyst"])

		const created = await harness.request("POST", "/v2/dashboards", key.secret, {
			name: "Signup funnel",
			widgets: [],
		})
		expect(created.status).toBe(200)
		const path = `/v2/dashboards/${created.body.id}`

		const renamed = await harness.request("PATCH", path, key.secret, { name: "Signup funnel, weekly" })
		expect(renamed.status).toBe(200)
		expect(renamed.body.name).toBe("Signup funnel, weekly")

		const shared = await harness.request("PUT", `${path}/share`, key.secret, { mode: "public" })
		expect(shared.status).toBe(200)
		expect(typeof shared.body.token).toBe("string")

		expect((await harness.request("DELETE", path, key.secret)).status).toBe(200)
		expect((await harness.request("GET", path, key.secret)).status).toBe(404)
		await harness.dispose()
	})

	// The picker asks for every template in one page; `limit` defaulting to 20
	// silently truncated the catalogue and hid the last two templates.
	it("returns the whole template catalogue with structured requirements", async () => {
		const harness = makeHarness()
		const key = await harness.bootstrapKey(["dashboards:read"])

		const listed = await harness.request("GET", "/v2/dashboards/templates?limit=100", key.secret)
		expect(listed.status).toBe(200)
		expect(listed.body.has_more).toBe(false)
		expect(listed.body.data.length).toBeGreaterThan(20)

		const postgres = listed.body.data.find((t: { name: string }) => t.name === "Postgres Overview")
		expect(postgres.object).toBe("dashboard_template")
		expect(postgres.id).toMatch(/^dtpl_/)
		expect(postgres.required_metric_prefixes).toEqual(["postgresql."])
		expect(postgres.any_of_metric_prefixes).toEqual([])
		// A runtime's metrics were renamed: the template is gated on any one name its widgets read.
		const node = listed.body.data.find((t: { name: string }) => t.name === "Node.js Runtime")
		expect(node.required_metric_prefixes).toEqual([])
		expect(node.any_of_metric_prefixes).toEqual(
			expect.arrayContaining(["nodejs.eventloop.delay.max", "process.runtime.nodejs.memory.heap.used"]),
		)
		expect(node.any_of_metric_prefixes).not.toContain("process.runtime.nodejs.")
		const names = listed.body.data.map((t: { name: string }) => t.name)
		expect(names).toEqual(expect.arrayContaining(["Go Runtime", ".NET Runtime", "Python Runtime"]))
		expect(postgres.requirement).toMatchObject({
			kind: "metrics",
			collector: "the OpenTelemetry postgresreceiver",
			setup_label: "the Postgres receiver",
		})
		// The prose array stays on the wire, derived from the structured field.
		expect(postgres.requirements).toEqual([postgres.requirement.label])

		const cloudflare = listed.body.data.find((t: { name: string }) => t.name === "Cloudflare Edge")
		expect(cloudflare.requirement).toMatchObject({ kind: "integration" })
		expect(cloudflare.requirement.missing).toBeUndefined()

		const blank = listed.body.data.find((t: { name: string }) => t.name === "Blank Dashboard")
		expect(blank.requirement).toBeNull()
		expect(blank.requirements).toEqual([])

		await harness.dispose()
	})

	it("previews a template's widgets without creating a dashboard", async () => {
		const harness = makeHarness()
		const key = await harness.bootstrapKey(["dashboards:read"])

		const listed = await harness.request("GET", "/v2/dashboards/templates?limit=100", key.secret)
		const postgres = listed.body.data.find((t: { name: string }) => t.name === "Postgres Overview")

		const preview = await harness.request(
			"POST",
			`/v2/dashboards/templates/${postgres.id}/preview`,
			key.secret,
			{},
		)
		expect(preview.status).toBe(200)
		expect(preview.body.object).toBe("dashboard_template_preview")
		expect(preview.body.time_range).toEqual({ type: "relative", value: "1h" })
		// One real widget per preview-metadata entry, carrying the data source the
		// browser needs to evaluate it.
		expect(preview.body.widgets.length).toBe(postgres.preview.length)
		// v3: identity is `kind`, and only the `route` arm still carries an endpoint.
		expect(preview.body.widgets[0].data_source.kind.length).toBeGreaterThan(0)
		expect("timeRange" in preview.body).toBe(false)

		// Nothing was persisted.
		const dashboards = await harness.request("GET", "/v2/dashboards", key.secret)
		expect(dashboards.body.data).toEqual([])

		// Parameters scope the build.
		const scoped = await harness.request(
			"POST",
			`/v2/dashboards/templates/${postgres.id}/preview`,
			key.secret,
			{ parameters: { service_name: "postgres-primary" } },
		)
		expect(scoped.status).toBe(200)
		expect(JSON.stringify(scoped.body.widgets)).toContain("postgres-primary")

		// Well-formed public id, no such template.
		const unknownId = Schema.encodeUnknownSync(DashboardTemplatePublicId)("does-not-exist")
		const missing = await harness.request(
			"POST",
			`/v2/dashboards/templates/${unknownId}/preview`,
			key.secret,
			{},
		)
		expect(missing.status).toBe(404)
		expect(missing.body.error.code).toBe("dashboard_template_not_found")

		await harness.dispose()
	})

	it("keeps a template's tabs and variables on the dashboard it creates", async () => {
		const harness = makeHarness()
		const key = await harness.bootstrapKey(["dashboards:read", "dashboards:write"])

		const listed = await harness.request("GET", "/v2/dashboards/templates?limit=100", key.secret)
		const gcp = listed.body.data.find((t: { name: string }) => t.name === "Google Cloud")
		const created = await harness.request(
			"POST",
			`/v2/dashboards/templates/${gcp.id}/instantiate`,
			key.secret,
			{ parameters: { project_id: "acme-prod" } },
		)
		expect(created.status).toBe(200)

		const read = await harness.request("GET", `/v2/dashboards/${created.body.id}`, key.secret)
		const [section] = read.body.sections
		expect(section.tabs.map((tab: { title: string }) => tab.title)).toContain("Cloud SQL")
		const tabIds = new Set(section.tabs.map((tab: { id: string }) => tab.id))
		for (const widget of read.body.widgets) expect(tabIds).toContain(widget.tab_id)
		expect(read.body.variables.map((v: { name: string }) => v.name)).toEqual([
			"project",
			"region",
			"workload",
		])
		expect(read.body.variables[0].default_value).toBe("acme-prod")

		await harness.dispose()
	})

	it("refuses a template parameter no filter can spell, in the preview and on create", async () => {
		const harness = makeHarness()
		const key = await harness.bootstrapKey(["dashboards:read", "dashboards:write"])

		const listed = await harness.request("GET", "/v2/dashboards/templates?limit=100", key.secret)
		const go = listed.body.data.find((t: { name: string }) => t.name === "Go Runtime")
		// Both quote kinds: the widgets' service filter would be dropped and read every service.
		const parameters = { service_name: `it's "x"` }
		for (const action of ["preview", "instantiate"]) {
			const refused = await harness.request(
				"POST",
				`/v2/dashboards/templates/${go.id}/${action}`,
				key.secret,
				{ parameters },
			)
			expect(refused.status).toBe(400)
			expect(refused.body.error.code).toBe("parameter_invalid")
			expect(refused.body.error.message).toContain("service_name")
		}
		const after = await harness.request("GET", "/v2/dashboards?limit=100", key.secret)
		expect(after.body.data).toEqual([])

		// A metric name is a structured selector, never filter text: both quote kinds are fine there.
		const overview = listed.body.data.find((t: { name: string }) => t.name === "Metric Overview")
		const selected = await harness.request(
			"POST",
			`/v2/dashboards/templates/${overview.id}/preview`,
			key.secret,
			{ parameters: { metric_name: `it's "x"`, metric_type: "gauge" } },
		)
		expect(selected.status).toBe(200)

		// One quote kind still builds.
		const built = await harness.request("POST", `/v2/dashboards/templates/${go.id}/preview`, key.secret, {
			parameters: { service_name: "o'brien-api" },
		})
		expect(built.status).toBe(200)

		await harness.dispose()
	})

	it("points an invalid widget field at its widget id and full path", async () => {
		const harness = makeHarness()
		const key = await harness.bootstrapKey(["dashboards:write"])

		const response = await harness.request("POST", "/v2/dashboards", key.secret, {
			name: "Operations",
			time_range: { type: "relative", value: "12h" },
			widgets: [
				{
					id: "error-rate",
					visualization: "chart",
					data_source: { kind: "route", endpoint: "traces_timeseries" },
					// `fill_nulls` is `number | false`; `true` is not a member.
					display: { title: "error-rate", chart_presentation: { fill_nulls: true } },
					layout: { x: 0, y: 0, w: 6, h: 4 },
				},
			],
		})

		expect(response.status).toBe(400)
		expect(response.body.error.type).toBe("invalid_request_error")
		expect(response.body.error.code).toBe("parameter_invalid")
		// `param` is the whole path, not just its first segment, and the message
		// repeats it: that path is what points a caller at the offending widget.
		// It no longer names the widget's `id` or echoes the rejected value —
		// effect rc.116 reports neither the input nor the actual for a struct or
		// array decode failure.
		expect(response.body.error.param).toContain("widgets[0]")
		expect(response.body.error.param).toContain("fill_nulls")
		expect(response.body.error.message).toContain("widgets[0]")
		expect(response.body.error.message).toContain("fill_nulls")
		expect(response.body.error.message).toContain("Expected")

		await harness.dispose()
	})
})

describe("v2 dashboard widget data", () => {
	const createBoard = async (harness: Harness, key: string) => {
		const created = await harness.request("POST", "/v2/dashboards", key, {
			name: "Checkout",
			time_range: { type: "relative", value: "12h" },
			widgets: [
				{
					id: "notes",
					visualization: "stat",
					data_source: { kind: "static" },
					display: {},
					layout: { x: 0, y: 0, w: 3, h: 4 },
				},
				{
					id: "latency",
					visualization: "chart",
					data_source: { kind: "route", endpoint: "traces_timeseries" },
					display: {},
					layout: { x: 3, y: 0, w: 9, h: 4 },
				},
				{
					id: "empty-query",
					visualization: "chart",
					data_source: { kind: "query", result_shape: "timeseries", queries: [] },
					display: {},
					layout: { x: 0, y: 4, w: 12, h: 4 },
				},
			],
			variables: [],
		})
		expect(created.status).toBe(200)
		return created.body.id as string
	}

	it("returns one outcome per requested widget, in order, with a read-only key", async () => {
		const harness = makeHarness()
		const writer = await harness.bootstrapKey(["dashboards:write"])
		const id = await createBoard(harness, writer.secret)
		const reader = await harness.bootstrapKey(["dashboards:read"])

		const response = await harness.request("POST", `/v2/dashboards/${id}/widget_data`, reader.secret, {
			requests: [
				{ widget_id: "notes" },
				{ widget_id: "latency" },
				{ widget_id: "empty-query", max_data_points: 120 },
				{ widget_id: "nope" },
			],
			time_range: { type: "relative", value: "1h" },
		})

		expect(response.status).toBe(200)
		expect(response.body.object).toBe("dashboard_widget_data")
		expect(response.body.variables).toEqual({})
		const [notes, latency, emptyQuery, unknown] = response.body.results
		// A static tile has nothing to fetch: a success with no data.
		expect(notes).toEqual({ widget_id: "notes", ok: true, data: null })
		// A route the server cannot evaluate fails inside the 200; its neighbours still render.
		expect(latency).toMatchObject({ widget_id: "latency", ok: false, reason: "unsupported" })
		// The harness query engine refuses to run, so this tile fails, retryably, on its own.
		expect(emptyQuery).toMatchObject({ widget_id: "empty-query", ok: false, reason: "failed" })
		expect(unknown).toMatchObject({ widget_id: "nope", ok: false, reason: "not_found" })
		await harness.dispose()
	})

	it("serves a widget only to keys that can read the telemetry it queries", async () => {
		const harness = makeHarness()
		const writer = await harness.bootstrapKey(["dashboards:write"])
		const created = await harness.request("POST", "/v2/dashboards", writer.secret, {
			name: "Logs",
			widgets: [
				{
					id: "log-volume",
					visualization: "chart",
					data_source: {
						kind: "query",
						result_shape: "timeseries",
						queries: [{ id: "a", name: "A", aggregation: "count", data_source: "logs" }],
					},
					display: {},
					layout: { x: 0, y: 0, w: 6, h: 4 },
				},
			],
		})
		expect(created.status).toBe(200)
		const read = (token: string) =>
			harness.request("POST", `/v2/dashboards/${created.body.id}/widget_data`, token, {
				requests: [{ widget_id: "log-volume" }],
				time_range: { type: "relative", value: "1h" },
			})

		const reader = await harness.bootstrapKey(["dashboards:read"])
		const refused = await read(reader.secret)
		expect(refused.status).toBe(200)
		expect(refused.body.results[0]).toMatchObject({ ok: false, reason: "unsupported" })
		expect(refused.body.results[0].message).toContain("logs:read")

		// An admitted key reaches the harness query engine, which refuses to run: retryable.
		const logsReader = await harness.bootstrapKey(["dashboards:read", "logs:read"])
		expect((await read(logsReader.secret)).body.results[0]).toMatchObject({ ok: false, reason: "failed" })
		await harness.dispose()
	})

	it("rejects an unresolvable range and an unknown dashboard", async () => {
		const harness = makeHarness()
		const key = await harness.bootstrapKey(["dashboards:write"])
		const id = await createBoard(harness, key.secret)

		const badRange = await harness.request("POST", `/v2/dashboards/${id}/widget_data`, key.secret, {
			requests: [{ widget_id: "notes" }],
			time_range: { type: "relative", value: "sometime" },
		})
		expect(badRange.status).toBe(400)
		expect(badRange.body.error.param).toBe("time_range")

		harness.failDashboardGet("missing")
		const missing = await harness.request("POST", `/v2/dashboards/${id}/widget_data`, key.secret, {
			requests: [{ widget_id: "notes" }],
			time_range: { type: "relative", value: "1h" },
		})
		expect(missing.status).toBe(404)
		await harness.dispose()
	})
})

// Minting a share link also needs read access to the telemetry it serves.
const SHARE_SCOPES = ["dashboards:write", "traces:read", "logs:read", "metrics:read"]

describe("v2 dashboard shares", () => {
	const createDashboard = async (harness: Harness, key: string) => {
		const created = await harness.request("POST", "/v2/dashboards", key, {
			name: "Shared board",
			time_range: { type: "relative", value: "12h" },
			widgets: [
				{
					id: "w-1",
					visualization: "stat",
					data_source: { kind: "static" },
					display: {},
					layout: { x: 0, y: 0, w: 3, h: 4 },
				},
			],
			variables: [],
		})
		expect(created.status).toBe(200)
		return created.body.id as string
	}

	/**
	 * Resolve a raw token the way the public share endpoint will, in Phase 3.
	 *
	 * Returns the dashboard's *public* id so callers can compare against what the
	 * v2 API handed them — the share row stores the internal id, and the two are
	 * different strings for the same dashboard.
	 */
	const resolve = (harness: Harness, token: string) =>
		harness.runtime.runPromise(
			SharedDashboardService.use((shares) => shares.resolveByToken(token)).pipe(
				Effect.map((resolved) => encodeDashboardPublicId(resolved.share.dashboardId)),
				Effect.catchTag("@maple/http/errors/ShareNotFoundError", () =>
					Effect.succeed("__not_found__"),
				),
			),
		)

	/** The mode a token actually grants, or `"__not_found__"`. */
	const resolveMode = (harness: Harness, token: string) =>
		harness.runtime.runPromise(
			SharedDashboardService.use((shares) => shares.resolveByToken(token)).pipe(
				Effect.map((resolved) => resolved.share.mode),
				Effect.catchTag("@maple/http/errors/ShareNotFoundError", () =>
					Effect.succeed("__not_found__"),
				),
			),
		)

	it("mints a token once, and never hands it back", async () => {
		const harness = makeHarness()
		const key = await harness.bootstrapKey(SHARE_SCOPES)
		const id = await createDashboard(harness, key.secret)

		const unshared = await harness.request("GET", `/v2/dashboards/${id}/share`, key.secret)
		expect(unshared.status).toBe(200)
		expect(unshared.body).toBeNull()

		const shared = await harness.request("PUT", `/v2/dashboards/${id}/share`, key.secret, {
			mode: "public",
		})
		expect(shared.status).toBe(200)
		expect(shared.body.object).toBe("dashboard_share")
		expect(shared.body.id).toMatch(/^dshr_/)
		expect(shared.body.mode).toBe("public")
		expect(typeof shared.body.token).toBe("string")

		const token: string = shared.body.token
		expect(shared.body.token_suffix).toBe(Str.slice(-6)(token))

		// Readable again on a later call, decrypted out of storage: a caller who
		// never saw the mint response, or who simply reopened the dialog, gets the
		// same working link rather than having to rotate to see one.
		const fetched = await harness.request("GET", `/v2/dashboards/${id}/share`, key.secret)
		expect(fetched.status).toBe(200)
		expect(fetched.body.id).toBe(shared.body.id)
		expect(fetched.body.token).toBe(token)

		expect(await resolve(harness, token)).toBe(id)

		await harness.dispose()
	})

	it("refuses a share link to a key that cannot read the telemetry it serves", async () => {
		const harness = makeHarness()
		const key = await harness.bootstrapKey(["dashboards:write"])
		const id = await createDashboard(harness, key.secret)

		const shared = await harness.request("PUT", `/v2/dashboards/${id}/share`, key.secret, {
			mode: "public",
		})
		const rotated = await harness.request("POST", `/v2/dashboards/${id}/share/rotate`, key.secret)
		expect([shared.status, rotated.status]).toEqual([403, 403])
		expect(shared.body.error.code).toBe("insufficient_permissions")

		await harness.dispose()
	})

	it("keeps the same link when only the mode changes", async () => {
		const harness = makeHarness()
		const key = await harness.bootstrapKey(SHARE_SCOPES)
		const id = await createDashboard(harness, key.secret)

		const first = await harness.request("PUT", `/v2/dashboards/${id}/share`, key.secret, {
			mode: "public",
		})
		const token: string = first.body.token

		const switched = await harness.request("PUT", `/v2/dashboards/${id}/share`, key.secret, {
			mode: "org",
		})
		expect(switched.status).toBe(200)
		expect(switched.body.mode).toBe("org")
		// The same token comes back, not a new one: a link already pasted somewhere
		// must keep working across a mode change.
		expect(switched.body.token).toBe(token)
		expect(switched.body.id).toBe(first.body.id)
		expect(await resolve(harness, token)).toBe(id)

		await harness.dispose()
	})

	it("rotates: the old link stops resolving the moment the new one starts", async () => {
		const harness = makeHarness()
		const key = await harness.bootstrapKey(SHARE_SCOPES)
		const id = await createDashboard(harness, key.secret)

		const first = await harness.request("PUT", `/v2/dashboards/${id}/share`, key.secret, {
			mode: "public",
		})
		const oldToken: string = first.body.token

		const rotated = await harness.request("POST", `/v2/dashboards/${id}/share/rotate`, key.secret)
		expect(rotated.status).toBe(200)
		const newToken: string = rotated.body.token
		expect(newToken).not.toBe(oldToken)
		expect(rotated.body.mode).toBe("public")

		expect(await resolve(harness, oldToken)).toBe("__not_found__")
		expect(await resolve(harness, newToken)).toBe(id)

		// Rotating twice must not leave two live rows behind — the partial unique
		// index is the guarantee, this asserts it holds in practice.
		const second = await harness.request("POST", `/v2/dashboards/${id}/share/rotate`, key.secret)
		expect(second.status).toBe(200)
		expect(await resolve(harness, newToken)).toBe("__not_found__")
		expect(await resolve(harness, second.body.token)).toBe(id)

		const live = await queryFirstRow<{ count: number }>(
			harness.testDb,
			"select count(*)::int as count from dashboard_shares where revoked_at is null",
		)
		expect(live?.count).toBe(1)

		await harness.dispose()
	})

	it("rotating an unshared dashboard reports no such share", async () => {
		const harness = makeHarness()
		const key = await harness.bootstrapKey(SHARE_SCOPES)
		const id = await createDashboard(harness, key.secret)

		const rotated = await harness.request("POST", `/v2/dashboards/${id}/share/rotate`, key.secret)
		expect(rotated.status).toBe(404)

		await harness.dispose()
	})

	it("revokes idempotently, and the link stops resolving", async () => {
		const harness = makeHarness()
		const key = await harness.bootstrapKey(SHARE_SCOPES)
		const id = await createDashboard(harness, key.secret)

		const shared = await harness.request("PUT", `/v2/dashboards/${id}/share`, key.secret, {
			mode: "public",
		})
		const token: string = shared.body.token

		const revoked = await harness.request("DELETE", `/v2/dashboards/${id}/share`, key.secret)
		expect(revoked.status).toBe(200)
		expect(revoked.body.deleted).toBe(true)
		expect(await resolve(harness, token)).toBe("__not_found__")
		expect((await harness.request("GET", `/v2/dashboards/${id}/share`, key.secret)).body).toBeNull()

		// "Stop sharing" is a statement about the end state, so a second call — or a
		// double-clicked button — succeeds rather than 404ing.
		const again = await harness.request("DELETE", `/v2/dashboards/${id}/share`, key.secret)
		expect(again.status).toBe(200)
		expect(again.body.deleted).toBe(true)

		await harness.dispose()
	})

	it("takes an expires_at, and an expired link answers like a revoked one", async () => {
		const harness = makeHarness()
		const key = await harness.bootstrapKey(SHARE_SCOPES)
		const id = await createDashboard(harness, key.secret)
		const later = DateTime.formatIso(
			DateTime.makeUnsafe(DateTime.nowUnsafe().epochMilliseconds + 60 * 60 * 1000),
		)

		const shared = await harness.request("PUT", `/v2/dashboards/${id}/share`, key.secret, {
			mode: "public",
			expires_at: later,
		})
		expect(shared.body.expires_at).toBe(later)
		const token: string = shared.body.token
		expect(await resolve(harness, token)).not.toBe("__not_found__")

		const past = DateTime.formatIso(DateTime.makeUnsafe(DateTime.nowUnsafe().epochMilliseconds - 1000))
		await harness.request("PUT", `/v2/dashboards/${id}/share`, key.secret, {
			mode: "public",
			expires_at: past,
		})
		expect(await resolve(harness, token)).toBe("__not_found__")

		const cleared = await harness.request("PUT", `/v2/dashboards/${id}/share`, key.secret, {
			mode: "public",
			expires_at: null,
		})
		expect(cleared.body.expires_at).toBeUndefined()
		expect(cleared.body.token).toBe(token)
		expect(await resolve(harness, token)).not.toBe("__not_found__")

		await harness.dispose()
	})

	it("stops resolving when the dashboard itself is deleted", async () => {
		const harness = makeHarness()
		const key = await harness.bootstrapKey(SHARE_SCOPES)
		const id = await createDashboard(harness, key.secret)

		const shared = await harness.request("PUT", `/v2/dashboards/${id}/share`, key.secret, {
			mode: "public",
		})
		const token: string = shared.body.token
		expect(await resolve(harness, token)).toBe(id)

		const deleted = await harness.request("DELETE", `/v2/dashboards/${id}`, key.secret)
		expect(deleted.status).toBe(200)

		// A live link to a deleted dashboard is the failure mode the foreign key's
		// ON DELETE CASCADE exists to prevent.
		expect(await resolve(harness, token)).toBe("__not_found__")

		await harness.dispose()
	})

	/** A public link plus its preview-image id, minted while the board still reads. */
	const openPublicShare = async (harness: Harness, key: string) => {
		const id = await createDashboard(harness, key)
		const shared = await harness.request("PUT", `/v2/dashboards/${id}/share`, key, { mode: "public" })
		const token: string = shared.body.token
		const meta = await harness.request("POST", "/v2/share/og-meta", undefined, { token })
		expect(meta.status).toBe(200)
		const ogId: string = meta.body.imagePath.slice("/share/og/".length, -".png".length)
		return { token, ogId }
	}

	it("answers a live link whose dashboard is gone exactly like an unknown token", async () => {
		const harness = makeHarness()
		const key = await harness.bootstrapKey(SHARE_SCOPES)
		const { token, ogId } = await openPublicShare(harness, key.secret)

		const unknown = await harness.request("POST", "/v2/share/resolve", undefined, {
			token: "not-a-token",
		})
		expect(unknown.status).toBe(404)
		expect(unknown.body.error.code).toBe("share_not_found")

		harness.failDashboardGet("missing")
		const reads = [
			await harness.request("POST", "/v2/share/resolve", undefined, { token }),
			await harness.request("POST", "/v2/share/og-meta", undefined, { token }),
			await harness.request("POST", "/v2/share/og-card", undefined, { ogId }),
		]
		for (const read of reads) {
			expect(read.status).toBe(404)
			expect(read.body).toEqual(unknown.body)
		}

		await harness.dispose()
	})

	it("reports a failed dashboard read as a 503, never as a missing link", async () => {
		const harness = makeHarness()
		const key = await harness.bootstrapKey(SHARE_SCOPES)
		const { token, ogId } = await openPublicShare(harness, key.secret)

		harness.failDashboardGet("unavailable")
		const reads = [
			await harness.request("POST", "/v2/share/resolve", undefined, { token }),
			await harness.request("POST", "/v2/share/og-meta", undefined, { token }),
			await harness.request("POST", "/v2/share/og-card", undefined, { ogId }),
		]
		for (const read of reads) {
			expect(read.status).toBe(503)
			expect(read.body.error.code).toBe("share_persistence_failed")
		}

		await harness.dispose()
	})

	it("hides a share's token from a key that cannot read the telemetry it serves", async () => {
		const harness = makeHarness()
		const readOnly = await harness.bootstrapKey(["dashboards:read"])
		const reader = await harness.bootstrapKey([
			"dashboards:read",
			"traces:read",
			"logs:read",
			"metrics:read",
		])
		const writer = await harness.bootstrapKey(SHARE_SCOPES)
		const id = await createDashboard(harness, writer.secret)
		const widgetId = "w-1"
		const board = await harness.request("PUT", `/v2/dashboards/${id}/share`, writer.secret, {
			mode: "public",
		})
		await harness.request("PUT", `/v2/dashboards/${id}/widgets/${widgetId}/share`, writer.secret, {
			mode: "public",
		})

		const reads = (key: string) =>
			Promise.all([
				harness.request("GET", `/v2/dashboards/${id}/share`, key),
				harness.request("GET", `/v2/dashboards/${id}/widgets/${widgetId}/share`, key),
				harness.request("GET", `/v2/dashboards/${id}/shares`, key),
			])

		const [hiddenBoard, hiddenWidget, hiddenList] = await reads(readOnly.secret)
		for (const share of [hiddenBoard.body, hiddenWidget.body, ...hiddenList.body]) {
			expect(share.token).toBeUndefined()
			expect(typeof share.token_suffix).toBe("string")
		}

		const [shownBoard, shownWidget, shownList] = await reads(reader.secret)
		expect(shownBoard.body.token).toBe(board.body.token)
		expect(typeof shownWidget.body.token).toBe("string")
		const shownShares = Schema.decodeUnknownSync(
			Schema.Array(Schema.Struct({ token: Schema.optionalKey(Schema.Unknown) })),
		)(shownList.body)
		expect(Arr.map(shownShares, (share) => typeof share.token)).toEqual(["string", "string"])

		await harness.dispose()
	})

	it("enforces dashboard scopes on share management", async () => {
		const harness = makeHarness()
		const readOnly = await harness.bootstrapKey(["dashboards:read"])
		const writer = await harness.bootstrapKey(SHARE_SCOPES)
		const id = await createDashboard(harness, writer.secret)

		// Reading a share is a read; every mutation is a write. The scope is derived
		// mechanically from method + path, so this guards that derivation too.
		expect((await harness.request("GET", `/v2/dashboards/${id}/share`, readOnly.secret)).status).toBe(200)
		expect(
			(await harness.request("PUT", `/v2/dashboards/${id}/share`, readOnly.secret, { mode: "public" }))
				.status,
		).toBe(403)
		expect(
			(await harness.request("POST", `/v2/dashboards/${id}/share/rotate`, readOnly.secret)).status,
		).toBe(403)
		expect((await harness.request("DELETE", `/v2/dashboards/${id}/share`, readOnly.secret)).status).toBe(
			403,
		)

		await harness.dispose()
	})

	it("cannot reach a dashboard belonging to another org", async () => {
		const harness = makeHarness()
		const key = await harness.bootstrapKey(SHARE_SCOPES)
		const id = await createDashboard(harness, key.secret)
		await harness.request("PUT", `/v2/dashboards/${id}/share`, key.secret, { mode: "public" })

		const foreign = await harness.runtime.runPromise(
			Effect.gen(function* () {
				const service = yield* ApiKeysService
				return yield* service.create(Schema.decodeSync(OrgId)("org_other"), USER_OTHER, {
					name: "other-org",
					scopes: ["dashboards:write"],
				})
			}),
		)

		// The dashboard load is org-scoped, so another org's key cannot even learn
		// that this dashboard is shared.
		expect((await harness.request("GET", `/v2/dashboards/${id}/share`, foreign.secret)).status).toBe(404)
		expect(
			(await harness.request("PUT", `/v2/dashboards/${id}/share`, foreign.secret, { mode: "public" }))
				.status,
		).toBe(404)

		await harness.dispose()
	})

	it("shares a single widget on its own link", async () => {
		const harness = makeHarness()
		const key = await harness.bootstrapKey(SHARE_SCOPES)
		const id = await createDashboard(harness, key.secret)

		const unshared = await harness.request("GET", `/v2/dashboards/${id}/widgets/w-1/share`, key.secret)
		expect(unshared.body).toBeNull()

		const shared = await harness.request("PUT", `/v2/dashboards/${id}/widgets/w-1/share`, key.secret, {
			mode: "public",
		})
		expect(shared.status).toBe(200)
		expect(shared.body.widget_id).toBe("w-1")
		expect(typeof shared.body.token).toBe("string")

		// Minted, but dormant until the board itself is shared.
		expect(await resolve(harness, shared.body.token)).toBe("__not_found__")
		await harness.request("PUT", `/v2/dashboards/${id}/share`, key.secret, { mode: "public" })
		expect(await resolve(harness, shared.body.token)).toBe(id)

		await harness.dispose()
	})

	it("resolves only the shared widget's own variables on a chart link", async () => {
		const harness = makeHarness()
		const key = await harness.bootstrapKey(SHARE_SCOPES)
		const created = await harness.request("POST", "/v2/dashboards", key.secret, {
			name: "Board with variables",
			time_range: { type: "relative", value: "1h" },
			widgets: [
				{
					id: "w-1",
					visualization: "stat",
					data_source: { kind: "static" },
					display: { title: "Errors in $region" },
					layout: { x: 0, y: 0, w: 3, h: 4 },
				},
			],
			variables: [
				{ name: "region", type: "textbox", default_value: "eu" },
				{ name: "tier", type: "custom", options: [{ value: "gold" }], default_value: "gold" },
			],
		})
		const id: string = created.body.id
		const board = await harness.request("PUT", `/v2/dashboards/${id}/share`, key.secret, {
			mode: "public",
		})
		const chart = await harness.request("PUT", `/v2/dashboards/${id}/widgets/w-1/share`, key.secret, {
			mode: "public",
		})

		const at = (ms: number) =>
			Str.replace("T", " ")(Str.slice(0, 19)(DateTime.formatIso(DateTime.makeUnsafe(ms))))
		const variablesFor = async (token: string) => {
			const response = await harness.request("POST", "/v2/share/widget-data", undefined, {
				token,
				requests: [{ widgetId: "w-1" }],
				timeRange: {
					startTime: at(DateTime.nowUnsafe().epochMilliseconds - 3_600_000),
					endTime: at(DateTime.nowUnsafe().epochMilliseconds - 60_000),
				},
			})
			expect(response.status).toBe(200)
			return Rec.keys(response.body.variables).sort()
		}

		expect(await variablesFor(board.body.token)).toEqual(["region", "tier"])
		expect(await variablesFor(chart.body.token)).toEqual(["region"])

		// Once its widget is edited away, a chart link must not fall back to the board's variables.
		const edited = await harness.request("PATCH", `/v2/dashboards/${id}`, key.secret, {
			widgets: [
				{
					id: "w-2",
					visualization: "stat",
					data_source: { kind: "static" },
					display: { title: "Tier $tier" },
					layout: { x: 0, y: 0, w: 3, h: 4 },
				},
			],
		})
		expect(edited.status).toBe(200)
		expect(await variablesFor(chart.body.token)).toEqual([])
		await harness.dispose()
	})

	it("refuses to mint a link for a widget that is not on the board", async () => {
		const harness = makeHarness()
		const key = await harness.bootstrapKey(SHARE_SCOPES)
		const id = await createDashboard(harness, key.secret)

		// Otherwise the caller walks away with a token that resolves to a
		// permanently blank tile.
		const bogus = await harness.request(
			"PUT",
			`/v2/dashboards/${id}/widgets/does-not-exist/share`,
			key.secret,
			{ mode: "public" },
		)
		expect(bogus.status).toBe(404)

		await harness.dispose()
	})

	it("gates a widget share on the dashboard's own", async () => {
		const harness = makeHarness()
		const key = await harness.bootstrapKey(SHARE_SCOPES)
		const id = await createDashboard(harness, key.secret)

		const board = await harness.request("PUT", `/v2/dashboards/${id}/share`, key.secret, {
			mode: "public",
		})
		const widget = await harness.request("PUT", `/v2/dashboards/${id}/widgets/w-1/share`, key.secret, {
			mode: "public",
		})
		const boardToken: string = board.body.token
		const widgetToken: string = widget.body.token
		expect(widgetToken).not.toBe(boardToken)

		// Both live at once — the partial unique index folds a null widget_id to
		// '', so the two scopes do not collide.
		const listed = await harness.request("GET", `/v2/dashboards/${id}/shares`, key.secret)
		expect(listed.body).toHaveLength(2)

		// Unsharing the board takes its chart links down with it...
		await harness.request("DELETE", `/v2/dashboards/${id}/share`, key.secret)
		expect(await resolve(harness, boardToken)).toBe("__not_found__")
		expect(await resolve(harness, widgetToken)).toBe("__not_found__")

		// ...and sharing it again brings the same chart link back.
		const reshared = await harness.request("PUT", `/v2/dashboards/${id}/share`, key.secret, {
			mode: "public",
		})
		expect(await resolve(harness, widgetToken)).toBe(id)

		// Rotating the widget link leaves the board's alone.
		const rotated = await harness.request(
			"POST",
			`/v2/dashboards/${id}/widgets/w-1/share/rotate`,
			key.secret,
		)
		expect(await resolve(harness, widgetToken)).toBe("__not_found__")
		expect(await resolve(harness, rotated.body.token)).toBe(id)
		expect(await resolve(harness, reshared.body.token)).toBe(id)

		// And rotating the board's link keeps its chart links alive: the board is
		// still shared, just under a new token.
		const boardRotated = await harness.request("POST", `/v2/dashboards/${id}/share/rotate`, key.secret)
		expect(await resolve(harness, reshared.body.token)).toBe("__not_found__")
		expect(await resolve(harness, boardRotated.body.token)).toBe(id)
		expect(await resolve(harness, rotated.body.token)).toBe(id)

		await harness.dispose()
	})

	it("shows an org link only to a signed-in member whose role reads telemetry", async () => {
		for (const [viewer, status, code] of [
			[["dashboards:edit"], 403, "share_forbidden"],
			[["telemetry:read"], 200, undefined],
		] as const) {
			const harness = makeHarness(viewer)
			const key = await harness.bootstrapKey(SHARE_SCOPES)
			const id = await createDashboard(harness, key.secret)
			const shared = await harness.request("PUT", `/v2/dashboards/${id}/share`, key.secret, {
				mode: "org",
			})
			const opened = await harness.request("POST", "/v2/share/resolve", "viewer-session", {
				token: shared.body.token,
			})
			expect([opened.status, opened.body.error?.code]).toEqual([status, code])
			await harness.dispose()
		}
	})

	it("never grants a chart link more than its board's mode", async () => {
		const harness = makeHarness()
		const key = await harness.bootstrapKey(SHARE_SCOPES)
		const id = await createDashboard(harness, key.secret)
		const share = (mode: "public" | "org") =>
			harness.request("PUT", `/v2/dashboards/${id}/share`, key.secret, { mode })

		await share("public")
		const chart = await harness.request("PUT", `/v2/dashboards/${id}/widgets/w-1/share`, key.secret, {
			mode: "public",
		})
		const token: string = chart.body.token
		expect(await resolveMode(harness, token)).toBe("public")

		// An org-only board caps a public chart link at org: no anonymous embed.
		await share("org")
		expect(await resolveMode(harness, token)).toBe("org")
		const anonymous = await harness.request("POST", "/v2/share/resolve", undefined, { token })
		expect(anonymous.status).toBe(403)
		expect(anonymous.body.error.code).toBe("share_signin_required")

		// The cap only ever narrows: an org chart link on a public board stays org.
		await share("public")
		await harness.request("PUT", `/v2/dashboards/${id}/widgets/w-1/share`, key.secret, { mode: "org" })
		expect(await resolveMode(harness, token)).toBe("org")

		await harness.request("PUT", `/v2/dashboards/${id}/widgets/w-1/share`, key.secret, {
			mode: "public",
		})
		expect(await resolveMode(harness, token)).toBe("public")
		expect((await harness.request("POST", "/v2/share/resolve", undefined, { token })).status).toBe(200)

		await harness.dispose()
	})

	it("scopes each widget's link to its own widget", async () => {
		const harness = makeHarness()
		const key = await harness.bootstrapKey(SHARE_SCOPES)
		const id = await createDashboard(harness, key.secret)

		await harness.request("PUT", `/v2/dashboards/${id}/widgets/w-1/share`, key.secret, {
			mode: "public",
		})

		// A second widget's scope is a separate row; asking for it must not return
		// the first one's share.
		const other = await harness.request("GET", `/v2/dashboards/${id}/widgets/w-2/share`, key.secret)
		expect(other.body).toBeNull()

		await harness.dispose()
	})
})

/**
 * The social-preview surface, end to end over HTTP.
 *
 * Both endpoints are unauthenticated by design — the callers are the page
 * worker and whatever chat client unfurled the link — so every request below
 * deliberately carries no bearer.
 */
describe("v2 share previews", () => {
	const createDashboard = async (harness: Harness, key: string) => {
		const created = await harness.request("POST", "/v2/dashboards", key, {
			name: "Checkout health",
			description: "Latency and errors for the checkout path.",
			time_range: { type: "relative", value: "12h" },
			widgets: [
				{
					id: "w-1",
					visualization: "stat",
					data_source: { kind: "static" },
					display: { title: "Requests" },
					layout: { x: 0, y: 0, w: 3, h: 4 },
				},
				{
					id: "w-2",
					visualization: "chart",
					data_source: { kind: "static" },
					display: { title: "Latency" },
					layout: { x: 3, y: 0, w: 9, h: 4 },
				},
			],
			variables: [],
		})
		expect(created.status).toBe(200)
		return created.body.id as string
	}

	const share = async (harness: Harness, key: string, id: string, mode: "public" | "org") => {
		const shared = await harness.request("PUT", `/v2/dashboards/${id}/share`, key, { mode })
		expect(shared.status).toBe(200)
		return shared.body.token as string
	}

	it("describes a public link and draws its board", async () => {
		const harness = makeHarness()
		const key = await harness.bootstrapKey(SHARE_SCOPES)
		const id = await createDashboard(harness, key.secret)
		const token = await share(harness, key.secret, id, "public")

		const meta = await harness.request("POST", "/v2/share/og-meta", undefined, { token })
		expect(meta.status).toBe(200)
		expect(meta.body.title).toBe("Checkout health")
		expect(meta.body.description).toBe("Latency and errors for the checkout path.")
		expect(meta.body.imagePath).toMatch(/^\/share\/og\/[^/]+\.png$/)
		// The image URL is the one place a share travels beyond the page, so it
		// must carry nothing that could be replayed as the link itself.
		expect(meta.body.imagePath).not.toContain(token)

		const ogId = meta.body.imagePath.slice("/share/og/".length, -".png".length)
		const card = await harness.request("POST", "/v2/share/og-card", undefined, { ogId })
		expect(card.status).toBe(200)
		expect(card.body.title).toBe("Checkout health")
		// The card draws the board's own words, never a rendered sentence — the
		// image and the `og:description` tag phrase the same board differently.
		expect(card.body.description).toBe("Latency and errors for the checkout path.")
		expect(card.body.widgetCount).toBe(2)
		// No directory in this harness, so the card carries no byline and still
		// renders everything else.
		expect(card.body.org).toBeUndefined()
		expect(card.body.tiles).toEqual([
			{ x: 0, y: 0, w: 3, h: 4, title: "Requests", visualization: "stat" },
			{ x: 3, y: 0, w: 9, h: 4, title: "Latency", visualization: "chart" },
		])

		await harness.dispose()
	})

	it("hides a chart's preview while its board is not public", async () => {
		const harness = makeHarness()
		const key = await harness.bootstrapKey(SHARE_SCOPES)
		const id = await createDashboard(harness, key.secret)
		await share(harness, key.secret, id, "public")
		const chart = await harness.request("PUT", `/v2/dashboards/${id}/widgets/w-1/share`, key.secret, {
			mode: "public",
		})
		const token: string = chart.body.token

		const meta = await harness.request("POST", "/v2/share/og-meta", undefined, { token })
		expect(meta.status).toBe(200)
		const ogId = meta.body.imagePath.slice("/share/og/".length, -".png".length)
		expect((await harness.request("POST", "/v2/share/og-card", undefined, { ogId })).status).toBe(200)

		// The chart row itself stays `public`; the board's mode is what the card
		// checks, so a saved image URL stops rendering the moment the board goes
		// org-only — and comes back when it is public again.
		await share(harness, key.secret, id, "org")
		expect((await harness.request("POST", "/v2/share/og-meta", undefined, { token })).status).toBe(404)
		expect((await harness.request("POST", "/v2/share/og-card", undefined, { ogId })).status).toBe(404)

		await share(harness, key.secret, id, "public")
		expect((await harness.request("POST", "/v2/share/og-card", undefined, { ogId })).status).toBe(200)

		await harness.dispose()
	})

	it("refuses an org-only link, without saying that is why", async () => {
		const harness = makeHarness()
		const key = await harness.bootstrapKey(SHARE_SCOPES)
		const id = await createDashboard(harness, key.secret)
		const token = await share(harness, key.secret, id, "org")

		const meta = await harness.request("POST", "/v2/share/og-meta", undefined, { token })
		expect(meta.status).toBe(404)
		// Identical to an unknown token: a preview must not be the thing that
		// tells an anonymous caller a private board exists.
		const unknown = await harness.request("POST", "/v2/share/og-meta", undefined, {
			token: "mshare_not-a-real-token",
		})
		expect(unknown.status).toBe(404)
		expect(meta.body).toEqual(unknown.body)

		await harness.dispose()
	})

	it("stops drawing the moment the link is revoked", async () => {
		const harness = makeHarness()
		const key = await harness.bootstrapKey(SHARE_SCOPES)
		const id = await createDashboard(harness, key.secret)
		const token = await share(harness, key.secret, id, "public")

		const meta = await harness.request("POST", "/v2/share/og-meta", undefined, { token })
		const ogId = meta.body.imagePath.slice("/share/og/".length, -".png".length)

		await harness.request("DELETE", `/v2/dashboards/${id}/share`, key.secret)

		const card = await harness.request("POST", "/v2/share/og-card", undefined, { ogId })
		expect(card.status).toBe(404)

		await harness.dispose()
	})

	it("rejects a tampered image id", async () => {
		const harness = makeHarness()
		const key = await harness.bootstrapKey(SHARE_SCOPES)
		const id = await createDashboard(harness, key.secret)
		const token = await share(harness, key.secret, id, "public")

		const meta = await harness.request("POST", "/v2/share/og-meta", undefined, { token })
		const ogId: string = meta.body.imagePath.slice("/share/og/".length, -".png".length)
		const [encodedId] = Str.split(".")(ogId) as [string]

		const forged = await harness.request("POST", "/v2/share/og-card", undefined, {
			ogId: `${encodedId}.not-a-signature`,
		})
		expect(forged.status).toBe(404)

		await harness.dispose()
	})
})

describe("v2 alert chart images", () => {
	it("answers a warehouse that cannot serve the series with a retryable 503, not a missing chart", async () => {
		const harness = makeHarness()
		const chartId = alertChartId(
			{
				orgId: harness.ORG,
				ruleId: Schema.decodeSync(AlertRuleId)("00000000-0000-4000-8000-000000000001"),
				groupKey: null,
				fromMs: Date.UTC(2026, 7, 18, 13, 0),
				toMs: Date.UTC(2026, 7, 18, 14, 0),
				title: "Error rate",
				unit: "percent",
				threshold: 5,
				breachSide: "above",
			},
			"maple-test-share-secret",
		)

		// The harness warehouse refuses every query, as an outage or timeout would.
		const response = await harness.request("POST", "/v2/share/alert-chart", undefined, { chartId })
		expect(response.status).toBe(503)
		expect(response.body.error._tag).toBe("@maple/http/errors/SharePersistenceError")
		await harness.dispose()
	})
})

describe("v2 alert charts that carry their own points", () => {
	it("draws the signed points beside the usual level without reading the warehouse", async () => {
		const harness = makeHarness()
		const startMs = Date.UTC(2026, 11, 23, 13, 0)
		const chart = {
			title: "Database p90 latency",
			unit: "duration_ms" as const,
			startMs,
			values: [80, null, 1030],
			usual: 85.5,
		}
		const chartId = alertSeriesChartId(chart, "maple-test-share-secret")
		const response = await harness.request("POST", "/v2/share/alert-chart", undefined, { chartId })
		expect(response.status).toBe(200)
		expect(response.body.series).toEqual([
			{
				name: "Now",
				points: [
					[startMs, 80],
					[startMs + 120_000, 1030],
				],
			},
			{
				name: "Usual",
				points: [
					[startMs, 85.5],
					[startMs + 120_000, 85.5],
				],
			},
		])
		const forged = alertSeriesChartId(chart, "someone-elses-secret")
		expect(
			(await harness.request("POST", "/v2/share/alert-chart", undefined, { chartId: forged })).status,
		).toBe(404)
		await harness.dispose()
	})
})

describe("v2 raw SQL widgets", () => {
	const TELEMETRY = ["traces:read", "logs:read", "metrics:read"]
	const SQL = "SELECT count() FROM logs WHERE $__orgFilter AND $__timeFilter(Timestamp)"
	const rawSqlWidget = (sql: string) => ({
		id: "sql",
		visualization: "table",
		data_source: { kind: "raw_sql", sql },
		display: {},
		layout: { x: 0, y: 0, w: 6, h: 4 },
	})
	const board = (widgets: ReadonlyArray<unknown>) => ({
		name: "SQL board",
		time_range: { type: "relative", value: "12h" },
		widgets,
		variables: [],
	})
	const widgetData = (harness: Harness, id: string, token: string) =>
		harness.request("POST", `/v2/dashboards/${id}/widget_data`, token, {
			requests: [{ widget_id: "sql" }],
			time_range: { type: "relative", value: "1h" },
		})

	it("refuses to save new raw SQL with a key that cannot read the telemetry", async () => {
		const harness = makeHarness()
		const writer = await harness.bootstrapKey(["dashboards:write"])
		const created = await harness.request(
			"POST",
			"/v2/dashboards",
			writer.secret,
			board([rawSqlWidget(SQL)]),
		)
		expect(created.status).toBe(403)
		expect(created.body.error.code).toBe("insufficient_scope")

		const plain = await harness.request("POST", "/v2/dashboards", writer.secret, board([]))
		expect(plain.status).toBe(200)
		const added = await harness.request("PATCH", `/v2/dashboards/${plain.body.id}`, writer.secret, {
			widgets: [rawSqlWidget(SQL)],
		})
		expect(added.status).toBe(403)
		await harness.dispose()
	})

	it("saves an edit that removes a stored widget the v2 shape now rejects", async () => {
		const harness = makeHarness()
		const author = await harness.bootstrapKey(["dashboards:write", ...TELEMETRY])
		const created = await harness.request(
			"POST",
			"/v2/dashboards",
			author.secret,
			board([rawSqlWidget(SQL)]),
		)
		expect(created.status).toBe(200)
		// A board saved before the write boundary refused SETTINGS clauses.
		await executeSql(
			harness.testDb,
			"update dashboards set payload_json = replace(payload_json::text, 'Timestamp)', 'Timestamp) SETTINGS max_threads = 1')::jsonb where org_id = $1",
			["org_dashboard_e2e"],
		)

		// Everything the request logs: a dropped diff warns, it must not record a rendered 500.
		const logged: Array<string> = []
		const capture = (...args: ReadonlyArray<unknown>) => {
			logged.push(Arr.join(Arr.map(args, String), " "))
		}
		const spies = [
			vi.spyOn(console, "log").mockImplementation(capture),
			vi.spyOn(console, "warn").mockImplementation(capture),
			vi.spyOn(console, "error").mockImplementation(capture),
		]
		const repaired = await harness.request("PATCH", `/v2/dashboards/${created.body.id}`, author.secret, {
			widgets: [],
		})
		for (const spy of spies) spy.mockRestore()
		expect(repaired.status).toBe(200)
		expect(Arr.some(logged, Str.includes("Dashboard audit diff skipped"))).toBe(true)
		expect(Arr.some(logged, Str.includes("failed the v2 widget schema"))).toBe(false)
		const read = await harness.request("GET", `/v2/dashboards/${created.body.id}`, author.secret)
		expect(read.body.widgets).toEqual([])
		await harness.dispose()
	})

	it("refuses to share a board that holds raw SQL to a caller without query:sql", async () => {
		const harness = makeHarness()
		const author = await harness.bootstrapKey(["dashboards:write", ...TELEMETRY])
		const created = await harness.request(
			"POST",
			"/v2/dashboards",
			author.secret,
			board([rawSqlWidget(SQL)]),
		)
		expect(created.status).toBe(200)
		const id = created.body.id as string

		const sharer = await harness.bootstrapKey(
			["dashboards:write", ...TELEMETRY],
			["org:custom"],
			["telemetry:read", "dashboards:share"],
		)
		const refused = await harness.request("PUT", `/v2/dashboards/${id}/share`, sharer.secret, {
			mode: "public",
		})
		expect(refused.status).toBe(403)
		expect(refused.body.error.code).toBe("insufficient_permissions")
		const widget = await harness.request("PUT", `/v2/dashboards/${id}/widgets/sql/share`, sharer.secret, {
			mode: "public",
		})
		expect(widget.status).toBe(403)
		const rotated = await harness.request("POST", `/v2/dashboards/${id}/share/rotate`, sharer.secret)
		expect(rotated.status).toBe(403)

		const plain = await harness.request("POST", "/v2/dashboards", author.secret, board([]))
		const shared = await harness.request("PUT", `/v2/dashboards/${plain.body.id}/share`, sharer.secret, {
			mode: "public",
		})
		expect(shared.status).toBe(200)
		await harness.dispose()
	})

	it("lets a narrow key edit around SQL it did not write, but not change or restore it", async () => {
		const harness = makeHarness()
		const author = await harness.bootstrapKey(["dashboards:write", ...TELEMETRY])
		const created = await harness.request(
			"POST",
			"/v2/dashboards",
			author.secret,
			board([rawSqlWidget(SQL)]),
		)
		expect(created.status).toBe(200)
		const id = created.body.id as string

		const writer = await harness.bootstrapKey(["dashboards:write"])
		const patch = (token: string, body: unknown) =>
			harness.request("PATCH", `/v2/dashboards/${id}`, token, body)
		expect((await patch(writer.secret, { name: "Renamed" })).status).toBe(200)
		const changed = await patch(writer.secret, {
			widgets: [rawSqlWidget("SELECT * FROM traces WHERE $__orgFilter AND $__timeFilter(Timestamp)")],
		})
		expect(changed.status).toBe(403)

		// Restoring a version can bring back SQL the board no longer has: same bar.
		expect((await patch(author.secret, { widgets: [] })).status).toBe(200)
		const versions = await harness.request(
			"GET",
			`/v2/dashboards/${id}/versions?limit=100`,
			author.secret,
		)
		const restorePath = `/v2/dashboards/${id}/versions/${versions.body.data.at(-1).id}/restore`
		expect((await harness.request("POST", restorePath, writer.secret)).status).toBe(403)
		expect((await harness.request("POST", restorePath, author.secret)).status).toBe(200)
		await harness.dispose()
	})

	it("runs stored SQL only for callers that can read the telemetry", async () => {
		const harness = makeHarness()
		const unscoped = await harness.bootstrapKey()
		const created = await harness.request(
			"POST",
			"/v2/dashboards",
			unscoped.secret,
			board([rawSqlWidget(SQL)]),
		)
		expect(created.status).toBe(200)
		const id = created.body.id as string

		const reader = await harness.bootstrapKey(["dashboards:read"])
		const refused = await widgetData(harness, id, reader.secret)
		expect(refused.status).toBe(200)
		expect(refused.body.results[0]).toMatchObject({ widget_id: "sql", ok: false, reason: "unsupported" })
		expect(refused.body.results[0].message).toContain("traces:read")

		// The harness warehouse runs nothing, so an admitted run fails retryably instead.
		const telemetryReader = await harness.bootstrapKey(["dashboards:read", ...TELEMETRY])
		const admitted = await Promise.all(
			Arr.map([unscoped.secret, telemetryReader.secret], (token) => widgetData(harness, id, token)),
		)
		expect(Arr.map(admitted, (response) => response.body.results[0].reason)).toEqual(["failed", "failed"])
		await harness.dispose()
	})

	it("refuses saving and running raw SQL to a custom role without query:sql", async () => {
		const harness = makeHarness()
		const builder = await harness.bootstrapKey(
			undefined,
			["org:custom"],
			["telemetry:read", "dashboards:edit"],
		)
		const refused = await harness.request(
			"POST",
			"/v2/dashboards",
			builder.secret,
			board([rawSqlWidget(SQL)]),
		)
		expect(refused.status).toBe(403)
		expect(refused.body.error.message).toBe(Policy.denialFor("query:sql").message)

		const author = await harness.bootstrapKey()
		const created = await harness.request(
			"POST",
			"/v2/dashboards",
			author.secret,
			board([rawSqlWidget(SQL)]),
		)
		expect(created.status).toBe(200)
		const ran = await widgetData(harness, created.body.id, builder.secret)
		expect(ran.status).toBe(200)
		expect(ran.body.results[0]).toEqual({
			widget_id: "sql",
			ok: false,
			reason: "unsupported",
			message: Policy.denialFor("query:sql").message,
		})
		await harness.dispose()
	})
})
