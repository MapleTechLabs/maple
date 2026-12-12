import { afterEach, assert, describe, it } from "@effect/vitest"
import {
	ConfigProvider,
	Effect,
	Exit,
	Layer,
	Logger,
	Option,
	Ref,
	Result,
	Schema,
	Array as Arr,
	String as Str,
} from "effect"
import { HttpClient, type HttpClientRequest, HttpClientResponse } from "effect/http"
import { TestClock } from "effect/testing"
import { BillingCustomer, OrgId, UserId } from "@maple/domain/http"
import { AlertDestinationId, UptimeIntervalSeconds, UptimeMonitorId } from "@maple/primitives"
import {
	type UptimeCertificate,
	UPTIME_MAX_BODY_LENGTH,
	UPTIME_MAX_ERROR_LENGTH,
	UPTIME_MAX_URL_LENGTH,
	UPTIME_USER_AGENT,
	UptimeCheckReport,
	type UptimeMonitorConfig,
	StoredUptimeMonitorConfig,
	type UptimeStep,
} from "@maple/domain/uptime"
import { Env } from "@maple/backend/platform/Env"
import { sealSecret, secretKeyringFromEnv } from "@maple/backend/platform/SecretBox"
import { uptimeMonitorHeadersSlot } from "@maple/backend/platform/secret-slots"
import {
	cleanupTestDbs,
	createTestDb,
	executeSql,
	queryFirstRow,
	type TestDb,
} from "@maple/backend/testing/test-pglite"
import { Database } from "@maple/backend/platform/DatabaseLive"
import {
	UptimeMonitorAllowance,
	uptimeMonitorLimit,
	type UptimeMonitorAllowanceApi,
} from "./UptimeMonitorAllowance"
import { UptimeAlertSource } from "./UptimeAlertSource"
import { UptimeMonitorsService } from "./UptimeMonitorsService"

const trackedDbs: TestDb[] = []
afterEach(() => cleanupTestDbs(trackedDbs))

const ORG = Schema.decodeSync(OrgId)("org_uptime")
const OTHER_ORG = Schema.decodeSync(OrgId)("org_uptime_other")
const USER = Schema.decodeSync(UserId)("user_uptime")

const repeat = (text: string, count: number) => Str.repeat(count)(text)
const tokenOf = (url: string) =>
	Str.slice(Option.match(Str.lastIndexOf("/")(url), { onNone: () => 0, onSome: (index) => index + 1 }))(url)
const UNKNOWN_ID = UptimeMonitorId.make("00000000-0000-4000-8000-000000000000")

const config = () =>
	ConfigProvider.layer(
		ConfigProvider.fromUnknown({
			PORT: "3472",
			MCP_PORT: "3473",
			TINYBIRD_HOST: "https://api.tinybird.co",
			TINYBIRD_TOKEN: "test-token",
			MAPLE_AUTH_MODE: "self_hosted",
			MAPLE_ROOT_PASSWORD: "test-root-password",
			MAPLE_DEFAULT_ORG_ID: "default",
			MAPLE_API_BASE_URL: "https://api.maple.test/",
			MAPLE_INGEST_KEY_ENCRYPTION_KEY: Buffer.alloc(32, 9).toString("base64"),
			MAPLE_INGEST_KEY_LOOKUP_HMAC_KEY: "maple-test-lookup-secret",
		}),
	)

interface Respond {
	readonly status: number
	readonly body: string
}

const fakeHttp = (respond: Respond, sent: Array<HttpClientRequest.HttpClientRequest> = []) =>
	Layer.succeed(
		HttpClient.HttpClient,
		HttpClient.make((request) =>
			Effect.sync(() =>
				HttpClientResponse.fromWeb(
					request,
					new Response(respond.body, {
						status: respond.status,
						headers: { "content-type": "text/plain" },
					}),
				),
			).pipe(Effect.tap(() => Effect.sync(() => void sent.push(request)))),
		),
	)

const makeLayer = (
	testDb: TestDb,
	options: {
		readonly allowance?: Layer.Layer<UptimeMonitorAllowance>
		readonly respond?: Respond
		/** Collects every request the HTTP client is handed. */
		readonly sent?: Array<HttpClientRequest.HttpClientRequest>
		readonly database?: Layer.Layer<Database>
	} = {},
) =>
	Layer.effect(UptimeMonitorsService, UptimeMonitorsService.make).pipe(
		Layer.provide(options.allowance ?? UptimeMonitorAllowance.unmetered),
		Layer.provide(fakeHttp(options.respond ?? { status: 200, body: "ok" }, options.sent)),
		Layer.provide(options.database ?? testDb.layer),
		Layer.provide(Env.layer),
		Layer.provide(config()),
	)

/**
 * A Database that, once armed, runs `hook` just before its `calls`th execute: a write that lands
 * between a service method's read and its write.
 */
const racingDatabase = (testDb: TestDb) =>
	Effect.gen(function* () {
		const countdown = yield* Ref.make(0)
		const hook = yield* Ref.make<Effect.Effect<void>>(Effect.void)
		const layer = Layer.effect(
			Database,
			Effect.gen(function* () {
				const inner = yield* Database
				return {
					execute: (fn) =>
						Ref.modify(countdown, (n) => [n, n > 0 ? n - 1 : n] as const).pipe(
							Effect.flatMap((n) => (n === 1 ? Effect.flatten(Ref.get(hook)) : Effect.void)),
							Effect.andThen(inner.execute(fn)),
						),
				}
			}),
		).pipe(Layer.provide(testDb.layer))
		const arm = (calls: number, effect: Effect.Effect<void>) =>
			Ref.set(hook, effect).pipe(Effect.andThen(Ref.set(countdown, calls)))
		return { layer, arm }
	})

type HttpMonitorConfig = Extract<UptimeMonitorConfig, { readonly _tag: "http" }>

const httpConfig = (
	url = "https://status.example.com/health",
	overrides: Partial<Omit<HttpMonitorConfig, "_tag" | "url">> = {},
): HttpMonitorConfig => ({
	_tag: "http",
	url,
	method: "GET",
	headers: {},
	assertions: [{ _tag: "status", op: "is", value: "2xx" }],
	timeoutMs: 5000,
	...overrides,
})

const heartbeatConfig: UptimeMonitorConfig = {
	_tag: "heartbeat",
	schedule: { _tag: "interval", seconds: 300 },
	graceSeconds: 60,
}

const report = (monitorId: UptimeMonitorId, checkedAt: number, ok: boolean) =>
	new UptimeCheckReport({
		monitorId,
		checkedAt,
		ok,
		durationMs: 120,
		statusCode: ok ? 200 : 503,
		error: ok ? null : "Status 503, expected 2xx",
		traceId: null,
	})

/** A report read against the monitor's current settings, with `certificate` when given. */
const current = (
	monitorId: UptimeMonitorId,
	checkedAt: number,
	ok: boolean,
	certificate?: UptimeCertificate,
) =>
	Effect.gen(function* () {
		const service = yield* UptimeMonitorsService
		const target = Arr.findFirst(yield* service.listProbeTargets, (row) => row.id === monitorId)
		return new UptimeCheckReport({
			...report(monitorId, checkedAt, ok),
			...(certificate === undefined ? undefined : { certificate }),
			...Option.match(target, {
				onNone: () => undefined,
				onSome: (row) => ({ targetRevision: row.revision }),
			}),
		})
	})

const createHttp = (name: string, extra: { readonly failuresToDown?: number; readonly orgId?: OrgId } = {}) =>
	Effect.gen(function* () {
		const service = yield* UptimeMonitorsService
		return yield* service.create(extra.orgId ?? ORG, {
			name,
			kind: "http",
			config: httpConfig(),
			intervalSeconds: UptimeIntervalSeconds.make(60),
			...(extra.failuresToDown === undefined ? undefined : { failuresToDown: extra.failuresToDown }),
			createdBy: USER,
		})
	})

