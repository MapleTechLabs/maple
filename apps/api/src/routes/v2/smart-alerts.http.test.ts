import { afterEach, describe, expect, it } from "@effect/vitest"
import {
	Array as Arr,
	ConfigProvider,
	Context,
	DateTime,
	Effect,
	Layer,
	ManagedRuntime,
	Option,
	Schema,
} from "effect"
import { HttpRouter, HttpServer } from "effect/http"
import { HttpApi, HttpApiBuilder } from "effect/http-api"
import * as PG from "@maple-dev/effect-orm/postgres"
import { AlertDestinations } from "@maple/db/tables"
import { AlertDestinationId, OrgId, UserId } from "@maple/domain/http"
import { AlertDestinationPublicId, MapleApiV2, SMART_ALERTS_MAX_DESTINATIONS } from "@maple/domain/http/v2"
import { Database } from "@maple/backend/platform/DatabaseLive"
import { cleanupTestDbs, createTestDb, type TestDb } from "@maple/backend/testing/test-pglite"
import { Env } from "@maple/backend/platform/Env"
import { ApiAuthorizationV2Live } from "@maple/backend/services/auth/ApiAuthorizationV2Live"
import { AuditLogService, makeMemoryAuditLog } from "@maple/backend/services/audit/AuditLogService"
import { ApiKeysService } from "@maple/backend/services/org/ApiKeysService"
import { AuthService } from "@maple/backend/services/auth/AuthService"
import { DashboardPersistenceService } from "@maple/backend/services/dashboards/DashboardPersistenceService"
import { SharedDashboardService } from "@maple/backend/services/dashboards/SharedDashboardService"
import {
	SmartAlertsShadowService,
	type SmartAlertsShadowReport,
} from "@maple/backend/services/alerts/SmartAlertsShadowService"
import { V2TransportErrorBoundaryLive } from "./error-envelope"
import {
	HttpV2SmartAlertsLive,
	SMART_ALERTS_SHADOW_STALLED_AFTER_MS,
	toV2SmartAlertsShadow,
} from "./smart-alerts.http"
import { ApiV2RateLimiterAllowAllLayer } from "./v2-test-support"

/** `/v2/smart_alerts/shadow` over an embedded PGlite: what the worker reported is what an org reads. */

const createdDbs: TestDb[] = []
afterEach(() => cleanupTestDbs(createdDbs))

const ORG = Schema.decodeSync(OrgId)("org_shadow_e2e")
const OTHER_ORG = Schema.decodeSync(OrgId)("org_shadow_other")
const USER = Schema.decodeSync(UserId)("user_shadow_e2e")

const NO_COUNTS = {
	page: 0,
	update: 0,
	warn: 0,
	held: 0,
	database_review: 0,
	recurrence_review: 0,
	diagnostic: 0,
}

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
			MAPLE_INGEST_KEY_ENCRYPTION_KEY: Buffer.alloc(32, 1).toString("base64"),
			MAPLE_INGEST_KEY_LOOKUP_HMAC_KEY: "maple-test-lookup-secret",
			INTERNAL_SERVICE_TOKEN: "test-internal-token",
		}),
	)

