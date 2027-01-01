import { assert, describe, it } from "@effect/vitest"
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
import { TestClock } from "effect/testing"
import { HttpClient, type HttpClientRequest, HttpClientResponse } from "effect/http"

import { BillingCustomer, OrgId, UserId } from "@maple/domain/http"
import { AlertDestinationId, UptimeIntervalSeconds, UptimeMonitorId } from "@maple/primitives"
import {
	type UptimeCertificate,
	UPTIME_MAX_BODY_LENGTH,
	UPTIME_MAX_URL_LENGTH,
	UptimeCheckReport,
	type UptimeMonitorConfig,
	StoredUptimeMonitorConfig,
	type UptimeStep,
} from "@maple/domain/uptime"
import { Env } from "@maple/backend-platform/Env"
import { sealSecret, secretKeyringFromEnv } from "@maple/backend-platform/SecretBox"
import { uptimeMonitorHeadersSlot } from "@maple/backend-platform/secret-slots"
import { useFreshTestDb, executeSql, queryFirstRow, type TestDb } from "@maple/backend-testing/test-pglite"
import { Database } from "@maple/backend-platform/DatabaseLive"
import {
	UptimeMonitorAllowance,
	uptimeMonitorLimit,
	type UptimeMonitorAllowanceApi,
} from "./UptimeMonitorAllowance"

import { UptimeMonitorsService } from "./UptimeMonitorsService"

const freshDb = useFreshTestDb()

const ORG = Schema.decodeSync(OrgId)("org_uptime")
const OTHER_ORG = Schema.decodeSync(OrgId)("org_uptime_other")
const USER = Schema.decodeSync(UserId)("user_uptime")

const repeat = (text: string, count: number) => Str.repeat(count)(text)
const tokenOf = (url: string) =>
	Str.slice(Option.match(Str.lastIndexOf("/")(url), { onNone: () => 0, onSome: (index) => index + 1 }))(url)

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
			...Option.match(Option.fromUndefinedOr(certificate), {
				onNone: () => undefined,
				onSome: (certificate) => ({ certificate }),
			}),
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
			...Option.match(Option.fromUndefinedOr(extra.failuresToDown), {
				onNone: () => undefined,
				onSome: (failuresToDown) => ({ failuresToDown }),
			}),
			createdBy: USER,
		})
	})