describe("UptimeMonitorsService", () => {
	it.effect("creates, lists, updates, pauses, resumes and deletes a monitor", () => {
		const testDb = createTestDb(trackedDbs)
		return Effect.gen(function* () {
			const service = yield* UptimeMonitorsService
			const created = yield* createHttp("API health")
			assert.strictEqual(created.state.status, "pending")
			assert.strictEqual(created.failuresToDown, 2)
			assert.isNull(created.heartbeatUrl)
			const other = yield* createHttp("Elsewhere", { orgId: OTHER_ORG })

			const listed = yield* service.list(ORG)
			assert.deepStrictEqual(
				Arr.map(listed, (monitor) => monitor.name),
				["API health"],
			)

			const renamed = yield* service.update(ORG, created.id, {
				name: "API",
				failuresToDown: 3,
				updatedBy: USER,
			})
			assert.strictEqual(renamed.name, "API")
			assert.strictEqual(renamed.failuresToDown, 3)

			const paused = yield* service.update(ORG, created.id, { enabled: false, updatedBy: USER })
			assert.isFalse(paused.enabled)
			assert.strictEqual(paused.state.status, "paused")
			// The scraper stops probing a paused monitor; other orgs' monitors are unaffected.
			const targets = yield* service.listProbeTargets
			assert.deepStrictEqual(
				Arr.map(targets, (target) => target.id),
				[other.id],
			)

			const resumed = yield* service.update(ORG, created.id, { enabled: true, updatedBy: USER })
			assert.strictEqual(resumed.state.status, "pending")

			assert.strictEqual(yield* service.delete(ORG, created.id), created.id)
			const gone = yield* Effect.exit(service.get(ORG, created.id))
			assert.isTrue(Exit.isFailure(gone))
			const again = yield* Effect.flip(service.delete(ORG, created.id))
			assert.strictEqual(again._tag, "@maple/http/errors/UptimeMonitorNotFoundError")
		}).pipe(Effect.provide(makeLayer(testDb)))
	})

	it.effect("refuses configs that do not match the kind or reach private hosts", () => {
		const testDb = createTestDb(trackedDbs)
		return Effect.gen(function* () {
			const service = yield* UptimeMonitorsService
			const attempt = (kind: "http" | "tcp" | "dns", monitorConfig: UptimeMonitorConfig) =>
				Effect.flip(service.create(ORG, { name: "x", kind, config: monitorConfig, createdBy: USER }))

			const mismatch = yield* attempt("tcp", httpConfig())
			assert.strictEqual(mismatch._tag, "@maple/http/errors/UptimeMonitorValidationError")
			const privateUrl = yield* attempt("http", httpConfig("http://169.254.169.254/latest"))
			assert.strictEqual(privateUrl._tag, "@maple/http/errors/UptimeMonitorValidationError")
			const privateTcp = yield* attempt("tcp", {
				_tag: "tcp",
				host: "10.0.0.5",
				port: 5432,
				timeoutMs: 5000,
			})
			assert.strictEqual(privateTcp._tag, "@maple/http/errors/UptimeMonitorValidationError")
			const localDns = yield* attempt("dns", {
				_tag: "dns",
				hostname: "db.internal",
				recordType: "A",
				timeoutMs: 5000,
			})
			assert.strictEqual(localDns._tag, "@maple/http/errors/UptimeMonitorValidationError")
			assert.deepStrictEqual(yield* service.list(ORG), [])
		}).pipe(Effect.provide(makeLayer(testDb)))
	})

	it.effect(
		"keeps the last certificate through a failed check that read none, and drops it on a success without one",
		() => {
			const testDb = createTestDb(trackedDbs)
			return Effect.gen(function* () {
				const service = yield* UptimeMonitorsService
				const monitor = yield* createHttp("API")
				const certificate = { expiresAt: 9_000_000, subject: "api.example.com", issuer: "R11" }
				const certificateNow = () =>
					Effect.map(service.get(ORG, monitor.id), (read) => read.state.lastCheck?.certificate)

				yield* service.recordChecks([yield* current(monitor.id, 1_000, true, certificate)])
				assert.deepStrictEqual(yield* certificateNow(), certificate)
				// An expired certificate fails the handshake before it can be read.
				yield* service.recordChecks([yield* current(monitor.id, 2_000, false)])
				assert.deepStrictEqual(yield* certificateNow(), certificate)
				// The URL moved to http://: a passing check with no certificate has none.
				yield* service.recordChecks([yield* current(monitor.id, 3_000, true)])
				assert.isUndefined(yield* certificateNow())
			}).pipe(Effect.provide(makeLayer(testDb)))
		},
	)

	it.effect("folds a retried batch in order: a renewal before a failure is kept", () => {
		const testDb = createTestDb(trackedDbs)
		return Effect.gen(function* () {
			const service = yield* UptimeMonitorsService
			const monitor = yield* createHttp("API")
			const expiring = { expiresAt: 1_000_000, subject: "api.example.com", issuer: "R11" }
			const renewed = { ...expiring, expiresAt: 9_000_000 }
			yield* service.recordChecks([yield* current(monitor.id, 1_000, true, expiring)])
			// The API was away: a renewal and then a refused connection arrive together.
			yield* service.recordChecks([
				yield* current(monitor.id, 2_000, true, renewed),
				report(monitor.id, 3_000, false),
			])
			const read = yield* service.get(ORG, monitor.id)
			assert.deepStrictEqual(read.state.lastCheck?.certificate, renewed)
		}).pipe(Effect.provide(makeLayer(testDb)))
	})

	it.effect("forgets the certificate when the monitored origin changes, and only then", () => {
		const testDb = createTestDb(trackedDbs)
		return Effect.gen(function* () {
			const service = yield* UptimeMonitorsService
			const monitor = yield* createHttp("API")
			const certificate = { expiresAt: 9_000_000, subject: "status.example.com", issuer: "R11" }
			const certificateNow = () =>
				Effect.map(service.get(ORG, monitor.id), (read) => read.state.lastCheck?.certificate)
			yield* service.recordChecks([yield* current(monitor.id, 1_000, true, certificate)])

			// Same origin, another path: the certificate still stands.
			yield* service.update(ORG, monitor.id, {
				config: httpConfig("https://status.example.com/ready"),
				updatedBy: USER,
			})
			assert.deepStrictEqual(yield* certificateNow(), certificate)
			// Another host: its certificate is not this one.
			yield* service.update(ORG, monitor.id, {
				config: httpConfig("https://new.example.com/health"),
				updatedBy: USER,
			})
			assert.isUndefined(yield* certificateNow())
			const read = yield* service.get(ORG, monitor.id)
			assert.strictEqual(read.state.lastCheck?.at, 1_000)
		}).pipe(Effect.provide(makeLayer(testDb)))
	})

	it.effect("ignores a certificate from a report that names no target revision", () => {
		const testDb = createTestDb(trackedDbs)
		return Effect.gen(function* () {
			const service = yield* UptimeMonitorsService
			const monitor = yield* createHttp("API")
			const old = { expiresAt: 9_000_000, subject: "status.example.com", issuer: "R11" }
			yield* service.recordChecks([yield* current(monitor.id, 1_000, true, old)])
			yield* TestClock.setTime(10_000)
			yield* service.update(ORG, monitor.id, {
				config: httpConfig("https://new.example.com/health"),
				updatedBy: USER,
			})
			// No revision (a target from an API that predates it): which host it probed is unknown.
			yield* service.recordChecks([
				new UptimeCheckReport({ ...report(monitor.id, 5_000, true), certificate: old }),
			])
			const read = yield* service.get(ORG, monitor.id)
			assert.strictEqual(read.state.lastCheck?.at, 5_000)
			assert.isUndefined(read.state.lastCheck?.certificate)
		}).pipe(Effect.provide(makeLayer(testDb)))
	})

	it.effect(
		"ignores the certificate of a check the scraper ran from a target cached before the edit",
		() => {
			const testDb = createTestDb(trackedDbs)
			return Effect.gen(function* () {
				const service = yield* UptimeMonitorsService
				const monitor = yield* createHttp("API")
				const [before] = yield* service.listProbeTargets
				const old = { expiresAt: 9_000_000, subject: "status.example.com", issuer: "R11" }
				yield* TestClock.setTime(10_000)
				yield* service.update(ORG, monitor.id, {
					config: httpConfig("https://new.example.com/health"),
					updatedBy: USER,
				})
				const [after] = yield* service.listProbeTargets
				assert.isAbove(after?.revision ?? 0, before?.revision ?? 0)
				// Started after the edit, but against the target the scraper had cached.
				yield* service.recordChecks([
					new UptimeCheckReport({
						...report(monitor.id, 20_000, true),
						certificate: old,
						targetRevision: before?.revision ?? 0,
					}),
				])
				const stale = yield* service.get(ORG, monitor.id)
				assert.strictEqual(stale.state.lastCheck?.at, 20_000)
				assert.isUndefined(stale.state.lastCheck?.certificate)
				const renewed = { ...old, subject: "new.example.com" }
				yield* service.recordChecks([
					new UptimeCheckReport({
						...report(monitor.id, 30_000, true),
						certificate: renewed,
						targetRevision: after?.revision ?? 0,
					}),
				])
				const current = yield* service.get(ORG, monitor.id)
				assert.deepStrictEqual(current.state.lastCheck?.certificate, renewed)
			}).pipe(Effect.provide(makeLayer(testDb)))
		},
	)

	it.effect("forgets the certificate when an origin change also resumes the monitor", () => {
		const testDb = createTestDb(trackedDbs)
		return Effect.gen(function* () {
			const service = yield* UptimeMonitorsService
			const monitor = yield* createHttp("API")
			const certificate = { expiresAt: 9_000_000, subject: "status.example.com", issuer: "R11" }
			yield* service.recordChecks([yield* current(monitor.id, 1_000, true, certificate)])
			yield* service.update(ORG, monitor.id, { enabled: false, updatedBy: USER })
			const resumed = yield* service.update(ORG, monitor.id, {
				enabled: true,
				config: httpConfig("https://new.example.com/health"),
				updatedBy: USER,
			})
			assert.isUndefined(resumed.state.lastCheck?.certificate)
		}).pipe(Effect.provide(makeLayer(testDb)))
	})

	it.effect("refuses an alert group key as a service name", () => {
		const testDb = createTestDb(trackedDbs)
		return Effect.gen(function* () {
			const service = yield* UptimeMonitorsService
			const created = yield* Effect.flip(
				service.create(ORG, {
					name: "API",
					kind: "http",
					config: httpConfig(),
					serviceName: "__tls_certificate__",
					createdBy: USER,
				}),
			)
			assert.strictEqual(created.message, "'__tls_certificate__' is reserved and cannot name a service")
			const monitor = yield* createHttp("API")
			const updated = yield* Effect.flip(
				service.update(ORG, monitor.id, { serviceName: "__total__", updatedBy: USER }),
			)
			assert.strictEqual(updated.message, "'__total__' is reserved and cannot name a service")
		}).pipe(Effect.provide(makeLayer(testDb)))
	})

	it.effect("goes down after failures_to_down failures in a row and recovers on a success", () => {
		const testDb = createTestDb(trackedDbs)
		return Effect.gen(function* () {
			const service = yield* UptimeMonitorsService
			const monitor = yield* createHttp("API", { failuresToDown: 2 })

			// One failure is not enough to go down.
			assert.strictEqual(yield* service.recordChecks([report(monitor.id, 1_000, false)]), 1)
			const once = yield* service.get(ORG, monitor.id)
			assert.strictEqual(once.state.status, "pending")
			assert.strictEqual(once.state.consecutiveFailures, 1)

			yield* service.recordChecks([report(monitor.id, 2_000, false)])
			const down = yield* service.get(ORG, monitor.id)
			assert.strictEqual(down.state.status, "down")
			assert.strictEqual(down.state.statusChangedAt, 2_000)
			assert.strictEqual(down.state.lastCheck?.error, "Status 503, expected 2xx")

			yield* service.recordChecks([report(monitor.id, 3_000, true)])
			const up = yield* service.get(ORG, monitor.id)
			assert.strictEqual(up.state.status, "up")
			assert.strictEqual(up.state.consecutiveFailures, 0)
			assert.strictEqual(up.state.statusChangedAt, 3_000)
			assert.deepStrictEqual(
				Arr.map(up.state.recent, (check) => [check.at, check.ok]),
				[
					[1_000, false],
					[2_000, false],
					[3_000, true],
				],
			)
		}).pipe(Effect.provide(makeLayer(testDb)))
	})

	it.effect("counts checks per UTC day and marks pages showing a monitor whose status flipped", () => {
		const testDb = createTestDb(trackedDbs)
		const day1 = Date.UTC(2026, 9, 27, 23, 59)
		const day2 = Date.UTC(2026, 9, 28, 0, 1)
		return Effect.gen(function* () {
			const service = yield* UptimeMonitorsService
			const monitor = yield* createHttp("API", { failuresToDown: 1 })
			yield* Effect.promise(() =>
				executeSql(
					testDb,
					`INSERT INTO status_pages (id, org_id, name, slug, created_by, created_at, updated_at)
					 VALUES ('11111111-1111-4111-8111-111111111111', $1, 'Acme', 'acme', $2, now(), now())`,
					[ORG, USER],
				).then(() =>
					executeSql(
						testDb,
						`INSERT INTO status_page_components (id, org_id, page_id, name, monitor_id, created_at, updated_at)
						 VALUES ('22222222-2222-4222-8222-222222222222', $1, '11111111-1111-4111-8111-111111111111', 'API', $2, now(), now())`,
						[ORG, monitor.id],
					),
				),
			)
			const revision = () =>
				Effect.promise(() =>
					queryFirstRow<{ revision: string }>(testDb, `SELECT revision::text FROM status_pages`),
				).pipe(Effect.map((row) => row?.revision))

			yield* service.recordChecks([
				report(monitor.id, day1 - 60_000, true),
				report(monitor.id, day1, false),
			])
			// Up then down: the flip marks the page.
			assert.strictEqual(yield* revision(), "2")
			yield* service.recordChecks([report(monitor.id, day2, false)])
			// Still down: nothing new to publish.
			assert.strictEqual(yield* revision(), "2")
			// A retried batch is not counted twice.
			yield* service.recordChecks([report(monitor.id, day2, false)])

			const rows = yield* Effect.promise(() =>
				testDb.pglite.query<{ day: string; checks: number; failures: number; down_checks: number }>(
					`SELECT day, checks, failures, down_checks FROM uptime_monitor_daily ORDER BY day`,
				),
			)
			assert.deepStrictEqual(rows.rows, [
				{ day: "2026-10-27", checks: 2, failures: 1, down_checks: 1 },
				{ day: "2026-10-28", checks: 1, failures: 1, down_checks: 1 },
			])
		}).pipe(Effect.provide(makeLayer(testDb)))
	})

	it.effect("marks pages showing a monitor when it is paused, resumed or deleted", () => {
		const testDb = createTestDb(trackedDbs)
		return Effect.gen(function* () {
			const service = yield* UptimeMonitorsService
			const monitor = yield* createHttp("API", { failuresToDown: 1 })
			yield* Effect.promise(() =>
				executeSql(
					testDb,
					`INSERT INTO status_pages (id, org_id, name, slug, created_by, created_at, updated_at)
					 VALUES ('11111111-1111-4111-8111-111111111111', $1, 'Acme', 'acme', $2, now(), now())`,
					[ORG, USER],
				).then(() =>
					executeSql(
						testDb,
						`INSERT INTO status_page_components (id, org_id, page_id, name, monitor_id, created_at, updated_at)
						 VALUES ('22222222-2222-4222-8222-222222222222', $1, '11111111-1111-4111-8111-111111111111', 'API', $2, now(), now())`,
						[ORG, monitor.id],
					),
				),
			)
			const revision = () =>
				Effect.promise(() =>
					queryFirstRow<{ revision: string }>(testDb, `SELECT revision::text FROM status_pages`),
				).pipe(Effect.map((row) => row?.revision))

			yield* service.update(ORG, monitor.id, { enabled: false, updatedBy: USER })
			assert.strictEqual(yield* revision(), "2")
			yield* service.update(ORG, monitor.id, { enabled: true, updatedBy: USER })
			assert.strictEqual(yield* revision(), "3")
			yield* service.delete(ORG, monitor.id)
			assert.strictEqual(yield* revision(), "4")
		}).pipe(Effect.provide(makeLayer(testDb)))
	})

	it.effect("records the rest of a batch when a monitor is deleted between the read and the write", () => {
		const testDb = createTestDb(trackedDbs)
		return Effect.gen(function* () {
			// Counts down per `Database.execute`; the call that sees 1 deletes `doomed` first.
			const countdown = yield* Ref.make(0)
			const doomed = yield* Ref.make("")
			const database = Layer.effect(
				Database,
				Effect.gen(function* () {
					const inner = yield* Database
					return {
						execute: (fn) =>
							Ref.modify(countdown, (n) => [n, n > 0 ? n - 1 : n] as const).pipe(
								Effect.flatMap((n) =>
									n === 1
										? Ref.get(doomed).pipe(
												Effect.flatMap((id) =>
													Effect.promise(() =>
														executeSql(
															testDb,
															"DELETE FROM uptime_monitors WHERE id = $1",
															[id],
														),
													),
												),
											)
										: Effect.void,
								),
								Effect.andThen(inner.execute(fn)),
							),
					}
				}),
			).pipe(Layer.provide(testDb.layer))

			const program = Effect.gen(function* () {
				const service = yield* UptimeMonitorsService
				const kept = yield* createHttp("kept", { failuresToDown: 1 })
				const deleted = yield* createHttp("deleted", { failuresToDown: 1 })
				yield* Ref.set(doomed, deleted.id)
				// The read runs at 2, the write at 1: the monitor vanishes in between.
				yield* Ref.set(countdown, 2)
				const applied = yield* service.recordChecks([
					report(kept.id, 1_000, false),
					report(deleted.id, 1_000, false),
				])
				assert.strictEqual(applied, 1)
				assert.strictEqual((yield* service.get(ORG, kept.id)).state.status, "down")
				assert.deepStrictEqual(
					Arr.map(yield* service.list(ORG), (monitor) => monitor.id),
					[kept.id],
				)
			})
			yield* program.pipe(Effect.provide(makeLayer(testDb, { database })))
		})
	})

	it.effect("applies a batch in time order, skipping unknown monitors and replayed reports", () => {
		const testDb = createTestDb(trackedDbs)
		return Effect.gen(function* () {
			const service = yield* UptimeMonitorsService
			const first = yield* createHttp("first", { failuresToDown: 2 })
			const second = yield* createHttp("second", { failuresToDown: 1 })

			const applied = yield* service.recordChecks([
				report(first.id, 2_000, false),
				report(UNKNOWN_ID, 1_500, false),
				report(first.id, 1_000, false),
				report(second.id, 1_000, true),
			])
			assert.strictEqual(applied, 2)
			assert.strictEqual((yield* service.get(ORG, first.id)).state.status, "down")
			assert.strictEqual((yield* service.get(ORG, second.id)).state.status, "up")

			// A retried batch carries checks the state already has: nothing changes.
			assert.strictEqual(yield* service.recordChecks([report(first.id, 2_000, true)]), 0)
			const replayed = yield* service.get(ORG, first.id)
			assert.strictEqual(replayed.state.status, "down")
			assert.strictEqual(replayed.state.recent.length, 2)

			// A paused monitor ignores results that were in flight when it was paused.
			yield* service.update(ORG, second.id, { enabled: false, updatedBy: USER })
			assert.strictEqual(yield* service.recordChecks([report(second.id, 5_000, false)]), 0)
			assert.strictEqual((yield* service.get(ORG, second.id)).state.status, "paused")
		}).pipe(Effect.provide(makeLayer(testDb)))
	})

	it.effect("skips a monitor whose stored state no longer decodes and records the rest", () => {
		const testDb = createTestDb(trackedDbs)
		return Effect.gen(function* () {
			const service = yield* UptimeMonitorsService
			const healthy = yield* createHttp("healthy", { failuresToDown: 1 })
			const corrupt = yield* createHttp("corrupt", { failuresToDown: 1 })
			yield* Effect.promise(() =>
				executeSql(
					testDb,
					`UPDATE uptime_monitor_states SET recent_json = '{"not":"an array"}'::jsonb WHERE monitor_id = $1`,
					[corrupt.id],
				),
			)
			const applied = yield* service.recordChecks([
				report(corrupt.id, 1_000, false),
				report(healthy.id, 1_000, false),
			])
			assert.strictEqual(applied, 1)
			assert.strictEqual((yield* service.get(ORG, healthy.id)).state.status, "down")
		}).pipe(Effect.provide(makeLayer(testDb)))
	})

	it.effect("lists every other probe target when one monitor's stored config no longer decodes", () => {
		const testDb = createTestDb(trackedDbs)
		return Effect.gen(function* () {
			const service = yield* UptimeMonitorsService
			const healthy = yield* createHttp("healthy")
			const corrupt = yield* createHttp("corrupt")
			yield* Effect.promise(() =>
				executeSql(
					testDb,
					`UPDATE uptime_monitors SET config_json = '{"_tag":"http","url":42}'::jsonb WHERE id = $1`,
					[corrupt.id],
				),
			)
			const targets = yield* service.listProbeTargets
			assert.deepStrictEqual(
				Arr.map(targets, (target) => target.id),
				[healthy.id],
			)
		}).pipe(Effect.provide(makeLayer(testDb)))
	})

	it.effect("drops results read before a pause and resume instead of overwriting the resumed state", () => {
		const testDb = createTestDb(trackedDbs)
		return Effect.gen(function* () {
			// Counts down per `Database.execute`; the call that sees 1 pauses and resumes first.
			const countdown = yield* Ref.make(0)
			const target = yield* Ref.make("")
			const database = Layer.effect(
				Database,
				Effect.gen(function* () {
					const inner = yield* Database
					return {
						execute: (fn) =>
							Ref.modify(countdown, (n) => [n, n > 0 ? n - 1 : n] as const).pipe(
								Effect.flatMap((n) =>
									n === 1
										? Ref.get(target).pipe(
												Effect.flatMap((id) =>
													Effect.promise(() =>
														executeSql(
															testDb,
															`UPDATE uptime_monitor_states SET status = 'pending', consecutive_failures = 0,
																consecutive_successes = 0, updated_at = '1970-01-01T00:00:05.000Z'
															WHERE monitor_id = $1`,
															[id],
														),
													),
												),
											)
										: Effect.void,
								),
								Effect.andThen(inner.execute(fn)),
							),
					}
				}),
			).pipe(Layer.provide(testDb.layer))

			const program = Effect.gen(function* () {
				const service = yield* UptimeMonitorsService
				const monitor = yield* createHttp("API", { failuresToDown: 2 })
				yield* service.recordChecks([report(monitor.id, 1_000, false)])
				yield* Ref.set(target, monitor.id)
				// The read sees one failure; the resume lands before the write.
				yield* Ref.set(countdown, 2)
				assert.strictEqual(yield* service.recordChecks([report(monitor.id, 2_000, false)]), 0)
				const resumed = yield* service.get(ORG, monitor.id)
				assert.strictEqual(resumed.state.status, "pending")
				assert.strictEqual(resumed.state.consecutiveFailures, 0)

				// The next batch reads the resumed state and applies normally.
				assert.strictEqual(yield* service.recordChecks([report(monitor.id, 3_000, false)]), 1)
				const after = yield* service.get(ORG, monitor.id)
				assert.strictEqual(after.state.status, "pending")
				assert.strictEqual(after.state.consecutiveFailures, 1)
			})
			yield* program.pipe(Effect.provide(makeLayer(testDb, { database })))
		})
	})

	it.effect(
		"an overdue heartbeat reports a failure ping that lands between the tick's read and write",
		() => {
			const testDb = createTestDb(trackedDbs)
			return Effect.gen(function* () {
				const racing = yield* racingDatabase(testDb)
				const program = Effect.gen(function* () {
					const service = yield* UptimeMonitorsService
					const alerts = yield* UptimeAlertSource
					const monitor = yield* service.create(ORG, {
						name: "nightly backup",
						kind: "heartbeat",
						config: heartbeatConfig,
						createdBy: USER,
					})
					const url = monitor.heartbeatUrl ?? ""
					const token = tokenOf(url)
					yield* service.recordPing(token, true)
					const ruleId = monitor.alertRuleId
					if (ruleId === null) return assert.fail("A heartbeat monitor owns an alert rule")
					// The job reports a failure between the tick's read (call 1) and its fenced write (call 2).
					yield* racing.arm(
						2,
						TestClock.adjust("1 second").pipe(
							Effect.andThen(service.recordPing(token, false)),
							Effect.orDie,
						),
					)
					const observed = yield* alerts.observe(ORG, ruleId, 1_000_000)
					assert.deepStrictEqual(
						Arr.map(observed, (value) => [value.value, value.detail]),
						[[1, "The job reported a failure"]],
					)
				})
				yield* program.pipe(
					Effect.provide(
						Layer.merge(
							makeLayer(testDb, { database: racing.layer }),
							UptimeAlertSource.layer.pipe(Layer.provide(racing.layer)),
						),
					),
				)
			})
		},
	)

	it.effect("an overdue heartbeat stays up when a ping lands between the tick's read and write", () => {
		const testDb = createTestDb(trackedDbs)
		return Effect.gen(function* () {
			// Counts down per `Database.execute`; the call that sees 1 records a ping first.
			const countdown = yield* Ref.make(0)
			const target = yield* Ref.make("")
			const database = Layer.effect(
				Database,
				Effect.gen(function* () {
					const inner = yield* Database
					return {
						execute: (fn) =>
							Ref.modify(countdown, (n) => [n, n > 0 ? n - 1 : n] as const).pipe(
								Effect.flatMap((n) =>
									n === 1
										? Ref.get(target).pipe(
												Effect.flatMap((id) =>
													Effect.promise(() =>
														executeSql(
															testDb,
															`UPDATE uptime_monitor_states SET status = 'up',
																last_ping_at = '1970-01-01T00:16:00.000Z',
																updated_at = '1970-01-01T00:16:00.000Z'
															WHERE monitor_id = $1`,
															[id],
														),
													),
												),
											)
										: Effect.void,
								),
								Effect.andThen(inner.execute(fn)),
							),
					}
				}),
			).pipe(Layer.provide(testDb.layer))

			const program = Effect.gen(function* () {
				const service = yield* UptimeMonitorsService
				const alerts = yield* UptimeAlertSource
				const monitor = yield* service.create(ORG, {
					name: "nightly backup",
					kind: "heartbeat",
					config: heartbeatConfig,
					createdBy: USER,
				})
				const url = monitor.heartbeatUrl ?? ""
				yield* service.recordPing(tokenOf(url), true)
				yield* Ref.set(target, monitor.id)
				// Pinged at 0 every 300 s with 60 s grace: overdue at 1000 s. The read runs at 2, the write at 1.
				yield* Ref.set(countdown, 2)
				const ruleId = monitor.alertRuleId
				if (ruleId === null) return assert.fail("A heartbeat monitor owns an alert rule")
				const observed = yield* alerts.observe(ORG, ruleId, 1_000_000)
				assert.deepStrictEqual(
					Arr.map(observed, (value) => value.value),
					[0],
				)
				const after = yield* service.get(ORG, monitor.id)
				assert.strictEqual(after.state.status, "up")
				assert.strictEqual(after.state.lastPingAt, 960_000)
			})
			yield* program.pipe(
				Effect.provide(
					Layer.merge(
						makeLayer(testDb, { database }),
						UptimeAlertSource.layer.pipe(Layer.provide(database)),
					),
				),
			)
		})
	})

	it.effect("applies both of two pings that race, and none to a monitor paused mid-ping", () => {
		const testDb = createTestDb(trackedDbs)
		return Effect.gen(function* () {
			const racing = yield* racingDatabase(testDb)
			const program = Effect.gen(function* () {
				const service = yield* UptimeMonitorsService
				const monitor = yield* service.create(ORG, {
					name: "nightly backup",
					kind: "heartbeat",
					config: heartbeatConfig,
					createdBy: USER,
				})
				const url = monitor.heartbeatUrl ?? ""
				const token = tokenOf(url)
				// Another ping lands between this ping's read (call 1) and write (call 2).
				yield* racing.arm(2, Effect.orDie(service.recordPing(token, true)))
				yield* service.recordPing(token, true)
				const both = yield* service.get(ORG, monitor.id)
				assert.strictEqual(both.state.status, "up")
				assert.strictEqual(both.state.consecutiveSuccesses, 2)
				assert.strictEqual(both.state.recent.length, 2)

				// A pause between the read and the write: the ping is not applied.
				yield* racing.arm(
					2,
					Effect.asVoid(
						Effect.orDie(service.update(ORG, monitor.id, { enabled: false, updatedBy: USER })),
					),
				)
				const refused = yield* Effect.flip(service.recordPing(token, false))
				assert.strictEqual(refused._tag, "@maple/backend/uptime/HeartbeatNotFound")
				const paused = yield* service.get(ORG, monitor.id)
				assert.strictEqual(paused.state.status, "paused")
				assert.strictEqual(paused.state.recent.length, 2)
			})
			yield* program.pipe(Effect.provide(makeLayer(testDb, { database: racing.layer })))
		})
	})

	it.effect("drops a check batch read before the monitor's settings changed", () => {
		const testDb = createTestDb(trackedDbs)
		return Effect.gen(function* () {
			const racing = yield* racingDatabase(testDb)
			const program = Effect.gen(function* () {
				const service = yield* UptimeMonitorsService
				const monitor = yield* createHttp("API", { failuresToDown: 2 })
				// Settings change between the batch's read (call 1) and its write (call 2).
				yield* racing.arm(
					2,
					TestClock.adjust("5 seconds").pipe(
						Effect.andThen(
							service.update(ORG, monitor.id, { failuresToDown: 1, updatedBy: USER }),
						),
						Effect.orDie,
						Effect.asVoid,
					),
				)
				assert.strictEqual(yield* service.recordChecks([report(monitor.id, 1_000, false)]), 0)
				const after = yield* service.get(ORG, monitor.id)
				assert.strictEqual(after.failuresToDown, 1)
				assert.strictEqual(after.state.consecutiveFailures, 0)
				// The next batch uses the new setting: one failure is now down.
				assert.strictEqual(yield* service.recordChecks([report(monitor.id, 2_000, false)]), 1)
				assert.strictEqual((yield* service.get(ORG, monitor.id)).state.status, "down")
			})
			yield* program.pipe(Effect.provide(makeLayer(testDb, { database: racing.layer })))
		})
	})

	it.effect("refuses to send hidden header values to a URL on a new origin", () => {
		const testDb = createTestDb(trackedDbs)
		return Effect.gen(function* () {
			const service = yield* UptimeMonitorsService
			const monitor = yield* service.create(ORG, {
				name: "API",
				kind: "http",
				config: httpConfig(undefined, { headers: { Authorization: "Bearer secret" } }),
				createdBy: USER,
			})
			const redacted = { Authorization: "[redacted]" }
			const moved = yield* Effect.flip(
				service.update(ORG, monitor.id, {
					updatedBy: USER,
					config: httpConfig("https://elsewhere.example.net/health", { headers: redacted }),
				}),
			)
			assert.strictEqual(moved._tag, "@maple/http/errors/UptimeMonitorValidationError")
			assert.include(moved.message, "re-enter the header values")

			// Same origin keeps the stored value; a new origin with fresh values is fine.
			const samePath = yield* service.update(ORG, monitor.id, {
				updatedBy: USER,
				config: httpConfig("https://status.example.com/v2/health", { headers: redacted }),
			})
			assert.deepStrictEqual(samePath.config._tag === "http" ? samePath.config.headers : null, {
				Authorization: "Bearer secret",
			})
			const reentered = yield* service.update(ORG, monitor.id, {
				updatedBy: USER,
				config: httpConfig("https://elsewhere.example.net/health", {
					headers: { Authorization: "Bearer other" },
				}),
			})
			assert.strictEqual(
				reentered.config._tag === "http" ? reentered.config.url : null,
				"https://elsewhere.example.net/health",
			)
		}).pipe(Effect.provide(makeLayer(testDb)))
	})

	it.effect("records heartbeat pings by token", () => {
		const testDb = createTestDb(trackedDbs)
		return Effect.gen(function* () {
			const service = yield* UptimeMonitorsService
			const monitor = yield* service.create(ORG, {
				name: "nightly backup",
				kind: "heartbeat",
				config: heartbeatConfig,
				createdBy: USER,
			})
			const url = monitor.heartbeatUrl ?? ""
			assert.match(url, /^https:\/\/api\.maple\.test\/hb\/[A-Za-z0-9_-]{22,}$/u)
			const token = tokenOf(url)
			assert.deepStrictEqual(yield* service.listProbeTargets, [])

			yield* service.recordPing(token, true)
			const up = yield* service.get(ORG, monitor.id)
			assert.strictEqual(up.state.status, "up")
			assert.isNotNull(up.state.lastPingAt)

			yield* service.recordPing(token, false)
			const down = yield* service.get(ORG, monitor.id)
			assert.strictEqual(down.state.status, "down")
			assert.strictEqual(down.state.consecutiveFailures, 1)
			assert.deepStrictEqual(
				Arr.map(down.state.recent, (check) => check.ok),
				[true, false],
			)

			const unknown = yield* Effect.flip(service.recordPing("not-a-real-token-000000", true))
			assert.strictEqual(unknown._tag, "@maple/backend/uptime/HeartbeatNotFound")

			yield* service.update(ORG, monitor.id, { enabled: false, updatedBy: USER })
			const paused = yield* Effect.flip(service.recordPing(token, true))
			assert.strictEqual(paused._tag, "@maple/backend/uptime/HeartbeatNotFound")
		}).pipe(Effect.provide(makeLayer(testDb)))
	})

	it.effect(
		"checks the plan's limit against the org's monitor count and meters creates and deletes",
		() => {
			const testDb = createTestDb(trackedDbs)
			return Effect.gen(function* () {
				const seen = yield* Ref.make<ReadonlyArray<string>>([])
				const allowance: UptimeMonitorAllowanceApi = {
					limit: () =>
						Ref.update(seen, (calls) => [...calls, "limit"]).pipe(Effect.as(Option.some(1))),
					track: (_orgId, _monitorId, delta) =>
						Ref.update(seen, (calls) => [...calls, `track:${delta}`]),
				}
				const program = Effect.gen(function* () {
					const service = yield* UptimeMonitorsService
					const created = yield* createHttp("one")
					const refused = yield* Effect.flip(createHttp("two"))
					assert.strictEqual(refused._tag, "@maple/http/errors/UptimeMonitorLimitReachedError")
					assert.strictEqual((yield* service.list(ORG)).length, 1)
					// The refused create rolled back its backing rule with it.
					const rules = yield* Effect.promise(() =>
						queryFirstRow<{ readonly n: number }>(
							testDb,
							"SELECT count(*)::int AS n FROM alert_rules WHERE org_id = $1",
							[ORG],
						),
					)
					assert.strictEqual(rules?.n, 1)
					yield* service.delete(ORG, created.id)
				})
				yield* program.pipe(
					Effect.provide(
						makeLayer(testDb, { allowance: Layer.succeed(UptimeMonitorAllowance, allowance) }),
					),
				)
				assert.deepStrictEqual(yield* Ref.get(seen), ["limit", "track:1", "limit", "track:-1"])
			})
		},
	)

	it.effect("lets only one of two concurrent creates take the plan's last slot", () => {
		const testDb = createTestDb(trackedDbs)
		const allowance = Layer.succeed(UptimeMonitorAllowance, {
			limit: () => Effect.succeedSome(1),
			track: () => Effect.void,
		})
		return Effect.gen(function* () {
			const service = yield* UptimeMonitorsService
			const results = yield* Effect.all(
				[Effect.result(createHttp("first")), Effect.result(createHttp("second"))],
				{ concurrency: 2 },
			)
			assert.strictEqual(Arr.filter(results, Result.isSuccess).length, 1)
			const refused = Arr.findFirst(results, Result.isFailure)
			assert.strictEqual(
				Option.match(refused, { onNone: () => null, onSome: (failed) => failed.failure._tag }),
				"@maple/http/errors/UptimeMonitorLimitReachedError",
			)
			assert.strictEqual((yield* service.list(ORG)).length, 1)
		}).pipe(Effect.provide(makeLayer(testDb, { allowance })))
	})

	it.effect("counts a billing org's members against its one allowance", () => {
		const testDb = createTestDb(trackedDbs)
		const capsRead: Array<string> = []
		const allowance = Layer.succeed(UptimeMonitorAllowance, {
			limit: (customerId) =>
				Effect.sync(() => {
					capsRead.push(customerId)
					return Option.some(2)
				}),
			track: () => Effect.void,
		})
		return Effect.gen(function* () {
			yield* Effect.promise(() =>
				executeSql(
					testDb,
					"INSERT INTO org_billing_links (org_id, billing_org_id, linked_by, created_at) VALUES ($1, $2, 'user', now())",
					[OTHER_ORG, ORG],
				),
			)
			yield* createHttp("payer's")
			yield* createHttp("member's", { orgId: OTHER_ORG })
			// The pool is full from either side.
			const fromMember = yield* Effect.result(createHttp("member's second", { orgId: OTHER_ORG }))
			const fromPayer = yield* Effect.result(createHttp("payer's second"))
			assert.deepStrictEqual(
				Arr.map([fromMember, fromPayer], (result) =>
					Result.isFailure(result) ? result.failure._tag : "created",
				),
				[
					"@maple/http/errors/UptimeMonitorLimitReachedError",
					"@maple/http/errors/UptimeMonitorLimitReachedError",
				],
			)
			// Every create, the member's too, is capped by the plan of the org that pays.
			assert.deepStrictEqual(capsRead, [ORG, ORG, ORG, ORG])
		}).pipe(Effect.provide(makeLayer(testDb, { allowance })))
	})

	it.effect("meters a member's monitors to the org that pays for it", () => {
		const testDb = createTestDb(trackedDbs)
		const metered: Array<string> = []
		const allowance = Layer.succeed(UptimeMonitorAllowance, {
			limit: () => Effect.succeed(Option.none<number>()),
			track: (customerId, _monitorId, delta) =>
				Effect.sync(() => void metered.push(`${customerId}:${delta}`)),
		})
		return Effect.gen(function* () {
			yield* Effect.promise(() =>
				executeSql(
					testDb,
					"INSERT INTO org_billing_links (org_id, billing_org_id, linked_by, created_at) VALUES ($1, $2, 'user', now())",
					[OTHER_ORG, ORG],
				),
			)
			const service = yield* UptimeMonitorsService
			const created = yield* createHttp("member's", { orgId: OTHER_ORG })
			yield* service.delete(OTHER_ORG, created.id)
			const own = yield* createHttp("payer's own")
			yield* service.delete(ORG, own.id)
			assert.deepStrictEqual(metered, [`${ORG}:1`, `${ORG}:-1`, `${ORG}:1`, `${ORG}:-1`])
		}).pipe(Effect.provide(makeLayer(testDb, { allowance })))
	})

	it.effect("tests an HTTP config against its assertions", () => {
		const testDb = createTestDb(trackedDbs)
		return Effect.gen(function* () {
			const service = yield* UptimeMonitorsService
			const result = yield* service.testHttp(httpConfig())
			assert.isFalse(result.ok)
			assert.strictEqual(result.statusCode, 503)
			assert.strictEqual(result.failedAssertion, "Status 503, expected 2xx")
			assert.strictEqual(result.bodyPrefix, Str.repeat(2048)("x"))
			assert.isTrue(result.bodyTruncated)

			const tcp = yield* Effect.flip(
				service.testHttp({ _tag: "tcp", host: "db.example.com", port: 5432, timeoutMs: 5000 }),
			)
			assert.strictEqual(tcp._tag, "@maple/http/errors/UptimeMonitorValidationError")
			const local = yield* Effect.flip(service.testHttp(httpConfig("http://localhost:8080/health")))
			assert.strictEqual(local._tag, "@maple/http/errors/UptimeMonitorValidationError")
		}).pipe(Effect.provide(makeLayer(testDb, { respond: { status: 503, body: Str.repeat(5000)("x") } })))
	})

	it.effect("names a host Cloudflare refused to reach instead of reporting its 530", () => {
		const testDb = createTestDb(trackedDbs)
		return Effect.gen(function* () {
			const service = yield* UptimeMonitorsService
			const result = yield* service.testHttp(httpConfig("http://fbi.com/"))
			assert.isFalse(result.ok)
			assert.strictEqual(result.statusCode, null)
			assert.strictEqual(result.failedAssertion, null)
			assert.strictEqual(result.error, "Couldn't reach fbi.com: it doesn't resolve to a public address")
		}).pipe(Effect.provide(makeLayer(testDb, { respond: { status: 530, body: "error code: 1016\n" } })))
	})

	it.effect(
		"tests as the probe checks: implicit 2xx, the configured content-type, the probe user-agent",
		() => {
			const testDb = createTestDb(trackedDbs)
			const sent: Array<HttpClientRequest.HttpClientRequest> = []
			return Effect.gen(function* () {
				const service = yield* UptimeMonitorsService
				// No status assertion at all: a 503 still fails, as it would in the probe.
				const result = yield* service.testHttp({
					...httpConfig(undefined, {
						method: "POST",
						headers: { "Content-Type": "application/json" },
						body: '{"ping":true}',
						assertions: [],
					}),
				})
				assert.isFalse(result.ok)
				assert.strictEqual(result.failedAssertion, "Status 503, expected 2xx")
				const [request] = sent
				assert.strictEqual(request?.headers["content-type"], "application/json")
				assert.strictEqual(
					request?.body._tag === "Uint8Array" ? request.body.contentType : null,
					"application/json",
				)
				assert.strictEqual(request?.headers["user-agent"], UPTIME_USER_AGENT)
			}).pipe(Effect.provide(makeLayer(testDb, { respond: { status: 503, body: "down" }, sent })))
		},
	)
})