const makeHarness = () => {
	const testDb = createTestDb(createdDbs)
	const audit = makeMemoryAuditLog()
	const envLive = Env.layer.pipe(Layer.provide(testConfig()))
	const servicesLive = Layer.mergeAll(
		ApiKeysService.layer,
		AuthService.layer,
		DashboardPersistenceService.layer,
		SharedDashboardService.layer,
		SmartAlertsShadowService.layer,
	).pipe(Layer.provideMerge(Layer.mergeAll(envLive, testDb.layer)))

	const routes = HttpApiBuilder.layer(HttpApi.make("MapleApiV2").add(MapleApiV2.groups.smartAlerts)).pipe(
		Layer.provide(HttpV2SmartAlertsLive),
		Layer.provide(V2TransportErrorBoundaryLive),
		Layer.provideMerge(ApiAuthorizationV2Live),
		Layer.provideMerge(Layer.succeed(AuditLogService, audit)),
		Layer.provideMerge(ApiV2RateLimiterAllowAllLayer),
		Layer.provideMerge(servicesLive),
	)
	const { handler, dispose: disposeHandler } = HttpRouter.toWebHandler(
		routes.pipe(Layer.provide(HttpServer.layerServices)),
		{ disableLogger: true },
	)
	const runtime = ManagedRuntime.make(servicesLive)

	const request = async (path: string, token?: string, put?: unknown) => {
		const body = Option.fromUndefinedOr(put)
		const response = await handler(
			new Request(`http://maple.test${path}`, {
				method: Option.isSome(body) ? "PUT" : "GET",
				headers: {
					...Option.match(Option.fromUndefinedOr(token), {
						onNone: () => undefined,
						onSome: (value) => ({ authorization: `Bearer ${value}` }),
					}),
					...(Option.isSome(body) ? { "content-type": "application/json" } : undefined),
				},
				...Option.match(body, {
					onNone: () => undefined,
					onSome: (value) => ({ body: JSON.stringify(value) }),
				}),
			}),
			Context.empty(),
		)
		const text = await response.text()
		return { status: response.status, body: text.length === 0 ? null : JSON.parse(text) }
	}

	const bootstrapKey = (scopes?: ReadonlyArray<string>) =>
		runtime.runPromise(
			Effect.gen(function* () {
				const service = yield* ApiKeysService
				return yield* service.create(ORG, USER, {
					name: "shadow-test",
					...Option.match(Option.fromUndefinedOr(scopes), {
						onNone: () => undefined,
						onSome: (value) => ({ scopes: value }),
					}),
				})
			}),
		)

	const report = (orgId: OrgId, sent: SmartAlertsShadowReport) =>
		runtime.runPromise(
			Effect.gen(function* () {
				const service = yield* SmartAlertsShadowService
				return yield* service.recordReport(orgId, sent)
			}),
		)

	/** A destination of `orgId`, as its public id. */
	const addDestination = (orgId: OrgId, uuid: string) =>
		runtime.runPromise(
			Effect.gen(function* () {
				const database = yield* Database
				const id = Schema.decodeSync(AlertDestinationId)(uuid)
				yield* database.execute((db) =>
					db.run(
						PG.insertInto(AlertDestinations).values({
							id,
							orgId,
							name: uuid,
							type: "webhook",
							enabled: true,
							configJson: { url: "https://example.test/hook" },
							secretCiphertext: "test",
							secretIv: "test",
							secretTag: "test",
							createdAt: 0,
							updatedAt: 0,
							createdBy: "user_test",
							updatedBy: "user_test",
						}),
					),
				)
				return Schema.encodeSync(AlertDestinationPublicId)(id)
			}),
		)

	return {
		request,
		bootstrapKey,
		report,
		addDestination,
		/** The actions recorded for `ORG`, oldest first. */
		auditActions: () =>
			Effect.runPromise(
				Effect.map(audit.list(ORG, { limit: 50, offset: 0 }), (entries) =>
					Arr.reverse(Arr.map(entries, (entry) => entry.action)),
				),
			),
		dispose: async () => {
			await disposeHandler()
			await runtime.dispose()
		},
	}
}

const through = Math.floor(DateTime.toEpochMillis(DateTime.nowUnsafe()) / 60000) * 60 - 120
const iso = (seconds: number) => DateTime.formatIso(DateTime.makeUnsafe(seconds * 1000))
const sent = (overrides: Partial<SmartAlertsShadowReport> = {}): SmartAlertsShadowReport => ({
	through,
	warmupMinutes: 120,
	version: "25.0.0-shadow.1",
	events: [
		{ minute: through - 60, decision: "warn", service: "checkout-api", reason: "database_latency" },
		{ minute: through - 120, decision: "held", service: "checkout-api", reason: "low_traffic" },
		{ minute: through - 180, decision: "warn", service: "ingest", reason: "error_rate" },
	],
	...overrides,
})