describe("UptimeMonitorsService", () => {
	it.effect("creates, lists, updates, pauses, resumes and deletes a monitor", () =>
		Effect.gen(function* () {
			{
				const testDb = freshDb()
				yield* Effect.gen(function* () {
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
			}
			{
				// refuses configs that do not match the kind or reach private hosts
				const testDb = freshDb()
				yield* Effect.gen(function* () {
					const service = yield* UptimeMonitorsService
					const attempt = (kind: "http" | "tcp" | "dns", monitorConfig: UptimeMonitorConfig) =>
						Effect.flip(
							service.create(ORG, { name: "x", kind, config: monitorConfig, createdBy: USER }),
						)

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
			}
			{
				// folds a retried batch in order: a renewal before a failure is kept
				const testDb = freshDb()
				yield* Effect.gen(function* () {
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
			}
		}),
	)

	it.effect("drops a late report of the settings an edit replaced", () =>
		Effect.gen(function* () {
			yield* TestClock.setTime(10_000)
			const service = yield* UptimeMonitorsService
			const monitor = yield* createHttp("API", { failuresToDown: 1 })
			const late = yield* current(monitor.id, 11_000, false)
			yield* TestClock.setTime(12_000)
			yield* service.update(ORG, monitor.id, {
				config: httpConfig("https://new.example.com/health"),
				updatedBy: USER,
			})
			assert.strictEqual(yield* service.recordChecks([late]), 0)
			const { state } = yield* service.get(ORG, monitor.id)
			assert.strictEqual(state.status, "pending")
			assert.isNull(state.lastCheck)
			assert.deepStrictEqual(state.recent, [])

			yield* service.recordChecks([late, yield* current(monitor.id, 13_000, true)])
			assert.strictEqual((yield* service.get(ORG, monitor.id)).state.status, "up")
		}).pipe(Effect.provide(makeLayer(freshDb()))),
	)

	it.effect("counts a check in flight while the monitor is renamed", () =>
		Effect.gen(function* () {
			yield* TestClock.setTime(10_000)
			const service = yield* UptimeMonitorsService
			const monitor = yield* createHttp("API", { failuresToDown: 1 })
			const inFlight = yield* current(monitor.id, 11_000, false)
			yield* TestClock.setTime(12_000)
			yield* service.update(ORG, monitor.id, { name: "Public API", updatedBy: USER })
			assert.strictEqual(yield* service.recordChecks([inFlight]), 1)
			assert.strictEqual((yield* service.get(ORG, monitor.id)).state.status, "down")
		}).pipe(Effect.provide(makeLayer(freshDb()))),
	)

	it.effect("goes down after failures_to_down failures in a row and recovers on a success", () =>
		Effect.gen(function* () {
			{
				const testDb = freshDb()
				yield* Effect.gen(function* () {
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
			}
			{
				// applies both of two pings that race, and none to a monitor paused mid-ping
				const testDb = freshDb()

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
							Effect.orDie(
								service.update(ORG, monitor.id, { enabled: false, updatedBy: USER }),
							),
						),
					)
					const refused = yield* Effect.flip(service.recordPing(token, false))
					assert.strictEqual(refused._tag, "@maple/backend/uptime/HeartbeatNotFound")
					const paused = yield* service.get(ORG, monitor.id)
					assert.strictEqual(paused.state.status, "paused")
					assert.strictEqual(paused.state.recent.length, 2)
				})
				yield* program.pipe(Effect.provide(makeLayer(testDb, { database: racing.layer })))
			}
			{
				// refuses to send hidden header values to a URL on a new origin
				const testDb = freshDb()
				yield* Effect.gen(function* () {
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
			}
		}),
	)

	it.effect("records heartbeat pings by token", () =>
		Effect.gen(function* () {
			{
				const testDb = freshDb()
				yield* Effect.gen(function* () {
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

					// A tighter schedule waits for its first ping; another edit leaves the state alone.
					yield* service.update(ORG, monitor.id, { name: "backup", updatedBy: USER })
					assert.strictEqual((yield* service.get(ORG, monitor.id)).state.status, "up")
					yield* service.update(ORG, monitor.id, {
						config: { ...heartbeatConfig, schedule: { _tag: "interval", seconds: 60 } },
						updatedBy: USER,
					})
					assert.strictEqual((yield* service.get(ORG, monitor.id)).state.status, "pending")
					yield* service.recordPing(token, true)

					yield* service.recordPing(token, false)
					const down = yield* service.get(ORG, monitor.id)
					assert.strictEqual(down.state.status, "down")
					assert.strictEqual(down.state.consecutiveFailures, 1)
					assert.deepStrictEqual(
						Arr.map(down.state.recent, (check) => check.ok),
						[true, true, false],
					)

					const unknown = yield* Effect.flip(service.recordPing("not-a-real-token-000000", true))
					assert.strictEqual(unknown._tag, "@maple/backend/uptime/HeartbeatNotFound")

					yield* service.update(ORG, monitor.id, { enabled: false, updatedBy: USER })
					const paused = yield* Effect.flip(service.recordPing(token, true))
					assert.strictEqual(paused._tag, "@maple/backend/uptime/HeartbeatNotFound")
				}).pipe(Effect.provide(makeLayer(testDb)))
			}
			{
				// checks the plan's limit against the org's monitor count and meters creates and deletes
				const testDb = freshDb()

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
			}
			{
				// lets only one of two concurrent creates take the plan's last slot
				const testDb = freshDb()
				const allowance = Layer.succeed(UptimeMonitorAllowance, {
					limit: () => Effect.succeedSome(1),
					track: () => Effect.void,
				})
				yield* Effect.gen(function* () {
					const service = yield* UptimeMonitorsService
					const results = yield* Effect.all(
						[Effect.result(createHttp("first")), Effect.result(createHttp("second"))],
						{ concurrency: 2 },
					)
					assert.strictEqual(Arr.filter(results, Result.isSuccess).length, 1)
					const refused = Arr.findFirst(results, Result.isFailure)
					assert.strictEqual(
						Option.match(refused, {
							onNone: () => null,
							onSome: (failed) => failed.failure._tag,
						}),
						"@maple/http/errors/UptimeMonitorLimitReachedError",
					)
					assert.strictEqual((yield* service.list(ORG)).length, 1)
				}).pipe(Effect.provide(makeLayer(testDb, { allowance })))
			}
		}),
	)

	it.effect("refuses a monitor while its organization is being deleted", () => {
		const testDb = freshDb()
		const reserve = (org: string) =>
			Effect.promise(() =>
				executeSql(
					testDb,
					"INSERT INTO org_deletion_reservations (org_id, created_at) VALUES ($1, to_timestamp(0))",
					[org],
				),
			)
		return Effect.gen(function* () {
			const service = yield* UptimeMonitorsService
			yield* reserve(OTHER_ORG)
			yield* createHttp("another org's deletion")
			yield* reserve(ORG)
			const refused = yield* Effect.flip(createHttp("too late"))
			assert.strictEqual(refused._tag, "@maple/http/errors/UptimeMonitorValidationError")
			assert.strictEqual((yield* service.list(ORG)).length, 1)

			// A deletion that never finished stops blocking.
			yield* TestClock.adjust("16 minutes")
			yield* createHttp("after an abandoned deletion")
			assert.strictEqual((yield* service.list(ORG)).length, 2)
		}).pipe(Effect.provide(makeLayer(testDb)))
	})

	it.effect("counts a billing org's members against its one allowance", () =>
		Effect.gen(function* () {
			{
				const testDb = freshDb()
				const capsRead: Array<string> = []
				const allowance = Layer.succeed(UptimeMonitorAllowance, {
					limit: (customerId) =>
						Effect.sync(() => {
							capsRead.push(customerId)
							return Option.some(2)
						}),
					track: () => Effect.void,
				})
				yield* Effect.gen(function* () {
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
					const fromMember = yield* Effect.result(
						createHttp("member's second", { orgId: OTHER_ORG }),
					)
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
			}
			{
				// meters a member's monitors to the org that pays for it
				const testDb = freshDb()
				const metered: Array<string> = []
				const allowance = Layer.succeed(UptimeMonitorAllowance, {
					limit: () => Effect.succeed(Option.none<number>()),
					track: (customerId, _monitorId, delta) =>
						Effect.sync(() => void metered.push(`${customerId}:${delta}`)),
				})
				yield* Effect.gen(function* () {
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
			}
			{
				// tests an HTTP config against its assertions
				const testDb = freshDb()
				yield* Effect.gen(function* () {
					const service = yield* UptimeMonitorsService
					const result = yield* service.testHttp(httpConfig())
					assert.isFalse(result.ok)
					assert.strictEqual(result.statusCode, 503)
					assert.strictEqual(result.failedAssertion, "Status 503, expected 2xx")
					assert.strictEqual(result.bodyPrefix, Str.repeat(2048)("x"))
					assert.isTrue(result.bodyTruncated)

					const tcp = yield* Effect.flip(
						service.testHttp({
							_tag: "tcp",
							host: "db.example.com",
							port: 5432,
							timeoutMs: 5000,
						}),
					)
					assert.strictEqual(tcp._tag, "@maple/http/errors/UptimeMonitorValidationError")
					const local = yield* Effect.flip(
						service.testHttp(httpConfig("http://localhost:8080/health")),
					)
					assert.strictEqual(local._tag, "@maple/http/errors/UptimeMonitorValidationError")
				}).pipe(
					Effect.provide(
						makeLayer(testDb, { respond: { status: 503, body: Str.repeat(5000)("x") } }),
					),
				)
			}
			{
				// names a host Cloudflare refused to reach instead of reporting its 530
				const testDb = freshDb()
				yield* Effect.gen(function* () {
					const service = yield* UptimeMonitorsService
					const result = yield* service.testHttp(httpConfig("http://fbi.com/"))
					assert.isFalse(result.ok)
					assert.strictEqual(result.statusCode, null)
					assert.strictEqual(result.failedAssertion, null)
					assert.strictEqual(
						result.error,
						"Couldn't reach fbi.com: it doesn't resolve to a public address",
					)
				}).pipe(
					Effect.provide(
						makeLayer(testDb, { respond: { status: 530, body: "error code: 1016\n" } }),
					),
				)
			}
		}),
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
	it.effect("creates the rule with the monitor and keeps it in step through update, pause and delete", () =>
		Effect.gen(function* () {
			{
				const testDb = freshDb()
				yield* Effect.gen(function* () {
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
			}
			{
				// repairs a missing backing rule even when the monitor name stays the same
				const testDb = freshDb()
				yield* Effect.gen(function* () {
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
					const updated = yield* service.update(ORG, created.id, {
						updatedBy: USER,
						failuresToDown: 3,
					})
					assert.strictEqual((yield* backingRule(testDb, updated.alertRuleId))?.name, "Health")
				}).pipe(Effect.provide(makeLayer(testDb)))
			}
			{
				// refuses another org's destination and a name another rule already has
				const testDb = freshDb()
				yield* Effect.gen(function* () {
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
			}
			{
				// refuses a heartbeat cron schedule that does not parse
				const testDb = freshDb()
				yield* Effect.gen(function* () {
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
			}
		}),
	)

	it.effect("refuses a heartbeat cron schedule that never runs", () => {
		const testDb = freshDb()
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

		it.effect("seals every step's headers, and the probe gets them back in order", () =>
			Effect.gen(function* () {
				{
					const testDb = freshDb()
					yield* Effect.gen(function* () {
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
				}
				{
					// refuses a variable no earlier step extracts, and a literal private URL
					const testDb = freshDb()
					yield* Effect.gen(function* () {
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
				}
				{
					// keeps a step's hidden header value on edit only for the same step and origin
					const testDb = freshDb()
					yield* Effect.gen(function* () {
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
													{
														name: "token",
														from: { _tag: "json_path", path: "token" },
													},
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
				}
			}),
		)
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

		it.effect("stores header values sealed, and hands them back to the editor and the probe", () =>
			Effect.gen(function* () {
				{
					const testDb = freshDb()
					yield* Effect.gen(function* () {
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
						assert.deepStrictEqual(
							headersOf((yield* service.get(ORG, monitor.id)).config),
							SECRET,
						)
						const [target] = yield* service.listProbeTargets
						assert.deepStrictEqual(target === undefined ? null : headersOf(target.config), SECRET)
					}).pipe(Effect.provide(makeLayer(testDb)))
				}
				{
					// replaces and clears the sealed headers on update
					const testDb = freshDb()
					yield* Effect.gen(function* () {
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
				}
				{
					// does not open headers copied onto another org's monitor
					const testDb = freshDb()
					yield* Effect.gen(function* () {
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
				}
			}),
		)

		it.effect("sends only sealed headers, and warns about ones written into the config", () => {
			const testDb = freshDb()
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

		it.effect("reads older sealed header maps without accepting an inline body", () =>
			Effect.gen(function* () {
				{
					const testDb = freshDb()
					yield* Effect.gen(function* () {
						const service = yield* UptimeMonitorsService
						const monitor = yield* service.create(ORG, {
							name: "Old login",
							kind: "http",
							config: postConfig({ headers: SECRET }),
							createdBy: USER,
						})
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
						assert.isUndefined(bodyOf(read.config))
						const [target] = yield* service.listProbeTargets
						assert.isUndefined(target === undefined ? null : bodyOf(target.config))
					}).pipe(Effect.provide(makeLayer(testDb)))
				}
				{
					// opens a multi-step row sealed as one header map per step
					const testDb = freshDb()
					const steps: ReadonlyArray<UptimeStep> = [
						{
							name: "Log in",
							method: "POST" as const,
							url: "https://status.example.com/login",
							headers: { "X-Api-Key": "key-123" },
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
					yield* Effect.gen(function* () {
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
						assert.deepStrictEqual(
							read.config._tag === "multistep" ? read.config.steps : null,
							steps,
						)
					}).pipe(Effect.provide(makeLayer(testDb)))
				}
			}),
		)

		it.effect("keeps the stored body for a hidden one, at the same origin only", () => {
			const testDb = freshDb()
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

		it.effect(
			"re-evaluates [redacted] restoration and origin checks against the locked row under concurrency",
			() => {
				const testDb = freshDb()
				return Effect.gen(function* () {
					const racing = yield* racingDatabase(testDb)
					yield* Effect.gen(function* () {
						const service = yield* UptimeMonitorsService
						const monitor = yield* service.create(ORG, {
							name: "Auth check",
							kind: "http",
							config: httpConfig("https://status.example.com/health", {
								headers: { Authorization: "Bearer old-token" },
							}),
							createdBy: USER,
						})

						// Case 1: Concurrent secret rotation lands right before the locked update runs.
						// A concurrent edit sending `[redacted]` must restore the rotated secret, not the stale one.
						yield* racing.arm(
							1,
							Effect.asVoid(
								Effect.orDie(
									service.update(ORG, monitor.id, {
										updatedBy: USER,
										config: httpConfig("https://status.example.com/health", {
											headers: { Authorization: "Bearer rotated-token" },
										}),
									}),
								),
							),
						)
						const updatedPath = yield* service.update(ORG, monitor.id, {
							updatedBy: USER,
							config: httpConfig("https://status.example.com/v2/health", {
								headers: { Authorization: "[redacted]" },
							}),
						})
						assert.strictEqual(
							updatedPath.config._tag === "http"
								? updatedPath.config.headers.Authorization
								: null,
							"Bearer rotated-token",
						)

						// Case 2: Concurrent origin change lands right before a `[redacted]` edit runs.
						// Re-running `refuseRedactedForNewOrigin` against the locked row must reject it.
						yield* racing.arm(
							1,
							Effect.asVoid(
								Effect.orDie(
									service.update(ORG, monitor.id, {
										updatedBy: USER,
										config: httpConfig("https://other.example.net/health", {
											headers: { Authorization: "Bearer other-origin-token" },
										}),
									}),
								),
							),
						)
						const originRace = yield* Effect.flip(
							service.update(ORG, monitor.id, {
								updatedBy: USER,
								config: httpConfig("https://status.example.com/v3/health", {
									headers: { Authorization: "[redacted]" },
								}),
							}),
						)
						assert.strictEqual(originRace._tag, "@maple/http/errors/UptimeMonitorValidationError")
						const persisted = yield* service.get(ORG, monitor.id)
						assert.strictEqual(
							persisted.config._tag === "http" ? persisted.config.url : null,
							"https://other.example.net/health",
						)
						assert.strictEqual(
							persisted.config._tag === "http" ? persisted.config.headers.Authorization : null,
							"Bearer other-origin-token",
						)
					}).pipe(Effect.provide(makeLayer(testDb, { database: racing.layer })))
				})
			},
		)
	})

	describe("request size limits", () => {
		it.effect("refuses an oversized body or URL, and a variable that is part of a step's host", () => {
			const testDb = freshDb()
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
	})
})