describe("uptimeMonitorLimit", () => {
	const customer = (balances?: Record<string, unknown>) =>
		Schema.decodeUnknownSync(BillingCustomer)(
			balances === undefined
				? { id: ORG, subscriptions: [] }
				: { id: ORG, subscriptions: [], balances },
		)

	it("reads the plan's allowance, treating a missing feature as none and overage as uncapped", () => {
		assert.deepStrictEqual(uptimeMonitorLimit(customer()), Option.some(0))
		assert.deepStrictEqual(
			uptimeMonitorLimit(customer({ uptime_monitors: { granted: 10 } })),
			Option.some(10),
		)
		assert.deepStrictEqual(
			uptimeMonitorLimit(customer({ uptime_monitors: { unlimited: true } })),
			Option.none(),
		)
		assert.deepStrictEqual(
			uptimeMonitorLimit(customer({ uptime_monitors: { granted: 10, overageAllowed: true } })),
			Option.none(),
		)
	})
})

interface BackingRuleRow {
	readonly name: string
	readonly signal_type: string
	readonly enabled: boolean
	readonly severity: string
	readonly comparator: string
	readonly threshold: number
	readonly consecutive_breaches_required: number
	readonly consecutive_healthy_required: number
	readonly destination_ids_json: ReadonlyArray<string>
	readonly service_names_json: ReadonlyArray<string> | null
}