describe("v2 smart alerts shadow", () => {
	it("reads waiting and an empty list for an org nothing was reported on", async () => {
		const harness = makeHarness()
		try {
			const key = await harness.bootstrapKey()
			await harness.report(OTHER_ORG, sent())

			const status = await harness.request("/v2/smart_alerts/shadow", key.secret)
			expect(status.status).toBe(200)
			expect(status.body).toEqual({
				object: "smart_alerts_shadow",
				status: "waiting",
				processed_through: null,
				warmup_minutes: 0,
				warmup_required_minutes: 120,
				version: null,
				reported_at: null,
				decision_counts: NO_COUNTS,
			})

			const listed = await harness.request("/v2/smart_alerts/shadow/decisions", key.secret)
			expect(listed.status).toBe(200)
			expect(listed.body).toEqual({ object: "list", data: [], has_more: false, next_cursor: null })
		} finally {
			await harness.dispose()
		}
	})

	it("reads what the worker reported: status, counts, and decisions newest minute first", async () => {
		const harness = makeHarness()
		try {
			const key = await harness.bootstrapKey()
			await harness.report(ORG, sent())

			const status = await harness.request("/v2/smart_alerts/shadow", key.secret)
			expect(status.status).toBe(200)
			expect(status.body).toMatchObject({
				object: "smart_alerts_shadow",
				status: "scoring",
				processed_through: iso(through),
				warmup_minutes: 120,
				warmup_required_minutes: 120,
				version: "25.0.0-shadow.1",
				decision_counts: { ...NO_COUNTS, warn: 2, held: 1 },
			})
			expect(Date.parse(status.body.reported_at)).toBeGreaterThan(through * 1000)

			const listed = await harness.request("/v2/smart_alerts/shadow/decisions", key.secret)
			expect(listed.status).toBe(200)
			expect(listed.body.has_more).toBe(false)
			expect(listed.body.data).toEqual([
				{
					object: "smart_alerts_shadow.decision",
					minute: iso(through - 60),
					decision: "warn",
					service_name: "checkout-api",
					reason: "database_latency",
					recorded_at: status.body.reported_at,
					notified_at: null,
				},
				{
					object: "smart_alerts_shadow.decision",
					minute: iso(through - 120),
					decision: "held",
					service_name: "checkout-api",
					reason: "low_traffic",
					recorded_at: status.body.reported_at,
					notified_at: null,
				},
				{
					object: "smart_alerts_shadow.decision",
					minute: iso(through - 180),
					decision: "warn",
					service_name: "ingest",
					reason: "error_rate",
					recorded_at: status.body.reported_at,
					notified_at: null,
				},
			])
		} finally {
			await harness.dispose()
		}
	})

	it("filters by decision kind and pages with the cursor", async () => {
		const harness = makeHarness()
		try {
			const key = await harness.bootstrapKey()
			await harness.report(ORG, sent())
			const services = (body: { data: ReadonlyArray<{ service_name: string }> }) =>
				Arr.map(body.data, (row) => row.service_name)

			const first = await harness.request(
				"/v2/smart_alerts/shadow/decisions?decision=warn&limit=1",
				key.secret,
			)
			expect(first.status).toBe(200)
			expect(services(first.body)).toEqual(["checkout-api"])
			expect(first.body.has_more).toBe(true)

			const second = await harness.request(
				`/v2/smart_alerts/shadow/decisions?decision=warn&limit=1&cursor=${encodeURIComponent(first.body.next_cursor)}`,
				key.secret,
			)
			expect(services(second.body)).toEqual(["ingest"])
			expect(second.body.has_more).toBe(false)

			const unknown = await harness.request(
				"/v2/smart_alerts/shadow/decisions?decision=silence",
				key.secret,
			)
			expect(unknown.status).toBe(400)
		} finally {
			await harness.dispose()
		}
	})

	it("reads warming up until the worker holds enough history", async () => {
		const harness = makeHarness()
		try {
			const key = await harness.bootstrapKey()
			await harness.report(ORG, sent({ warmupMinutes: 45, events: [] }))
			const status = await harness.request("/v2/smart_alerts/shadow", key.secret)
			expect(status.body).toMatchObject({ status: "warming_up", warmup_minutes: 45 })
		} finally {
			await harness.dispose()
		}
	})

	it("refuses a caller without a credential and a key restricted to other resources", async () => {
		const harness = makeHarness()
		try {
			const restricted = await harness.bootstrapKey(["traces:read"])
			for (const path of ["/v2/smart_alerts/shadow", "/v2/smart_alerts/shadow/decisions"]) {
				expect((await harness.request(path)).status).toBe(401)
				expect((await harness.request(path, restricted.secret)).status).toBe(403)
			}
		} finally {
			await harness.dispose()
		}
	})

	it("saves where pages and warnings go and reads it back", async () => {
		const harness = makeHarness()
		try {
			const key = await harness.bootstrapKey()
			const path = "/v2/smart_alerts/settings"
			expect((await harness.request(path, key.secret)).body).toEqual({
				object: "smart_alerts_settings",
				page_destination_ids: [],
				warning_destination_ids: [],
				updated_at: null,
			})
			const pager = await harness.addDestination(ORG, "00000000-0000-4000-8000-000000000001")
			const channel = await harness.addDestination(ORG, "00000000-0000-4000-8000-000000000002")
			const saved = await harness.request(path, key.secret, {
				page_destination_ids: [pager, channel],
				warning_destination_ids: [channel],
			})
			expect(saved.status).toBe(200)
			expect(saved.body).toMatchObject({
				object: "smart_alerts_settings",
				page_destination_ids: [pager, channel],
				warning_destination_ids: [channel],
			})
			expect(typeof saved.body.updated_at).toBe("string")
			expect((await harness.request(path, key.secret)).body).toEqual(saved.body)
			// Reads leave no entry here; the one change does.
			expect(await harness.auditActions()).toEqual(["smart_alerts_settings.updated"])
		} finally {
			await harness.dispose()
		}
	})

	it("refuses another org's destination, a malformed id, and a caller who may not manage alerts", async () => {
		const harness = makeHarness()
		try {
			const key = await harness.bootstrapKey()
			const path = "/v2/smart_alerts/settings"
			const theirs = await harness.addDestination(OTHER_ORG, "00000000-0000-4000-8000-000000000003")
			const foreign = await harness.request(path, key.secret, {
				page_destination_ids: [],
				warning_destination_ids: [theirs],
			})
			expect(foreign.status).toBe(400)
			expect(foreign.body.error).toMatchObject({
				code: "parameter_invalid",
				param: "warning_destination_ids",
			})
			const malformed = await harness.request(path, key.secret, {
				page_destination_ids: ["not-a-destination"],
				warning_destination_ids: [],
			})
			expect(malformed.status).toBe(400)
			const settings = { page_destination_ids: [], warning_destination_ids: [] }
			expect((await harness.request(path, undefined, settings)).status).toBe(401)
			const readOnly = await harness.bootstrapKey(["traces:read"])
			expect((await harness.request(path, readOnly.secret, settings)).status).toBe(403)
			// One more of the org's own destinations than a list may hold.
			const own = await Promise.all(
				Arr.makeBy(SMART_ALERTS_MAX_DESTINATIONS + 1, (index) =>
					harness.addDestination(ORG, `00000000-0000-4000-8000-0000000001${index + 10}`),
				),
			)
			const allowed = { page_destination_ids: Arr.take(own, SMART_ALERTS_MAX_DESTINATIONS) }
			expect(
				(await harness.request(path, key.secret, { ...allowed, warning_destination_ids: [] })).status,
			).toBe(200)
			const tooMany = await harness.request(path, key.secret, {
				page_destination_ids: own,
				warning_destination_ids: [],
			})
			expect(tooMany.status).toBe(400)
			// None of the refused ones changed what the allowed save stored.
			expect((await harness.request(path, key.secret)).body.page_destination_ids).toEqual(
				allowed.page_destination_ids,
			)
		} finally {
			await harness.dispose()
		}
	})

	it("reads stalled once no report has arrived for ten minutes, whatever the warm-up", () => {
		const reportedAtMs = through * 1000
		const state = { processedThroughMs: reportedAtMs, version: "25.0.0-shadow.1", reportedAtMs }
		const at = (warmupMinutes: number, sinceReportMs: number) =>
			toV2SmartAlertsShadow(
				{ state: { ...state, warmupMinutes }, counts: NO_COUNTS },
				reportedAtMs + sinceReportMs,
			).status
		expect(at(120, SMART_ALERTS_SHADOW_STALLED_AFTER_MS)).toBe("scoring")
		expect(at(120, SMART_ALERTS_SHADOW_STALLED_AFTER_MS + 1)).toBe("stalled")
		expect(at(30, SMART_ALERTS_SHADOW_STALLED_AFTER_MS + 1)).toBe("stalled")
		expect(at(119, 0)).toBe("warming_up")
		expect(toV2SmartAlertsShadow({ state: null, counts: NO_COUNTS }, reportedAtMs).status).toBe("waiting")
	})
})