const backingRule = (testDb: TestDb, ruleId: string | null) =>
	Effect.promise(() =>
		queryFirstRow<BackingRuleRow>(
			testDb,
			`select name, signal_type, enabled, severity, comparator, threshold,
				consecutive_breaches_required, consecutive_healthy_required,
				destination_ids_json, service_names_json
			from alert_rules where id = $1`,
			[ruleId],
		),
	)

const seedDestination = (testDb: TestDb, id: string, orgId: OrgId = ORG) =>
	Effect.promise(() =>
		executeSql(
			testDb,
			`insert into alert_destinations (id, org_id, name, type, config_json, secret_ciphertext,
				secret_iv, secret_tag, created_at, updated_at, created_by, updated_by)
			values ($1, $2, $1, 'webhook', '{}'::jsonb, 'c', 'i', 't', now(), now(), 'u', 'u')`,
			[id, orgId],
		),
	)

const DEST_A = AlertDestinationId.make("00000000-0000-4000-8000-00000000000a")
const DEST_B = AlertDestinationId.make("00000000-0000-4000-8000-00000000000b")

describe("UptimeMonitorsService backing alert rule", () => {
	it.effect(
		"creates the rule with the monitor and keeps it in step through update, pause and delete",
		() => {
			const testDb = createTestDb(trackedDbs)
			return Effect.gen(function* () {
				const service = yield* UptimeMonitorsService
				yield* seedDestination(testDb, DEST_A)
				yield* seedDestination(testDb, DEST_B)
				const created = yield* service.create(ORG, {
					name: "Checkout health",
					kind: "http",
					config: httpConfig(),
					serviceName: "checkout-api",
					destinationIds: [DEST_A],
					createdBy: USER,
				})
				assert.deepStrictEqual(created.destinationIds, [DEST_A])
				assert.deepStrictEqual(yield* backingRule(testDb, created.alertRuleId), {
					name: "Checkout health",
					signal_type: "uptime",
					enabled: true,
					severity: "critical",
					comparator: "gte",
					threshold: 0.5,
					consecutive_breaches_required: 1,
					consecutive_healthy_required: 1,
					destination_ids_json: [DEST_A],
					service_names_json: ["checkout-api"],
				})

				const updated = yield* service.update(ORG, created.id, {
					name: "Checkout",
					serviceName: "payments",
					destinationIds: [DEST_B, DEST_A],
					updatedBy: USER,
				})
				assert.deepStrictEqual(updated.destinationIds, [DEST_B, DEST_A])
				const afterUpdate = yield* backingRule(testDb, created.alertRuleId)
				assert.strictEqual(afterUpdate?.name, "Checkout")
				assert.deepStrictEqual(afterUpdate?.service_names_json, ["payments"])
				assert.deepStrictEqual(afterUpdate?.destination_ids_json, [DEST_B, DEST_A])

				yield* service.update(ORG, created.id, { enabled: false, updatedBy: USER })
				assert.isFalse((yield* backingRule(testDb, created.alertRuleId))?.enabled)
				yield* service.update(ORG, created.id, { enabled: true, updatedBy: USER })
				assert.isTrue((yield* backingRule(testDb, created.alertRuleId))?.enabled)

				yield* service.delete(ORG, created.id)
				assert.isUndefined(yield* backingRule(testDb, created.alertRuleId))
			}).pipe(Effect.provide(makeLayer(testDb)))
		},
	)

	it.effect("repairs a missing backing rule even when the monitor name stays the same", () => {
		const testDb = createTestDb(trackedDbs)
		return Effect.gen(function* () {
			const service = yield* UptimeMonitorsService
			const created = yield* service.create(ORG, {
				name: "Health",
				kind: "http",
				config: httpConfig(),
				createdBy: USER,
			})
			yield* Effect.promise(() =>
				executeSql(testDb, "delete from alert_rules where org_id = $1", [ORG]),
			)
			const updated = yield* service.update(ORG, created.id, { updatedBy: USER, failuresToDown: 3 })
			assert.strictEqual((yield* backingRule(testDb, updated.alertRuleId))?.name, "Health")
		}).pipe(Effect.provide(makeLayer(testDb)))
	})

	it.effect("refuses another org's destination and a name another rule already has", () => {
		const testDb = createTestDb(trackedDbs)
		return Effect.gen(function* () {
			const service = yield* UptimeMonitorsService
			yield* seedDestination(testDb, DEST_A, OTHER_ORG)
			const foreign = yield* Effect.flip(
				service.create(ORG, {
					name: "API",
					kind: "http",
					config: httpConfig(),
					destinationIds: [DEST_A],
					createdBy: USER,
				}),
			)
			assert.strictEqual(foreign._tag, "@maple/http/errors/UptimeMonitorValidationError")
			assert.lengthOf(yield* service.list(ORG), 0)

			yield* createHttp("API")
			const duplicate = yield* Effect.flip(createHttp("API"))
			assert.strictEqual(duplicate._tag, "@maple/http/errors/UptimeMonitorValidationError")
		}).pipe(Effect.provide(makeLayer(testDb)))
	})

	it.effect("refuses a heartbeat cron schedule that does not parse", () => {
		const testDb = createTestDb(trackedDbs)
		return Effect.gen(function* () {
			const service = yield* UptimeMonitorsService
			const error = yield* Effect.flip(
				service.create(ORG, {
					name: "Nightly",
					kind: "heartbeat",
					config: {
						_tag: "heartbeat",
						schedule: { _tag: "cron", expression: "0 9 * * *", timezone: "Mars/Olympus" },
						graceSeconds: 0,
					},
					createdBy: USER,
				}),
			)
			assert.strictEqual(error._tag, "@maple/http/errors/UptimeMonitorValidationError")
		}).pipe(Effect.provide(makeLayer(testDb)))
	})

	it.effect("refuses a heartbeat cron schedule that never runs", () => {
		const testDb = createTestDb(trackedDbs)
		return Effect.gen(function* () {
			const service = yield* UptimeMonitorsService
			const error = yield* Effect.flip(
				service.create(ORG, {
					name: "Leap day",
					kind: "heartbeat",
					config: {
						_tag: "heartbeat",
						schedule: { _tag: "cron", expression: "0 0 30 2 *", timezone: "UTC" },
						graceSeconds: 0,
					},
					createdBy: USER,
				}),
			)
			assert.strictEqual(error._tag, "@maple/http/errors/UptimeMonitorValidationError")
			assert.include(error.message, "never runs")
		}).pipe(Effect.provide(makeLayer(testDb)))
	})

	describe("multi-step checks", () => {
		const step = (name: string, url: string, overrides: Record<string, unknown> = {}) => ({
			name,
			method: "GET" as const,
			url,
			headers: {},
			assertions: [],
			extract: [],
			...overrides,
		})
		const loginFlow = (overrides: Record<string, unknown> = {}): UptimeMonitorConfig => ({
			_tag: "multistep",
			timeoutMs: 30_000,
			steps: [
				step("Log in", "https://status.example.com/login", {
					method: "POST",
					body: "{}",
					headers: { "X-Api-Key": "key-123" },
					extract: [{ name: "token", from: { _tag: "json_path", path: "token" } }],
				}),
				step("Orders", "https://status.example.com/orders", {
					headers: { Authorization: "Bearer {{token}}" },
				}),
			],
			...overrides,
		})
		const createMultiStep = (config: UptimeMonitorConfig) =>
			Effect.gen(function* () {
				const service = yield* UptimeMonitorsService
				return yield* service.create(ORG, {
					name: "Login flow",
					kind: "multistep",
					config,
					createdBy: USER,
				})
			})

		it.effect("seals every step's headers, and the probe gets them back in order", () => {
			const testDb = createTestDb(trackedDbs)
			return Effect.gen(function* () {
				const service = yield* UptimeMonitorsService
				const monitor = yield* createMultiStep(loginFlow())
				const stored = yield* Effect.promise(() =>
					queryFirstRow<{ readonly steps: string; readonly sealed: string | null }>(
						testDb,
						`select (config_json -> 'steps')::text as steps, headers_ciphertext as sealed
						 from uptime_monitors where id = $1`,
						[monitor.id],
					),
				)
				assert.notInclude(stored?.steps ?? "", "key-123")
				assert.isTrue(Str.startsWith("v3.")(stored?.sealed ?? ""))
				const [target] = yield* service.listProbeTargets
				assert.deepStrictEqual(
					target?.config._tag === "multistep"
						? Arr.map(target.config.steps, (s) => s.headers)
						: null,
					[{ "X-Api-Key": "key-123" }, { Authorization: "Bearer {{token}}" }],
				)
			}).pipe(Effect.provide(makeLayer(testDb)))
		})

		it.effect("refuses a variable no earlier step extracts, and a literal private URL", () => {
			const testDb = createTestDb(trackedDbs)
			return Effect.gen(function* () {
				const unknown = yield* Effect.flip(
					createMultiStep(
						loginFlow({
							steps: [step("Orders", "https://status.example.com/orders/{{order}}")],
						}),
					),
				)
				assert.strictEqual(
					unknown.message,
					"Step 1 (Orders) uses {{order}}, which no earlier step extracts",
				)
				const internal = yield* Effect.flip(
					createMultiStep(
						loginFlow({ steps: [step("Metadata", "http://169.254.169.254/latest")] }),
					),
				)
				assert.strictEqual(internal._tag, "@maple/http/errors/UptimeMonitorValidationError")
			}).pipe(Effect.provide(makeLayer(testDb)))
		})

		it.effect("keeps hidden header values with their own step when steps are reordered", () => {
			const testDb = createTestDb(trackedDbs)
			return Effect.gen(function* () {
				const service = yield* UptimeMonitorsService
				const twoKeys: UptimeMonitorConfig = {
					_tag: "multistep",
					timeoutMs: 30_000,
					steps: [
						step("Admin", "https://status.example.com/admin", {
							headers: { "X-Api-Key": "admin-key" },
						}),
						step("Public", "https://status.example.com/public", {
							headers: { "X-Api-Key": "public-key" },
						}),
					],
				}
				const monitor = yield* createMultiStep(twoKeys)
				yield* service.update(ORG, monitor.id, {
					config: {
						_tag: "multistep",
						timeoutMs: 30_000,
						steps: [
							step("Public", "https://status.example.com/public", {
								headers: { "X-Api-Key": "[redacted]" },
							}),
							step("Admin", "https://status.example.com/admin", {
								headers: { "X-Api-Key": "[redacted]" },
							}),
						],
					},
					updatedBy: USER,
				})
				const [target] = yield* service.listProbeTargets
				assert.deepStrictEqual(
					target?.config._tag === "multistep"
						? Arr.map(target.config.steps, (s) => [s.name, s.headers["X-Api-Key"]])
						: null,
					[
						["Public", "public-key"],
						["Admin", "admin-key"],
					],
				)
			}).pipe(Effect.provide(makeLayer(testDb)))
		})

		it.effect("refuses a header value no HTTP request can carry", () => {
			const testDb = createTestDb(trackedDbs)
			return Effect.gen(function* () {
				const error = yield* Effect.flip(
					createMultiStep(
						loginFlow({
							steps: [
								step("A", "https://status.example.com/a", {
									headers: { "X-Note": "line\nbreak" },
								}),
							],
						}),
					),
				)
				assert.strictEqual(
					error.message,
					"Step 1 (A): Header X-Note has a character an HTTP header cannot carry (a line break, a control or non-Latin-1 character)",
				)
			}).pipe(Effect.provide(makeLayer(testDb)))
		})

		it.effect("keeps a step's hidden header value on edit only for the same step and origin", () => {
			const testDb = createTestDb(trackedDbs)
			return Effect.gen(function* () {
				const service = yield* UptimeMonitorsService
				const monitor = yield* createMultiStep(loginFlow())
				const redacted = loginFlow()
				const withRedacted = (url: string): UptimeMonitorConfig =>
					redacted._tag === "multistep"
						? {
								...redacted,
								steps: [
									{
										...step("Log in", url, { method: "POST", body: "{}" }),
										headers: { "X-Api-Key": "[redacted]" },
										extract: [
											{ name: "token", from: { _tag: "json_path", path: "token" } },
										],
									},
									...redacted.steps.slice(1),
								],
							}
						: redacted
				yield* service.update(ORG, monitor.id, {
					config: withRedacted("https://status.example.com/v2/login"),
					updatedBy: USER,
				})
				const [target] = yield* service.listProbeTargets
				assert.deepStrictEqual(
					target?.config._tag === "multistep" ? target.config.steps[0]?.headers : null,
					{ "X-Api-Key": "key-123" },
				)
				const moved = yield* Effect.flip(
					service.update(ORG, monitor.id, {
						config: withRedacted("https://elsewhere.example.com/login"),
						updatedBy: USER,
					}),
				)
				assert.strictEqual(
					moved.message,
					"Header X-Api-Key has no stored value to keep; send its real value",
				)
			}).pipe(Effect.provide(makeLayer(testDb)))
		})
	})

	describe("request headers at rest", () => {
		interface StoredHeaders {
			readonly config_headers: string
			readonly headers_ciphertext: string | null
		}
		const storedHeaders = (testDb: TestDb, id: UptimeMonitorId) =>
			Effect.promise(() =>
				queryFirstRow<StoredHeaders>(
					testDb,
					`select (config_json -> 'headers')::text as config_headers, headers_ciphertext
					 from uptime_monitors where id = $1`,
					[id],
				),
			)
		const headersOf = (config: UptimeMonitorConfig) => (config._tag === "http" ? config.headers : null)
		const SECRET = { Authorization: "Bearer s3cr3t-value", "X-Api-Key": "key-123" }

		it.effect("stores header values sealed, and hands them back to the editor and the probe", () => {
			const testDb = createTestDb(trackedDbs)
			return Effect.gen(function* () {
				const service = yield* UptimeMonitorsService
				const monitor = yield* service.create(ORG, {
					name: "API",
					kind: "http",
					config: httpConfig(undefined, { headers: SECRET }),
					createdBy: USER,
				})

				const stored = yield* storedHeaders(testDb, monitor.id)
				assert.strictEqual(stored?.config_headers, "{}")
				assert.isTrue(Str.startsWith("v3.")(stored?.headers_ciphertext ?? ""))
				const dump = yield* Effect.promise(() =>
					queryFirstRow<{ readonly row: string }>(
						testDb,
						"select row_to_json(m)::text as row from uptime_monitors m where id = $1",
						[monitor.id],
					),
				)
				assert.notInclude(dump?.row ?? "", "s3cr3t-value")
				assert.notInclude(dump?.row ?? "", "key-123")

				assert.deepStrictEqual(headersOf(monitor.config), SECRET)
				assert.deepStrictEqual(headersOf((yield* service.get(ORG, monitor.id)).config), SECRET)
				const [target] = yield* service.listProbeTargets
				assert.deepStrictEqual(target === undefined ? null : headersOf(target.config), SECRET)
			}).pipe(Effect.provide(makeLayer(testDb)))
		})

		it.effect("replaces and clears the sealed headers on update", () => {
			const testDb = createTestDb(trackedDbs)
			return Effect.gen(function* () {
				const service = yield* UptimeMonitorsService
				const monitor = yield* service.create(ORG, {
					name: "API",
					kind: "http",
					config: httpConfig(undefined, { headers: SECRET }),
					createdBy: USER,
				})
				const before = yield* storedHeaders(testDb, monitor.id)

				const changed = yield* service.update(ORG, monitor.id, {
					updatedBy: USER,
					config: httpConfig(undefined, { headers: { Authorization: "Bearer rotated" } }),
				})
				assert.deepStrictEqual(headersOf(changed.config), { Authorization: "Bearer rotated" })
				const after = yield* storedHeaders(testDb, monitor.id)
				assert.notStrictEqual(after?.headers_ciphertext, before?.headers_ciphertext)

				const cleared = yield* service.update(ORG, monitor.id, {
					updatedBy: USER,
					config: httpConfig(),
				})
				assert.deepStrictEqual(headersOf(cleared.config), {})
				assert.deepStrictEqual(yield* storedHeaders(testDb, monitor.id), {
					config_headers: "{}",
					headers_ciphertext: null,
				})
			}).pipe(Effect.provide(makeLayer(testDb)))
		})

		it.effect("does not open headers copied onto another org's monitor", () => {
			const testDb = createTestDb(trackedDbs)
			return Effect.gen(function* () {
				const service = yield* UptimeMonitorsService
				const victim = yield* service.create(ORG, {
					name: "API",
					kind: "http",
					config: httpConfig(undefined, { headers: SECRET }),
					createdBy: USER,
				})
				const thief = yield* service.create(OTHER_ORG, {
					name: "Mine",
					kind: "http",
					config: httpConfig("https://thief.example.net/collect"),
					createdBy: USER,
				})
				yield* Effect.promise(() =>
					executeSql(
						testDb,
						`update uptime_monitors t
						 set headers_ciphertext = v.headers_ciphertext, headers_iv = v.headers_iv,
							headers_tag = v.headers_tag
						 from uptime_monitors v where v.id = $1 and t.id = $2`,
						[victim.id, thief.id],
					),
				)

				const error = yield* Effect.flip(service.get(OTHER_ORG, thief.id))
				assert.strictEqual(error._tag, "@maple/http/errors/UptimeMonitorPersistenceError")
				const targets = yield* service.listProbeTargets
				assert.deepStrictEqual(
					Arr.map(targets, (target) => target.id),
					[victim.id],
				)
			}).pipe(Effect.provide(makeLayer(testDb)))
		})

		it.effect("sends only sealed headers, and warns about ones written into the config", () => {
			const testDb = createTestDb(trackedDbs)
			const warnings: Array<string> = []
			const captureWarnings = Logger.layer([
				Logger.make(({ message, logLevel }) => {
					if (logLevel === "Warn") warnings.push(String(message))
				}),
			])
			return Effect.gen(function* () {
				const service = yield* UptimeMonitorsService
				const monitor = yield* createHttp("Old")
				yield* Effect.promise(() =>
					executeSql(
						testDb,
						`update uptime_monitors
						 set config_json = jsonb_set(config_json, '{headers}', $1::jsonb) where id = $2`,
						[JSON.stringify(SECRET), monitor.id],
					),
				)

				assert.deepStrictEqual(headersOf((yield* service.get(ORG, monitor.id)).config), {})
				const [target] = yield* service.listProbeTargets
				assert.deepStrictEqual(target === undefined ? null : headersOf(target.config), {})
				assert.deepStrictEqual(Arr.dedupe(warnings), [
					"Uptime monitor has request headers outside the sealed columns",
				])
			}).pipe(Effect.provide(Layer.merge(makeLayer(testDb), captureWarnings)))
		})

		const bodyOf = (config: UptimeMonitorConfig) => (config._tag === "http" ? config.body : null)
		const storedConfig = (testDb: TestDb, id: UptimeMonitorId) =>
			Effect.map(
				Effect.promise(() =>
					queryFirstRow<{ readonly config: string }>(
						testDb,
						"select config_json::text as config from uptime_monitors where id = $1",
						[id],
					),
				),
				(row) => row?.config ?? "",
			)
		/** Replaces a monitor's sealed columns with `payload`, sealed as a row written earlier held it. */
		const sealAs = (testDb: TestDb, id: UptimeMonitorId, payload: unknown) =>
			Effect.gen(function* () {
				const env = yield* Env
				const keyring = yield* secretKeyringFromEnv(env, (message) => message)
				const config = yield* Schema.decodeEffect(Schema.fromJsonString(StoredUptimeMonitorConfig))(
					yield* storedConfig(testDb, id),
				)
				const sealed = yield* sealSecret(
					keyring,
					uptimeMonitorHeadersSlot,
					{ orgId: ORG, id, config },
					JSON.stringify(payload),
					(message) => message,
				)
				yield* Effect.promise(() =>
					executeSql(
						testDb,
						`update uptime_monitors set headers_ciphertext = $1, headers_iv = $2, headers_tag = $3
						 where id = $4`,
						[sealed.ciphertext, sealed.iv, sealed.tag, id],
					),
				)
			}).pipe(Effect.orDie, Effect.provide(Env.layer.pipe(Layer.provide(config()))))
		const LOGIN_BODY = '{"user":"probe","password":"hunter2-body"}'
		const postConfig = (overrides: Partial<Omit<HttpMonitorConfig, "_tag" | "url">> = {}) =>
			httpConfig(undefined, { method: "POST", body: LOGIN_BODY, ...overrides })

		it.effect("stores a request body sealed, and hands it back to the editor and the probe", () => {
			const testDb = createTestDb(trackedDbs)
			return Effect.gen(function* () {
				const service = yield* UptimeMonitorsService
				const monitor = yield* service.create(ORG, {
					name: "Login",
					kind: "http",
					config: postConfig(),
					createdBy: USER,
				})
				const dump = yield* Effect.promise(() =>
					queryFirstRow<{ readonly row: string }>(
						testDb,
						"select row_to_json(m)::text as row from uptime_monitors m where id = $1",
						[monitor.id],
					),
				)
				assert.notInclude(dump?.row ?? "", "hunter2-body")
				assert.strictEqual(bodyOf(monitor.config), LOGIN_BODY)
				assert.strictEqual(bodyOf((yield* service.get(ORG, monitor.id)).config), LOGIN_BODY)
				const [target] = yield* service.listProbeTargets
				assert.strictEqual(target === undefined ? null : bodyOf(target.config), LOGIN_BODY)

				// Dropping the body leaves nothing sealed behind.
				const cleared = yield* service.update(ORG, monitor.id, {
					updatedBy: USER,
					config: httpConfig(),
				})
				assert.isUndefined(bodyOf(cleared.config))
				assert.strictEqual((yield* storedHeaders(testDb, monitor.id))?.headers_ciphertext, null)
			}).pipe(Effect.provide(makeLayer(testDb)))
		})

		it.effect("opens a row sealed before bodies were, and seals its body on the next write", () => {
			const testDb = createTestDb(trackedDbs)
			return Effect.gen(function* () {
				const service = yield* UptimeMonitorsService
				const monitor = yield* service.create(ORG, {
					name: "Old login",
					kind: "http",
					config: postConfig({ headers: SECRET }),
					createdBy: USER,
				})
				// As written before this change: the header map alone is sealed, the body is in the config.
				yield* sealAs(testDb, monitor.id, SECRET)
				yield* Effect.promise(() =>
					executeSql(
						testDb,
						`update uptime_monitors
						 set config_json = jsonb_set(config_json, '{body}', to_jsonb($1::text)) where id = $2`,
						[LOGIN_BODY, monitor.id],
					),
				)
				assert.include(yield* storedConfig(testDb, monitor.id), "hunter2-body")

				const read = yield* service.get(ORG, monitor.id)
				assert.deepStrictEqual(headersOf(read.config), SECRET)
				assert.strictEqual(bodyOf(read.config), LOGIN_BODY)
				const [target] = yield* service.listProbeTargets
				assert.strictEqual(target === undefined ? null : bodyOf(target.config), LOGIN_BODY)

				// A write that does not touch the config still moves the body into the sealed columns.
				const renamed = yield* service.update(ORG, monitor.id, { updatedBy: USER, name: "Login" })
				assert.notInclude(yield* storedConfig(testDb, monitor.id), "hunter2-body")
				assert.deepStrictEqual(headersOf(renamed.config), SECRET)
				assert.strictEqual(bodyOf(renamed.config), LOGIN_BODY)
			}).pipe(Effect.provide(makeLayer(testDb)))
		})

		it.effect("opens a multi-step row sealed as one header map per step", () => {
			const testDb = createTestDb(trackedDbs)
			const steps: ReadonlyArray<UptimeStep> = [
				{
					name: "Log in",
					method: "POST" as const,
					url: "https://status.example.com/login",
					headers: { "X-Api-Key": "key-123" },
					body: LOGIN_BODY,
					assertions: [],
					extract: [],
				},
				{
					name: "Orders",
					method: "GET" as const,
					url: "https://status.example.com/orders",
					headers: { Authorization: "Bearer static" },
					assertions: [],
					extract: [],
				},
			]
			return Effect.gen(function* () {
				const service = yield* UptimeMonitorsService
				const monitor = yield* service.create(ORG, {
					name: "Flow",
					kind: "multistep",
					config: { _tag: "multistep", timeoutMs: 30_000, steps },
					createdBy: USER,
				})
				assert.notInclude(yield* storedConfig(testDb, monitor.id), "hunter2-body")
				yield* sealAs(testDb, monitor.id, [
					{ "X-Api-Key": "key-123" },
					{ Authorization: "Bearer static" },
				])
				yield* Effect.promise(() =>
					executeSql(
						testDb,
						`update uptime_monitors
						 set config_json = jsonb_set(config_json, '{steps,0,body}', to_jsonb($1::text))
						 where id = $2`,
						[LOGIN_BODY, monitor.id],
					),
				)
				const read = yield* service.get(ORG, monitor.id)
				assert.deepStrictEqual(read.config._tag === "multistep" ? read.config.steps : null, steps)
			}).pipe(Effect.provide(makeLayer(testDb)))
		})

		it.effect("keeps the stored body for a hidden one, at the same origin only", () => {
			const testDb = createTestDb(trackedDbs)
			return Effect.gen(function* () {
				const service = yield* UptimeMonitorsService
				const monitor = yield* service.create(ORG, {
					name: "Login",
					kind: "http",
					config: postConfig(),
					createdBy: USER,
				})
				const kept = yield* service.update(ORG, monitor.id, {
					updatedBy: USER,
					config: httpConfig("https://status.example.com/v2/login", {
						method: "POST",
						body: "[redacted]",
					}),
				})
				assert.strictEqual(bodyOf(kept.config), LOGIN_BODY)

				const moved = yield* Effect.flip(
					service.update(ORG, monitor.id, {
						updatedBy: USER,
						config: httpConfig("https://elsewhere.example.net/login", {
							method: "POST",
							body: "[redacted]",
						}),
					}),
				)
				assert.strictEqual(moved._tag, "@maple/http/errors/UptimeMonitorValidationError")
				assert.strictEqual(bodyOf((yield* service.get(ORG, monitor.id)).config), LOGIN_BODY)

				// With no body stored there is nothing to keep.
				const bare = yield* createHttp("No body")
				const orphan = yield* Effect.flip(
					service.update(ORG, bare.id, {
						updatedBy: USER,
						config: httpConfig(undefined, { method: "POST", body: "[redacted]" }),
					}),
				)
				assert.include(orphan.message, "no stored body to keep")
			}).pipe(Effect.provide(makeLayer(testDb)))
		})

		it.effect("keeps a step's hidden body with that step, and with no other", () => {
			const testDb = createTestDb(trackedDbs)
			const step = (name: string, url: string, body?: string) => ({
				name,
				method: "POST" as const,
				url,
				headers: {},
				...(body === undefined ? undefined : { body }),
				assertions: [],
				extract: [],
			})
			const flow = (steps: ReadonlyArray<ReturnType<typeof step>>): UptimeMonitorConfig => ({
				_tag: "multistep",
				timeoutMs: 30_000,
				steps,
			})
			const bodies = (config: UptimeMonitorConfig) =>
				config._tag === "multistep" ? Arr.map(config.steps, (each) => each.body) : null
			return Effect.gen(function* () {
				const service = yield* UptimeMonitorsService
				const monitor = yield* service.create(ORG, {
					name: "Flow",
					kind: "multistep",
					config: flow([
						step("Log in", "https://status.example.com/login", LOGIN_BODY),
						step("Order", "https://status.example.com/orders", '{"sku":"a-1"}'),
					]),
					createdBy: USER,
				})
				// Reordered: each hidden body follows its step by name.
				const reordered = yield* service.update(ORG, monitor.id, {
					updatedBy: USER,
					config: flow([
						step("Order", "https://status.example.com/orders", "[redacted]"),
						step("Log in", "https://status.example.com/login", "[redacted]"),
					]),
				})
				assert.deepStrictEqual(bodies(reordered.config), ['{"sku":"a-1"}', LOGIN_BODY])

				// The same step name on another origin gets nothing.
				const moved = yield* Effect.flip(
					service.update(ORG, monitor.id, {
						updatedBy: USER,
						config: flow([step("Log in", "https://elsewhere.example.net/login", "[redacted]")]),
					}),
				)
				assert.strictEqual(
					moved.message,
					"Step 1 (Log in) has no stored body to keep; send the real body",
				)
			}).pipe(Effect.provide(makeLayer(testDb)))
		})
	})

	describe("request size limits", () => {
		it.effect("refuses an oversized body or URL, and a variable that is part of a step's host", () => {
			const testDb = createTestDb(trackedDbs)
			return Effect.gen(function* () {
				const service = yield* UptimeMonitorsService
				const create = (config: UptimeMonitorConfig) =>
					Effect.flip(
						service.create(ORG, { name: "Big", kind: config._tag, config, createdBy: USER }),
					)
				const body = yield* create(
					httpConfig(undefined, { method: "POST", body: repeat("b", UPTIME_MAX_BODY_LENGTH + 1) }),
				)
				assert.strictEqual(body._tag, "@maple/http/errors/UptimeMonitorValidationError")
				// The refusal says which limit, never what was sent.
				assert.isBelow(body.message.length, 300)
				const url = yield* create(
					httpConfig(`https://status.example.com/${repeat("p", UPTIME_MAX_URL_LENGTH)}`),
				)
				assert.strictEqual(url._tag, "@maple/http/errors/UptimeMonitorValidationError")
				const host = yield* create({
					_tag: "multistep",
					timeoutMs: 30_000,
					steps: [
						{
							name: "Start",
							method: "GET",
							url: "https://status.example.com/start",
							headers: {},
							assertions: [],
							extract: [{ name: "next", from: { _tag: "json_path", path: "next" } }],
						},
						{
							name: "Next",
							method: "GET",
							url: "https://status.example.com{{next}}",
							headers: {},
							assertions: [],
							extract: [],
						},
					],
				})
				assert.include(host.message, "Step 2 (Next): a variable can't be part of the URL's host")
				assert.deepStrictEqual(yield* service.list(ORG), [])
			}).pipe(Effect.provide(makeLayer(testDb)))
		})

		it.effect("still reads a monitor saved past a limit, and leaves only it off the probe list", () => {
			const testDb = createTestDb(trackedDbs)
			return Effect.gen(function* () {
				const service = yield* UptimeMonitorsService
				const healthy = yield* createHttp("healthy")
				const oversized = yield* createHttp("oversized")
				const longUrl = `https://status.example.com/${repeat("p", UPTIME_MAX_URL_LENGTH)}`
				yield* Effect.promise(() =>
					executeSql(
						testDb,
						`update uptime_monitors
						 set config_json = jsonb_set(config_json, '{url}', to_jsonb($1::text)) where id = $2`,
						[longUrl, oversized.id],
					),
				)
				const read = yield* service.get(ORG, oversized.id)
				assert.strictEqual(read.config._tag === "http" ? read.config.url : null, longUrl)
				assert.lengthOf(yield* service.list(ORG), 2)
				assert.deepStrictEqual(
					Arr.map(yield* service.listProbeTargets, (target) => target.id),
					[healthy.id],
				)
				// Saving it again within the limits puts it back on the list.
				yield* service.update(ORG, oversized.id, { updatedBy: USER, config: httpConfig() })
				assert.lengthOf(yield* service.listProbeTargets, 2)
			}).pipe(Effect.provide(makeLayer(testDb)))
		})

		it.effect("keeps a reported failure sentence at a bounded length", () => {
			const testDb = createTestDb(trackedDbs)
			return Effect.gen(function* () {
				const service = yield* UptimeMonitorsService
				const monitor = yield* createHttp("API")
				const failing = yield* current(monitor.id, 1_000, false)
				yield* service.recordChecks([
					new UptimeCheckReport({ ...failing, error: `Status 503 ${repeat("x", 5_000)}` }),
				])
				const stored = (yield* service.get(ORG, monitor.id)).state.lastCheck?.error ?? ""
				assert.lengthOf(stored, UPTIME_MAX_ERROR_LENGTH)
				assert.isTrue(Str.startsWith("Status 503 ")(stored))
			}).pipe(Effect.provide(makeLayer(testDb)))
		})
	})
})
