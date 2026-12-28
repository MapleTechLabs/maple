import { describe, expect, it } from "@effect/vitest"
import { encodePublicId, PublicIdPrefixes, type V2MigrationUpdateParams } from "@maple/domain/http/v2"
import { numbersMatch } from "@maple/domain/migration/check"
import {
	DEFAULT_MIGRATION_HISTORY_DAYS,
	MIGRATION_CODE_TTL_MS,
	MIGRATION_DAY_MS,
	MIGRATION_ISSUES_MAX,
	MIGRATION_ITEMS_MAX,
	MIGRATION_SERVICE_SILENT_MS,
	MigrationConflictError,
	MigrationInvalidError,
	MigrationNotFoundError,
	type MigrationScope,
} from "@maple/domain/migration/model"
import type { MigrationItemReport } from "@maple/domain/migration/reports"
import { migrationUsageOf } from "@maple/domain/migration/usage"
import * as Policy from "@maple/domain/policy"
import { DEFAULT_RETENTION_DAYS } from "@maple/domain/retention"
import { OrgId, RoleName, UserId } from "@maple/domain/http"
import { ApiKeyId, type MigrationId } from "@maple/primitives"
import { type PollersClusterTrigger, PollersClusterWake } from "@maple/backend-platform/cluster-wake"
import { EnvTestLive, testEnvConfig } from "@maple/backend-testing/env-test-support"
import {
	executeSql,
	queryFirstRow,
	testEdgeCache,
	useFreshTestDb,
	type TestDb,
} from "@maple/backend-testing/test-pglite"
import { Array as Arr, ConfigProvider, Effect, Layer, Schema, String as Str } from "effect"
import { TestClock } from "effect/testing"
import { CliDeviceAuthService, MIGRATION_DEVICE_NAME } from "@maple/backend-core/auth/CliDeviceAuthService"
import { MigrationService } from "./MigrationService"
import { pullRequestLabel } from "./migration-reports"
import { namesOf } from "./migration-activity"

const freshDb = useFreshTestDb()

const orgId = Schema.decodeSync(OrgId)("org_migration")
const otherOrg = Schema.decodeSync(OrgId)("org_elsewhere")
const userId = Schema.decodeSync(UserId)("user_ana")
const engineer = Schema.decodeSync(RoleName)("org:engineer")
const NOW = Date.UTC(2026, 11, 20, 12)
const HOUR = 3_600_000

/** Every wake of the importer. */
const wakes: Array<PollersClusterTrigger> = []

const services = (db: TestDb) =>
	Layer.mergeAll(MigrationService.layer, CliDeviceAuthService.layer).pipe(
		Layer.provide(
			Layer.mergeAll(
				db.layer,
				testEdgeCache(db),
				Layer.succeed(PollersClusterWake, {
					trigger: (wake) => Effect.sync(() => void wakes.push(wake)),
				}),
				EnvTestLive.pipe(
					Layer.provide(ConfigProvider.layer(ConfigProvider.fromUnknown(testEnvConfig()))),
				),
			),
		),
	)

/** The database of the running test. */
let opened: TestDb

const withDb = <A, E>(run: (db: TestDb) => Effect.Effect<A, E, MigrationService | CliDeviceAuthService>) =>
	Effect.gen(function* () {
		const db = freshDb()
		opened = db
		yield* TestClock.setTime(NOW)
		return yield* run(db).pipe(Effect.provide(services(db)))
	})

const sql = (db: TestDb, text: string, params: unknown[] = []) =>
	Effect.promise(() => executeSql(db, text, params))
const count = (db: TestDb, from: string) =>
	Effect.promise(() => queryFirstRow<{ n: number }>(db, `select count(*)::int as n from ${from}`)).pipe(
		Effect.map((row) => row?.n ?? 0),
	)

/** The test clock stands still; calls a second apart are told apart in the activity. */
const tick = TestClock.adjust(1000)

/** What the start route does: mint the code, then start or join the migration with it. */
const start = Effect.fnUntraced(function* (org: OrgId = orgId) {
	const code = yield* (yield* CliDeviceAuthService).createHandoff(
		{
			orgId: org,
			userId,
			roles: [engineer],
			permissions: Policy.grantsOf([engineer]),
			userEmail: null,
		},
		"migration",
	)
	const started = yield* (yield* MigrationService).start({ orgId: org, userId }, code)
	// What the person tells the agent first. Its own test is below.
	yield* sql(opened, "update migrations set scope = coalesce(scope, 'both')")
	return { code: code.code, ...started }
})

const update = (id: MigrationId, change: V2MigrationUpdateParams) =>
	Effect.andThen(
		tick,
		MigrationService.use((migrations) => migrations.update(orgId, id, change)),
	)

const decide = (decision: { readonly scope?: MigrationScope; readonly import?: "pause" | "resume" }) =>
	Effect.andThen(
		tick,
		MigrationService.use((migrations) => migrations.reportDecision(orgId, decision)),
	)

const reportSentry = (state: "found" | "needs_access" | "reading" | "read", finished = false) =>
	MigrationService.use((migrations) =>
		migrations.reportTools(orgId, {
			tools: [
				{
					tool: "sentry",
					name: "Sentry",
					state,
					signals: [
						{ signal: "logs", days: 60, records: 6_000, bytes: 60_000_000_000 },
						{ signal: "traces", days: 10, records: 1_000, bytes: 1_000 },
						{ signal: "metrics", unavailable: "Sentry has no export for metrics" },
					],
				},
			],
			finished,
		}),
	)

const reportServices = (...names: ReadonlyArray<string>) =>
	MigrationService.use((migrations) =>
		migrations.reportServices(
			orgId,
			Arr.map(names, (service) => ({ service, tools: ["sentry"] })),
		),
	)

const texts = (migration: { readonly activity: ReadonlyArray<{ readonly text: string }> }) =>
	Arr.reverse(Arr.map(migration.activity, (line) => line.text))

const goLive = (db: TestDb, service: string, at: number) =>
	sql(db, "update migration_services set live_since = $1::jsonb where service = $2", [
		JSON.stringify({ traces: at, logs: null, metrics: null }),
		service,
	])

const insertDashboard = (db: TestDb, id: string, org: string) =>
	sql(
		db,
		`insert into dashboards (org_id, id, name, payload_json, created_at, updated_at, created_by, updated_by)
		values ($1, $2, 'Checkout', '{}'::jsonb, now(), now(), 'user_ana', 'user_ana')`,
		[org, id],
	)
const insertAlertRule = (db: TestDb, id: string, enabled: boolean) =>
	sql(
		db,
		`insert into alert_rules (id, org_id, name, enabled, severity, signal_type, comparator, threshold, thresholds_json,
			window_minutes, destination_ids_json, reducer, no_data_behavior, created_at, updated_at, created_by, updated_by)
		values ($1, 'org_migration', 'Errors', $2, 'critical', 'error_rate', 'gt', 1, '[]'::jsonb, 5, '[]'::jsonb,
			'identity', 'skip', now(), now(), 'user_ana', 'user_ana')`,
		[id, enabled],
	)

const DASHBOARD = "018f2b3c-4d5e-4f70-8192-a3b4c5d6e7f8"
const OTHER_DASHBOARD = "018f2b3c-4d5e-4f70-8192-a3b4c5d6e7f9"
const RULE = "018f2b3c-4d5e-4f70-8192-a3b4c5d6e7a1"

const item = (over: Partial<MigrationItemReport> = {}): MigrationItemReport => ({
	tool: "sentry",
	kind: "dashboard",
	source_id: "42",
	name: "Checkout",
	state: "found",
	...over,
})

describe("starting", () => {
	it.effect("two people at once get one migration and a code each", () =>
		withDb((db) =>
			Effect.gen(function* () {
				const [first, second] = yield* Effect.all([start(), start()], { concurrency: "unbounded" })
				expect(first.migration.id).toBe(second.migration.id)
				expect(Arr.filter([first, second], (started) => started.isNew)).toHaveLength(1)
				expect(first.code).toMatch(/^maple_mg_/)
				expect(yield* count(db, "migrations")).toBe(1)
				expect(yield* count(db, "migration_agents")).toBe(2)

				const migration = second.migration
				expect(migration.history_selection).toEqual(DEFAULT_MIGRATION_HISTORY_DAYS)
				expect(migration.next_step).toMatchObject({ code: "waiting_for_agent", step: "connect" })
				expect(texts(migration)).toEqual(["Started the migration"])

				// The database refuses a second open one, whoever writes it.
				const again = yield* Effect.promise(() =>
					executeSql(
						db,
						`insert into migrations (id, org_id, created_by, history, import_state, created_at, updated_at)
						select gen_random_uuid()::text, org_id, created_by, history, import_state, now(), now() from migrations`,
					).then(
						() => "inserted",
						(error: unknown) => String(error),
					),
				)
				expect(again).toContain("migrations_org_open_unq")
			}),
		),
	)

	it.effect("current is the open one, else the latest, else none, and only of this organization", () =>
		withDb(() =>
			Effect.gen(function* () {
				const migrations = yield* MigrationService
				expect(yield* migrations.current(orgId)).toBeNull()
				const first = yield* start()
				yield* update(first.migration.id, { end: "stop" })
				expect((yield* migrations.current(orgId))?.id).toBe(first.migration.id)

				yield* TestClock.adjust(1000)
				const second = yield* start()
				expect(second.isNew).toBe(true)
				expect((yield* migrations.current(orgId))?.id).toBe(second.migration.id)
				expect(yield* migrations.current(otherOrg)).toBeNull()
				expect(yield* Effect.flip(migrations.get(otherOrg, second.migration.id))).toBeInstanceOf(
					MigrationNotFoundError,
				)

				const list = yield* migrations.list(orgId, { limit: 10, offset: 0 })
				expect(Arr.map(list, (row) => [row.id, row.next_step.code])).toEqual([
					[second.migration.id, "waiting_for_agent"],
					[first.migration.id, "stopped"],
				])
			}),
		),
	)

	it.effect("reading it with the key of its agent shows that the agent is at work, once a minute", () =>
		withDb((db) =>
			Effect.gen(function* () {
				const migrations = yield* MigrationService
				const { code, migration } = yield* start()
				yield* (yield* CliDeviceAuthService).poll(code)
				const key = yield* Effect.promise(() =>
					queryFirstRow<{ id: string }>(db, "select api_key_id as id from migration_agents"),
				)
				const agentKey = Schema.decodeUnknownSync(ApiKeyId)(key?.id)
				const otherKey = Schema.decodeSync(ApiKeyId)("018f2b3c-4d5e-4f70-8192-a3b4c5d6e7b2")
				const seenAfterReading = (apiKeyId?: ApiKeyId) =>
					Effect.map(migrations.current(orgId, apiKeyId), (read) => read?.agent_last_seen_at)

				yield* TestClock.adjust("2 minutes")
				expect(yield* seenAfterReading()).toBe("2026-12-20T12:00:00.000Z")
				expect(yield* seenAfterReading(otherKey)).toBe("2026-12-20T12:00:00.000Z")
				expect(yield* seenAfterReading(agentKey)).toBe("2026-12-20T12:02:00.000Z")
				yield* TestClock.adjust("30 seconds")
				expect(yield* seenAfterReading(agentKey)).toBe("2026-12-20T12:02:00.000Z")
				expect((yield* migrations.get(orgId, migration.id)).agent_last_seen_at).toBe(
					"2026-12-20T12:02:00.000Z",
				)
			}),
		),
	)
})

describe("the code", () => {
	it.effect("connects one agent and gives the migration its key", () =>
		withDb((db) =>
			Effect.gen(function* () {
				const auth = yield* CliDeviceAuthService
				const { code, migration } = yield* start()
				yield* tick
				const claims = yield* Effect.all([auth.poll(code), auth.poll(code)], {
					concurrency: "unbounded",
				})
				expect(Arr.map(claims, (claim) => claim.status).sort()).toEqual(["complete", "expired"])
				expect((yield* auth.poll(code)).status).toBe("expired")

				const bound = yield* Effect.promise(() =>
					queryFirstRow<{ name: string }>(
						db,
						"select k.name from migration_agents a join api_keys k on k.id = a.api_key_id",
					),
				)
				expect(bound?.name).toBe(MIGRATION_DEVICE_NAME)
				const connected = yield* (yield* MigrationService).get(orgId, migration.id)
				expect(connected.connected_at).not.toBeNull()
				expect(connected.agent_last_seen_at).not.toBeNull()
				expect(connected.next_step.code).toBe("finding_tools")
				expect(texts(connected)).toEqual(["Started the migration", "Your coding agent connected"])
			}),
		),
	)

	it.effect("connects nothing once the migration is stopped or the hour is over", () =>
		withDb((db) =>
			Effect.gen(function* () {
				const auth = yield* CliDeviceAuthService
				const stopped = yield* start()
				yield* update(stopped.migration.id, { end: "stop" })
				expect((yield* auth.poll(stopped.code)).status).toBe("expired")
				// The claim rolled back as a whole: no key was made.
				expect(yield* count(db, "api_keys")).toBe(0)
				expect(yield* count(db, "migration_agents where api_key_id is not null")).toBe(0)

				yield* TestClock.adjust(1000)
				const late = yield* start()
				yield* TestClock.adjust(MIGRATION_CODE_TTL_MS)
				expect((yield* auth.poll(late.code)).status).toBe("expired")
				const migration = yield* (yield* MigrationService).get(orgId, late.migration.id)
				expect(migration.next_step.code).toBe("code_expired")
			}),
		),
	)

	it.effect("a typed device name can't take the marker", () =>
		withDb((db) =>
			Effect.gen(function* () {
				yield* (yield* CliDeviceAuthService).start(MIGRATION_DEVICE_NAME, "someone")
				const row = yield* Effect.promise(() =>
					queryFirstRow<{ device_name: string }>(
						db,
						"select device_name from cli_device_authorizations",
					),
				)
				expect(row?.device_name).toBe("Maple CLI")
			}),
		),
	)
})

describe("changes by a person", () => {
	it.effect("chooses the history until the import starts", () =>
		withDb((db) =>
			Effect.gen(function* () {
				const { migration } = yield* start()
				const changed = yield* update(migration.id, {
					history_selection: { logs: 90, traces: 0 },
				})
				expect(changed.history_selection).toEqual({ logs: 90, traces: 0, metrics: 90, events: 30 })
				expect(changed.activity[0]).toMatchObject({
					actor: "person",
					text: "Changed the history to import: 90 days of logs and no traces",
				})
				const same = yield* update(migration.id, { history_selection: { logs: 90 } })
				expect(same.activity).toHaveLength(changed.activity.length)

				yield* sql(db, "update migrations set import_approved_at = now()")
				expect(
					yield* Effect.flip(update(migration.id, { history_selection: { logs: 7 } })),
				).toBeInstanceOf(MigrationConflictError)
			}),
		),
	)

	it.effect("takes less history while the import waits for a card, and not more", () =>
		withDb((db) =>
			Effect.gen(function* () {
				const { migration } = yield* start()
				yield* sql(
					db,
					"update migrations set import_approved_at = now(), needs_card = true, next_attempt_at = now()",
				)
				const more = yield* Effect.flip(
					update(migration.id, { history_selection: { logs: 7, traces: 90 } }),
				)
				expect(more.message).toBe("The import has started, so you can only take fewer days.")
				const less = yield* update(migration.id, { history_selection: { logs: 7 } })
				expect(less.history_selection.logs).toBe(7)
				// It goes on at once instead of at its next try.
				expect(yield* count(db, "migrations where next_attempt_at is null and not needs_card")).toBe(
					1,
				)
			}),
		),
	)

	it.effect("says a pull request is merged", () =>
		withDb(() =>
			Effect.gen(function* () {
				const migrations = yield* MigrationService
				const { migration } = yield* start()
				yield* reportSentry("read", true)
				const url = "https://github.com/acme/shop/pull/412"
				const sending = { url, purpose: "send", state: "open" } as const
				// Without its services the import would have nothing to wait for.
				const tooEarly = yield* Effect.flip(migrations.reportPullRequest(orgId, sending))
				expect(tooEarly).toBeInstanceOf(MigrationInvalidError)
				expect(tooEarly.message).toContain("report_migration_services first")
				yield* migrations.reportPullRequest(orgId, { ...sending, purpose: "remove" })
				expect(yield* Effect.flip(migrations.reportPullRequest(orgId, sending))).toEqual(tooEarly)
				yield* reportServices("api")
				yield* migrations.reportPullRequest(orgId, sending)
				const merged = yield* update(migration.id, { pull_request_merged: url })
				expect(merged.pull_requests).toMatchObject([{ url, purpose: "send", state: "merged" }])
				expect(merged.next_step.code).toBe("waiting_for_data")
				expect(merged.activity[0]).toMatchObject({
					actor: "person",
					text: "The pull request is merged: acme/shop#412",
				})
				// The agent sends what it knew before.
				const replayed = yield* migrations.reportPullRequest(orgId, sending)
				expect(replayed.pull_requests).toMatchObject([{ url, state: "merged" }])
				expect(texts(replayed)).toEqual(texts(merged))
				expect(
					yield* Effect.flip(update(migration.id, { pull_request_merged: `${url}3` })),
				).toBeInstanceOf(MigrationInvalidError)
			}),
		),
	)

	it.effect("ending revokes the keys of its agents, and no other", () =>
		withDb((db) =>
			Effect.gen(function* () {
				const auth = yield* CliDeviceAuthService
				const first = yield* start()
				yield* auth.poll(first.code)
				yield* start()
				yield* update(first.migration.id, { end: "stop" })
				expect(yield* count(db, "api_keys where revoked")).toBe(1)

				yield* tick
				const second = yield* start()
				yield* auth.poll(second.code)
				expect(yield* count(db, "api_keys where not revoked")).toBe(1)
			}),
		),
	)

	it.effect("pauses, resumes and retries the import", () =>
		withDb((db) =>
			Effect.gen(function* () {
				const { migration } = yield* start()
				expect((yield* decide({ import: "pause" })).import_state).toBe("paused")
				expect((yield* update(migration.id, { import: "resume" })).import_state).toBe("waiting")
				yield* sql(
					db,
					`update migrations set import_state = 'failed', import_error = 'x', import_started_at = now(),
						silent_email_at = now()`,
				)
				expect(yield* Effect.flip(decide({ import: "pause" }))).toBeInstanceOf(MigrationInvalidError)
				expect(yield* update(migration.id, { import: "resume" })).toMatchObject({
					import_state: "running",
					import_error: null,
				})
				// The failure is over, so the next problem gets its email.
				expect(yield* count(db, "migrations where silent_email_at is null")).toBe(1)
				yield* sql(db, "update migrations set import_state = 'done'")
				expect(yield* Effect.flip(update(migration.id, { import: "resume" }))).toBeInstanceOf(
					MigrationConflictError,
				)
				expect(yield* Effect.flip(decide({ import: "pause" }))).toBeInstanceOf(MigrationInvalidError)
				// Files of a service that went live late.
				yield* sql(
					db,
					`insert into migration_files (org_id, migration_id, tool, signal, day, part, state, records, bytes,
						created_at, updated_at)
					values ($1, $2, 'sentry', 'logs', '2026-12-10', 0, 'stored', 1, 1, now(), now())`,
					[orgId, migration.id],
				)
				expect((yield* decide({ import: "pause" })).import_state).toBe("paused")
			}),
		),
	)

	it.effect("goes on without a tool and a service", () =>
		withDb(() =>
			Effect.gen(function* () {
				const { migration } = yield* start()
				yield* reportSentry("needs_access")
				yield* reportServices("api")
				const skipped = yield* update(migration.id, { skip_tool: "sentry", skip_service: "api" })
				expect(skipped.tools[0]).toMatchObject({ state: "skipped", note: null, access_url: null })
				const [summary] = yield* (yield* MigrationService).list(orgId, { limit: 1, offset: 0 })
				expect(summary?.tools).toEqual([])
				expect(skipped.services[0]?.skipped).toBe(true)
				expect(skipped.next_step.code).toBe("finding_tools")
				expect(
					Arr.take(
						Arr.map(skipped.activity, (line) => line.text),
						2,
					),
				).toEqual(["Went on without api", "Went on without Sentry"])
				// The agent asking again doesn't bother the person again.
				expect((yield* reportSentry("needs_access")).tools[0]?.state).toBe("skipped")
				expect((yield* reportSentry("reading")).tools[0]?.state).toBe("reading")

				expect(yield* Effect.flip(update(migration.id, { skip_tool: "nope" }))).toBeInstanceOf(
					MigrationInvalidError,
				)
				expect(yield* Effect.flip(update(migration.id, { skip_service: "nope" }))).toBeInstanceOf(
					MigrationInvalidError,
				)
			}),
		),
	)

	it.effect("accepts only an item that differs, and a refused change changes nothing", () =>
		withDb((db) =>
			Effect.gen(function* () {
				const migrations = yield* MigrationService
				const { migration } = yield* start()
				yield* reportSentry("read")
				yield* migrations.linkItems(orgId, [item({ kind: "other", state: "created" })])
				const [row] = yield* migrations.listItems(orgId, migration.id, {}, { limit: 10, offset: 0 })
				const id = row?.id ?? ""
				expect(
					yield* Effect.flip(
						update(migration.id, {
							history_selection: { logs: 7 },
							accept_items: [{ id, checked_at: "" }],
						}),
					),
				).toBeInstanceOf(MigrationConflictError)
				expect((yield* migrations.get(orgId, migration.id)).history_selection.logs).toBe(30)

				yield* sql(db, "update migration_items set check_state = 'differs'")
				const accepted = yield* update(migration.id, { accept_items: [{ id, checked_at: "" }] })
				expect(accepted.item_counts[0]).toMatchObject({ created: 1, accepted: 1, differs: 0 })
				expect(
					yield* Effect.flip(
						update(migration.id, { accept_items: [{ id: "no-such-item", checked_at: "" }] }),
					),
				).toBeInstanceOf(MigrationInvalidError)
			}),
		),
	)

	it.effect("finishes only after the check, stops any time, and then stays closed", () =>
		withDb((db) =>
			Effect.gen(function* () {
				const migrations = yield* MigrationService
				const { migration } = yield* start()
				expect(yield* Effect.flip(update(migration.id, { end: "finish" }))).toBeInstanceOf(
					MigrationConflictError,
				)
				yield* sql(db, "update migrations set check_finished_at = now()")
				const finished = yield* update(migration.id, { end: "finish" })
				expect(finished.finished_at).not.toBeNull()
				expect(finished.next_step).toMatchObject({ turn: "done", code: "finished" })
				for (const change of [{ end: "stop" }, { import: "resume" }] as const) {
					expect(yield* Effect.flip(update(migration.id, change))).toBeInstanceOf(
						MigrationConflictError,
					)
				}
				expect(yield* Effect.flip(migrations.touch(orgId, {}))).toBeInstanceOf(MigrationNotFoundError)
			}),
		),
	)
})

describe("the agent's reports", () => {
	it.effect("are idempotent and write activity only when something changed", () =>
		withDb(() =>
			Effect.gen(function* () {
				const migrations = yield* MigrationService
				yield* start()
				const report = Effect.gen(function* () {
					yield* tick
					yield* migrations.touch(orgId, { agent: "Claude\nCode" })
					yield* tick
					yield* migrations.reportTools(orgId, {
						tools: [
							{ tool: "sentry", name: "Sentry", state: "read" },
							{
								tool: "honeycomb",
								name: "Honeycomb",
								state: "needs_access",
								note: "A key that can read datasets",
								access_url: "https://ui.honeycomb.io/account",
							},
						],
						finished: false,
					})
					yield* tick
					yield* reportServices("api", "web")
					yield* tick
					yield* migrations.linkItems(orgId, [
						item(),
						item({
							source_id: "43",
							kind: "alert",
							state: "cannot_move",
							reason: "Uses a profile",
						}),
					])
					yield* tick
					yield* migrations.reportPullRequest(orgId, {
						url: "https://github.com/acme/shop/pull/412",
						purpose: "send",
						state: "open",
					})
					yield* tick
					return yield* migrations.reportProblem(orgId, {
						step: "find",
						tool: "honeycomb",
						problem: "The API answers 401",
					})
				})
				const once = yield* report
				const twice = yield* report
				expect(twice.activity).toEqual(once.activity)
				expect(twice.agent_name).toBe("Claude Code")
				expect(twice.tools).toHaveLength(2)
				expect(twice.tools).toMatchObject([
					{ id: "honeycomb", adapter: "written", state: "needs_access" },
					{ id: "sentry", adapter: "ready", state: "read" },
				])
				expect(twice.services).toHaveLength(2)
				expect(twice.pull_requests).toHaveLength(1)
				expect(twice.problems).toHaveLength(1)
				expect(texts(twice)).toEqual([
					"Started the migration",
					"Claude Code connected",
					"Found Sentry and Honeycomb",
					"Needs access to Honeycomb",
					"Read Sentry",
					"Found 2 services: api and web",
					"Found 1 dashboard",
					"Can't move 1 alert",
					"Opened a pull request: acme/shop#412",
					"Ran into a problem",
				])
			}),
		),
	)

	it.effect("a tool that was read stays read when a later run reports its steps", () =>
		withDb(() =>
			Effect.gen(function* () {
				yield* start()
				const read = yield* reportSentry("read", true)
				for (const state of ["found", "reading", "needs_access"] as const) {
					const again = yield* reportSentry(state)
					expect(again.tools).toEqual(read.tools)
					expect(again.next_step.code).toBe(read.next_step.code)
					expect(texts(again)).toEqual(texts(read))
				}
				const migrations = yield* MigrationService
				const skipped = yield* migrations.reportTools(orgId, {
					tools: [{ tool: "sentry", name: "Sentry", state: "skipped" }],
					finished: false,
				})
				expect(skipped.tools[0]?.state).toBe("skipped")
			}),
		),
	)

	it.effect("keep only plain web addresses", () =>
		withDb(() =>
			Effect.gen(function* () {
				const migrations = yield* MigrationService
				const { migration } = yield* start()
				const tools = (access_url: string) =>
					Effect.map(
						migrations.reportTools(orgId, {
							tools: [{ tool: "sentry", name: "Sentry", state: "needs_access", access_url }],
							finished: false,
						}),
						(view) => view.tools[0]?.access_url,
					)
				expect(yield* tools("HTTPS://Sentry.io/settings")).toBe("https://sentry.io/settings")
				expect(yield* tools("https://sentry.io@evil.test/")).toBeNull()
				yield* migrations.linkItems(orgId, [item({ source_url: "javascript:alert(1)" })])
				const [row] = yield* migrations.listItems(orgId, migration.id, {}, { limit: 1, offset: 0 })
				expect(row?.source_url).toBeNull()
				expect(
					yield* Effect.flip(
						migrations.reportPullRequest(orgId, {
							url: "https://github.com/acme/shop/pull/1;ls",
							purpose: "send",
							state: "open",
						}),
					),
				).toBeInstanceOf(MigrationInvalidError)
			}),
		),
	)

	it.effect("issues do not use up the room for items", () =>
		withDb((db) =>
			Effect.gen(function* () {
				const migrations = yield* MigrationService
				const { migration } = yield* start()
				yield* reportSentry("read")
				const fill = (kind: string, count: number) =>
					sql(
						db,
						`insert into migration_items (id, org_id, migration_id, tool, kind, source_id, name, state, check_state, created_at, updated_at)
						select gen_random_uuid()::text, $1, $2, 'sentry', $3, n::text, 'x', 'found', 'unchecked', now(), now()
						from generate_series(1, $4::int) n`,
						[orgId, migration.id, kind, count],
					)
				yield* fill("issue", MIGRATION_ISSUES_MAX)
				yield* migrations.linkItems(orgId, [item({ source_id: "a" })])
				const issue = { ...item({ source_id: "new" }), kind: "issue" as const }
				const tooMany = yield* Effect.flip(migrations.linkItems(orgId, [issue]))
				expect(tooMany.message).toContain("at most 20000 issues")
				yield* sql(db, "delete from migration_items where kind = 'dashboard'")
				yield* fill("other", MIGRATION_ITEMS_MAX)
				const full = yield* Effect.flip(migrations.linkItems(orgId, [item({ source_id: "b" })]))
				expect(full.message).toContain("at most 5000 items")
			}),
		),
	)

	it.effect("a problem told again keeps what was said about it, and only the same blocker its time", () =>
		withDb(() =>
			Effect.gen(function* () {
				const migrations = yield* MigrationService
				yield* start()
				const about = { step: "find", problem: "The API answers 401", blocking: true } as const
				const first = yield* migrations.reportProblem(orgId, {
					...about,
					tool: "honeycomb",
					minutes: 5,
				})
				yield* tick
				const again = yield* migrations.reportProblem(orgId, { ...about, helped: "A management key" })
				expect(again.problems).toMatchObject([
					{ tool: "honeycomb", minutes: 5, helped: "A management key" },
				])
				expect(again.blocker).toEqual(first.blocker)
				yield* tick
				const other = yield* migrations.reportProblem(orgId, { ...about, problem: "No disk space" })
				expect(other.blocker?.reported_at).not.toBe(first.blocker?.reported_at)
			}),
		),
	)

	it.effect("a blocker stays until the next report that isn't one", () =>
		withDb(() =>
			Effect.gen(function* () {
				const migrations = yield* MigrationService
				yield* start()
				const stuck = yield* migrations.reportProblem(orgId, {
					step: "find",
					problem: "The export is refused for this plan",
					title: "Sentry refuses the export",
					blocking: true,
				})
				expect(stuck.next_step.code).toBe("agent_stuck")
				expect(stuck.blocker).toMatchObject({ title: "Sentry refuses the export" })
				expect((yield* migrations.touch(orgId, {})).next_step.code).toBe("agent_stuck")
				const onward = yield* reportSentry("reading")
				expect(onward.blocker).toBeNull()
				expect(onward.next_step).toMatchObject({ code: "reading_tools", subject: "Sentry" })
			}),
		),
	)

	it.effect("refuses what can't be right", () =>
		withDb(() =>
			Effect.gen(function* () {
				const migrations = yield* MigrationService
				yield* start()
				const refused = [
					// finished with a tool still open
					reportSentry("reading", true),
					// an adapter Maple doesn't have
					migrations.reportTools(orgId, {
						tools: [{ tool: "honeycomb", name: "Honeycomb", state: "found", adapter: "ready" }],
						finished: false,
					}),
					// more tools than a migration holds
					migrations.reportTools(orgId, {
						tools: Arr.makeBy(21, (index) => ({
							tool: `tool-${index}`,
							name: "Tool",
							state: "found" as const,
						})),
						finished: false,
					}),
					// an item of a tool nobody reported
					migrations.linkItems(orgId, [item()]),
				]
				for (const report of refused) {
					expect(yield* Effect.flip(report)).toBeInstanceOf(MigrationInvalidError)
				}
				expect((yield* migrations.current(orgId))?.tools).toEqual([])
			}),
		),
	)

	it.effect("links only what exists in this organization", () =>
		withDb((db) =>
			Effect.gen(function* () {
				const migrations = yield* MigrationService
				const { migration } = yield* start()
				yield* reportSentry("read")
				yield* insertDashboard(db, DASHBOARD, orgId)
				yield* insertDashboard(db, OTHER_DASHBOARD, otherOrg)
				const publicId = (id: string) => encodePublicId(PublicIdPrefixes.dashboard, id)

				const noId = yield* Effect.flip(migrations.linkItems(orgId, [item({ state: "created" })]))
				expect(noId.message).toContain(`"Checkout" is created but has no maple_id`)
				const foreign = yield* Effect.flip(
					migrations.linkItems(orgId, [
						item({
							source_id: "1",
							name: "Mine",
							state: "created",
							maple_id: publicId(DASHBOARD),
						}),
						item({ name: "Theirs", state: "created", maple_id: publicId(OTHER_DASHBOARD) }),
					]),
				)
				expect(foreign).toBeInstanceOf(MigrationInvalidError)
				expect(foreign.message).toContain(`"Theirs" can't be linked`)
				// The right id under the wrong kind is no dashboard's alert.
				expect(
					yield* Effect.flip(
						migrations.linkItems(orgId, [
							item({ kind: "alert", state: "created", maple_id: DASHBOARD }),
						]),
					),
				).toBeInstanceOf(MigrationInvalidError)
				expect(yield* count(db, "migration_items")).toBe(0)

				yield* migrations.linkItems(orgId, [
					item({ state: "created", maple_id: publicId(DASHBOARD) }),
				])
				yield* sql(db, "update migration_items set check_state = 'matches'")
				// The inventory running again doesn't undo what became of the item.
				const again = yield* migrations.linkItems(orgId, [item({ name: "Checkout v2" })])
				expect(again.item_counts).toEqual([
					{
						tool: "sentry",
						kind: "dashboard",
						kind_name: null,
						found: 1,
						created: 1,
						cannot_move: 0,
						stays: 0,
						skipped: 0,
						matches: 1,
						differs: 0,
						accepted: 0,
					},
				])
				const [row] = yield* migrations.listItems(
					orgId,
					migration.id,
					{ kind: "dashboard", state: "created", check_state: "matches" },
					{ limit: 10, offset: 0 },
				)
				expect(row).toMatchObject({
					name: "Checkout v2",
					maple_url: `http://127.0.0.1:3471/dashboards/${DASHBOARD}`,
				})
				expect(
					yield* migrations.listItems(
						orgId,
						migration.id,
						{ kind: "alert" },
						{ limit: 10, offset: 0 },
					),
				).toEqual([])
			}),
		),
	)
})

describe("the check", () => {
	const alert = item({ kind: "alert", source_id: "7", name: "High error rate" })
	const compare = (
		source: { readonly kind: "dashboard" | "alert"; readonly sourceId: string },
		expected: number,
		actual: number,
	) =>
		Effect.gen(function* () {
			const migrations = yield* MigrationService
			const found = yield* migrations.itemToCheck(orgId, { tool: "sentry", ...source })
			const part = { name: "Requests", unit: null, matches: numbersMatch(expected, actual), note: null }
			return yield* migrations.recordComparison(orgId, {
				itemId: found.id,
				mapleId: found.mapleId,
				fromMs: NOW - MIGRATION_DAY_MS,
				toMs: NOW,
				parts: [{ ...part, expected, actual }],
				note: "It counts\nretries",
			})
		})
	const DASHBOARD_REF = { kind: "dashboard", sourceId: "42" } as const
	const ALERT_REF = { kind: "alert", sourceId: "7" } as const

	/** A dashboard and an alert that is off, both made in Maple. */
	const moved = (db: TestDb) =>
		Effect.gen(function* () {
			const migrations = yield* MigrationService
			const { migration } = yield* start()
			yield* reportSentry("read", true)
			yield* reportServices("api")
			yield* insertDashboard(db, DASHBOARD, orgId)
			yield* insertAlertRule(db, RULE, false)
			yield* migrations.linkItems(orgId, [
				item({ state: "created", maple_id: DASHBOARD }),
				{ ...alert, state: "created", maple_id: RULE },
				item({ source_id: "43", name: "Not made yet" }),
				item({ kind: "issue", source_id: "9", name: "TypeError", state: "created" }),
			])
			return migration.id
		})

	it.effect("starts once both tools have a day of live data", () =>
		withDb((db) =>
			Effect.gen(function* () {
				const migrations = yield* MigrationService
				yield* moved(db)
				const early = yield* Effect.flip(compare(DASHBOARD_REF, 1, 1))
				expect(early).toBeInstanceOf(MigrationConflictError)
				expect(early.message).toContain("No live data has arrived")
				yield* goLive(db, "api", NOW - HOUR)
				yield* reportServices("api", "web")
				const silent = yield* Effect.flip(compare(DASHBOARD_REF, 1, 1))
				expect(silent.message).toContain("web sends nothing to Maple yet")
				yield* sql(db, "delete from migration_services where service = 'web'")
				const tooSoon = "The check can start at 2026-12-21T11:00:00.000Z"
				expect((yield* Effect.flip(compare(DASHBOARD_REF, 1, 1))).message).toContain(tooSoon)
				expect((yield* Effect.flip(migrations.finishCheck(orgId, {}))).message).toContain(tooSoon)

				yield* TestClock.adjust("23 hours")
				const { migration, item: checked } = yield* compare(DASHBOARD_REF, 1000, 1010)
				expect(migration.check_started_at).toBe("2026-12-21T11:00:00.000Z")
				expect(checked.check_state).toBe("matches")
				yield* tick
				const again = yield* compare(DASHBOARD_REF, 1000, 1010)
				expect(again.migration.check_started_at).toBe(migration.check_started_at)
				expect(texts(again.migration)).toEqual([
					...texts(migration).slice(0, -1),
					"Started to compare Maple with the old tools",
				])
			}),
		),
	)

	it.effect("waits for a day of the service that went live last", () =>
		withDb((db) =>
			Effect.gen(function* () {
				yield* moved(db)
				yield* reportServices("web")
				yield* goLive(db, "api", NOW - 2 * MIGRATION_DAY_MS)
				yield* goLive(db, "web", NOW - HOUR)
				const tooSoon = yield* Effect.flip(compare(DASHBOARD_REF, 1, 1))
				expect(tooSoon.message).toContain("The check can start at 2026-12-21T11:00:00.000Z")
			}),
		),
	)

	const removal = {
		url: "https://github.com/acme/shop/pull/500",
		purpose: "remove",
		state: "merged",
	} as const

	it.effect("ends the migration once it is done and the removal is merged, in either order", () =>
		withDb((db) =>
			Effect.gen(function* () {
				const migrations = yield* MigrationService
				yield* moved(db)
				yield* goLive(db, "api", NOW - 2 * MIGRATION_DAY_MS)
				yield* sql(db, "update migrations set import_state = 'done'")
				yield* sql(db, "update alert_rules set enabled = true")
				yield* compare(DASHBOARD_REF, 1, 1)
				yield* compare(ALERT_REF, 1, 1)
				expect((yield* migrations.reportPullRequest(orgId, removal)).finished_at).toBeNull()
				const done = yield* migrations.finishCheck(orgId, {})
				expect(done.finished_at).not.toBeNull()
				expect(done.next_step.code).toBe("finished")
				expect(texts(done)).toContain("Finished the migration")
			}),
		),
	)

	it.effect("ends when a merged pull request turns out to be the removal, and turns on nothing after", () =>
		withDb((db) =>
			Effect.gen(function* () {
				const migrations = yield* MigrationService
				const id = yield* moved(db)
				yield* sql(db, "update migrations set import_state = 'done', check_finished_at = now()")
				yield* sql(db, "update alert_rules set enabled = true")
				const asSend = yield* migrations.reportPullRequest(orgId, { ...removal, purpose: "send" })
				expect(asSend.finished_at).toBeNull()
				expect((yield* migrations.reportPullRequest(orgId, removal)).finished_at).not.toBeNull()
				const closed = yield* Effect.flip(migrations.alertsToTurnOn(orgId, id, undefined))
				expect(closed.message).toContain("This migration is over.")
				const after = yield* migrations.alertsTurnedOn(orgId, id, { names: [], isDecided: true })
				expect(texts(after)).not.toContain("Turned on no more alerts")
			}),
		),
	)

	it.effect("does not end on the removal while history or a decision about the alerts is missing", () =>
		withDb((db) =>
			Effect.gen(function* () {
				const migrations = yield* MigrationService
				const id = yield* moved(db)
				yield* goLive(db, "api", NOW - 2 * MIGRATION_DAY_MS)
				yield* compare(DASHBOARD_REF, 1, 1)
				yield* compare(ALERT_REF, 1, 1)
				yield* migrations.finishCheck(orgId, {})
				expect((yield* migrations.reportPullRequest(orgId, removal)).finished_at).toBeNull()
				const decided = { names: [], isDecided: true }
				expect((yield* migrations.alertsTurnedOn(orgId, id, decided)).finished_at).toBeNull()

				yield* sql(db, "update migrations set import_state = 'done', alerts_decided_at = null")
				expect((yield* migrations.reportPullRequest(orgId, removal)).finished_at).toBeNull()
				expect((yield* migrations.alertsTurnedOn(orgId, id, decided)).finished_at).not.toBeNull()
			}),
		),
	)

	it.effect("ends the migration when a person says the removal is merged, and revokes the key", () =>
		withDb((db) =>
			Effect.gen(function* () {
				const migrations = yield* MigrationService
				const { code, migration } = yield* start()
				yield* (yield* CliDeviceAuthService).poll(code)
				yield* reportSentry("read", true)
				yield* sql(db, "update migrations set import_state = 'done', check_finished_at = now()")
				yield* migrations.reportPullRequest(orgId, { ...removal, state: "open" })
				const done = yield* update(migration.id, { pull_request_merged: removal.url })
				expect(done.finished_at).not.toBeNull()
				expect(yield* count(db, "api_keys where not revoked")).toBe(0)
			}),
		),
	)

	it.effect("stops when a person says so along with the merge of the removal", () =>
		withDb((db) =>
			Effect.gen(function* () {
				const migrations = yield* MigrationService
				const id = yield* moved(db)
				yield* sql(db, "update migrations set import_state = 'done', check_finished_at = now()")
				yield* sql(db, "update alert_rules set enabled = true")
				yield* migrations.reportPullRequest(orgId, { ...removal, state: "open" })
				const stopped = yield* update(id, { pull_request_merged: removal.url, end: "stop" })
				expect(stopped).toMatchObject({ finished_at: null, pull_requests: [{ state: "merged" }] })
				expect(stopped.stopped_at).not.toBeNull()
			}),
		),
	)

	it.effect("asks about the alerts once, also when all of them stay off", () =>
		withDb((db) =>
			Effect.gen(function* () {
				const migrations = yield* MigrationService
				const id = yield* moved(db)
				yield* goLive(db, "api", NOW - 2 * MIGRATION_DAY_MS)
				yield* sql(
					db,
					"update migrations set import_state = 'done', import_approved_at = now(), history = $1::jsonb",
					[JSON.stringify({ logs: 0, traces: 0, metrics: 0, events: 0 })],
				)
				yield* compare(ALERT_REF, 1, 1)
				const none = { names: [], isDecided: true }
				// While the check runs more alerts may still match.
				yield* migrations.alertsTurnedOn(orgId, id, none)
				yield* compare(DASHBOARD_REF, 1, 1)
				expect((yield* migrations.finishCheck(orgId, {})).next_step.code).toBe("turn_on_alerts")
				// One that could not be turned on keeps the question open.
				const failed = yield* migrations.alertsTurnedOn(orgId, id, { names: ["a"], isDecided: false })
				expect(failed.next_step.code).toBe("turn_on_alerts")
				yield* tick
				const decided = yield* migrations.alertsTurnedOn(orgId, id, none)
				expect(decided.next_step.code).toBe("offer_removal")
				expect(decided.alerts_to_turn_on).toHaveLength(1)
				expect(decided.activity[0]?.text).toBe("Turned on no more alerts")
			}),
		),
	)

	it.effect("compares only what was made in Maple", () =>
		withDb((db) =>
			Effect.gen(function* () {
				yield* moved(db)
				yield* goLive(db, "api", NOW - 2 * MIGRATION_DAY_MS)
				const unknown = yield* Effect.flip(compare({ kind: "dashboard", sourceId: "99" }, 1, 1))
				expect(unknown).toBeInstanceOf(MigrationInvalidError)
				expect(unknown.message).toContain('This migration has no dashboard "99" of sentry')
				const found = yield* Effect.flip(compare({ kind: "dashboard", sourceId: "43" }, 1, 1))
				expect(found.message).toContain('"Not made yet" is found')
			}),
		),
	)

	it.effect("keeps an accepted difference until its numbers change", () =>
		withDb((db) =>
			Effect.gen(function* () {
				const id = yield* moved(db)
				yield* goLive(db, "api", NOW - 2 * MIGRATION_DAY_MS)
				const { item: differs } = yield* compare(DASHBOARD_REF, 1000, 900)
				expect(differs).toMatchObject({
					check_state: "differs",
					check: {
						expected: 1000,
						actual: 900,
						summary: "Its widget differs",
						note: "It counts retries",
						parts: [{ name: "Requests", expected: 1000, actual: 900, matches: false }],
						from: "2026-12-19T12:00:00.000Z",
					},
				})
				// A person accepts the numbers they saw, not the ones of a later comparison.
				yield* tick
				const { item: again } = yield* compare(DASHBOARD_REF, 1000, 900)
				const accept = (item: typeof again) =>
					update(id, { accept_items: [{ id: item.id, checked_at: item.check?.checked_at ?? "" }] })
				expect((yield* Effect.flip(accept(differs))).message).toContain("was compared again")
				yield* accept(again)
				expect((yield* compare(DASHBOARD_REF, 1000, 900)).item.check_state).toBe("accepted")
				expect((yield* compare(DASHBOARD_REF, 1000, 890)).item.check_state).toBe("differs")
			}),
		),
	)

	it.effect("keeps what a tool needs when it is reported again without it", () =>
		withDb(() =>
			Effect.gen(function* () {
				const migrations = yield* MigrationService
				yield* start()
				const report = (
					change: Partial<Parameters<typeof migrations.reportTools>[1]["tools"][number]>,
				) =>
					Effect.map(
						migrations.reportTools(orgId, {
							tools: [
								{ tool: "honeycomb", name: "Honeycomb", state: "needs_access", ...change },
							],
							finished: false,
						}),
						(view) => view.tools[0],
					)
				const needs = {
					note: "A key that can read datasets",
					access_url: "https://ui.honeycomb.io/account",
				}
				yield* report(needs)
				expect(yield* report({})).toMatchObject(needs)
				expect(yield* report({ note: null, access_url: null })).toMatchObject(needs)
				expect(yield* report({ state: "reading" })).toMatchObject({ note: null, access_url: null })
			}),
		),
	)

	it.effect("tells two comparisons of one moment apart, also with a new link between them", () =>
		withDb((db) =>
			Effect.gen(function* () {
				const migrations = yield* MigrationService
				const id = yield* moved(db)
				yield* goLive(db, "api", NOW - 2 * MIGRATION_DAY_MS)
				yield* insertDashboard(db, OTHER_DASHBOARD, orgId)
				// The clock stands still from here on.
				const { item: before } = yield* compare(DASHBOARD_REF, 1000, 900)
				yield* migrations.linkItems(orgId, [item({ state: "created", maple_id: OTHER_DASHBOARD })])
				const { item: after } = yield* compare(DASHBOARD_REF, 1000, 800)
				expect(after.check?.checked_at).not.toBe(before.check?.checked_at)
				const stale = yield* Effect.flip(
					update(id, {
						accept_items: [{ id: before.id, checked_at: before.check?.checked_at ?? "" }],
					}),
				)
				expect(stale.message).toContain("was compared again")
			}),
		),
	)

	it.effect("finishes once nothing is unchecked, and then says which alerts to turn on", () =>
		withDb((db) =>
			Effect.gen(function* () {
				const migrations = yield* MigrationService
				const id = yield* moved(db)
				yield* goLive(db, "api", NOW - 2 * MIGRATION_DAY_MS)
				yield* compare(DASHBOARD_REF, 1000, 900)
				const refused = yield* Effect.flip(migrations.finishCheck(orgId, {}))
				expect(refused).toBeInstanceOf(MigrationInvalidError)
				expect(refused.message).toBe(
					'1 item is not compared yet: alert "High error rate" (sentry 7). Compare each one with compare_migration_item first.',
				)
				// What was never compared comes before what differs; issues have nothing to compare.
				const left = yield* migrations.itemsToCheck(orgId, id, 10)
				expect(Arr.map(left, (row) => [row.name, row.check_state])).toEqual([
					["High error rate", "unchecked"],
					["Checkout", "differs"],
				])

				const matching = yield* compare(ALERT_REF, 3, 3)
				yield* tick
				const done = yield* migrations.finishCheck(orgId, { summary: "One widget counts retries" })
				expect(done.check_finished_at).not.toBeNull()
				expect(done.activity[0]).toMatchObject({
					text: "Finished the check: 1 match, 1 differ, 0 accepted",
					detail: "One widget counts retries",
					tone: "warn",
				})
				expect(done.alerts_to_turn_on).toEqual([{ id: matching.item.id, name: "High error rate" }])
				yield* tick
				const twice = yield* migrations.finishCheck(orgId, { summary: "Again" })
				expect(texts(twice)).toEqual(texts(done))

				// What is made after the check has to be compared as well.
				yield* sql(db, "update migrations set import_state = 'done', import_approved_at = now()")
				const added = yield* migrations.linkItems(orgId, [
					item({ source_id: "43", state: "created", maple_id: DASHBOARD }),
				])
				expect(added.check_finished_at).toBeNull()
				expect(added.next_step.code).toBe("checking")
			}),
		),
	)

	it.effect("takes one decision per call", () =>
		withDb(() =>
			Effect.gen(function* () {
				yield* start()
				for (const decision of [{}, { scope: "live", import: "pause" }] as const) {
					const refused = yield* Effect.flip(decide(decision))
					expect(refused).toBeInstanceOf(MigrationInvalidError)
				}
			}),
		),
	)

	it.effect("does not ask again about an alert that was kept off after the check", () =>
		withDb((db) =>
			Effect.gen(function* () {
				const migrations = yield* MigrationService
				const id = yield* moved(db)
				yield* goLive(db, "api", NOW - 2 * MIGRATION_DAY_MS)
				yield* compare(DASHBOARD_REF, 1000, 1000)
				const { item: differs } = yield* compare(ALERT_REF, 3, 9)
				yield* sql(db, "update migrations set import_state = 'done', import_approved_at = now()")
				expect((yield* migrations.finishCheck(orgId, {})).next_step.code).toBe("review_check")
				const kept = yield* update(id, {
					accept_items: [{ id: differs.id, checked_at: differs.check?.checked_at ?? "" }],
				})
				expect(kept.next_step.code).toBe("offer_removal")
			}),
		),
	)

	it.effect("asks about an accepted alert until it is on, also when the others were decided", () =>
		withDb((db) =>
			Effect.gen(function* () {
				const migrations = yield* MigrationService
				const id = yield* moved(db)
				yield* goLive(db, "api", NOW - 2 * MIGRATION_DAY_MS)
				yield* compare(DASHBOARD_REF, 1000, 1000)
				const { item: differs } = yield* compare(ALERT_REF, 3, 9)
				yield* sql(db, "update migrations set import_state = 'done', import_approved_at = now()")
				yield* migrations.finishCheck(orgId, {})
				yield* sql(db, "update migrations set alerts_decided_at = now()")
				const accepted = yield* update(id, {
					accept_items: [{ id: differs.id, checked_at: differs.check?.checked_at ?? "" }],
					turns_on_accepted: true,
				})
				expect(accepted.next_step.code).toBe("turn_on_alerts")
				yield* sql(db, "update alert_rules set enabled = true")
				const on = yield* migrations.alertsTurnedOn(orgId, id, { names: ["a"], isDecided: true })
				expect(on.next_step.code).toBe("offer_removal")
			}),
		),
	)

	it.effect("does not ask about decided alerts again when only a dashboard is accepted", () =>
		withDb((db) =>
			Effect.gen(function* () {
				const migrations = yield* MigrationService
				const id = yield* moved(db)
				yield* goLive(db, "api", NOW - 2 * MIGRATION_DAY_MS)
				const { item: differs } = yield* compare(DASHBOARD_REF, 1000, 2000)
				yield* compare(ALERT_REF, 3, 3)
				yield* sql(db, "update migrations set import_state = 'done', import_approved_at = now()")
				yield* migrations.finishCheck(orgId, {})
				yield* sql(db, "update migrations set alerts_decided_at = now()")
				const accepted = yield* update(id, {
					accept_items: [{ id: differs.id, checked_at: differs.check?.checked_at ?? "" }],
					turns_on_accepted: true,
				})
				expect(accepted.next_step.code).toBe("offer_removal")
			}),
		),
	)

	it.effect("still asks about the alerts that match when a differing one is accepted first", () =>
		withDb((db) =>
			Effect.gen(function* () {
				const migrations = yield* MigrationService
				const id = yield* moved(db)
				yield* goLive(db, "api", NOW - 2 * MIGRATION_DAY_MS)
				yield* compare(DASHBOARD_REF, 1000, 1000)
				yield* compare(ALERT_REF, 3, 3)
				const other = "5d0c4c57-8a53-4c2f-9e9d-4b600b9d6a3e"
				yield* sql(
					db,
					`insert into alert_rules select (jsonb_populate_record(r, '{"id":"${other}","name":"Slow"}')).* from alert_rules r where id = '${RULE}'`,
				)
				yield* migrations.linkItems(orgId, [
					{ ...alert, source_id: "8", name: "Slow", state: "created", maple_id: other },
				])
				const { item: differs } = yield* compare({ kind: "alert", sourceId: "8" }, 3, 9)
				yield* sql(db, "update migrations set import_state = 'done', import_approved_at = now()")
				expect((yield* migrations.finishCheck(orgId, {})).next_step.code).toBe("turn_on_alerts")
				const accepted = yield* update(id, {
					accept_items: [{ id: differs.id, checked_at: differs.check?.checked_at ?? "" }],
				})
				expect(accepted.next_step.code).toBe("turn_on_alerts")
			}),
		),
	)

	it.effect("turns on alerts that match or were accepted, and no other", () =>
		withDb((db) =>
			Effect.gen(function* () {
				const migrations = yield* MigrationService
				const id = yield* moved(db)
				yield* goLive(db, "api", NOW - 2 * MIGRATION_DAY_MS)
				expect(yield* migrations.alertsToTurnOn(orgId, id, undefined)).toEqual([])
				const { item: checked } = yield* compare(ALERT_REF, 3, 9)
				expect(yield* migrations.alertsToTurnOn(orgId, id, undefined)).toEqual([])
				const differs = yield* Effect.flip(migrations.alertsToTurnOn(orgId, id, [checked.id]))
				expect(differs.message).toContain("Accept the difference first.")
				expect(yield* Effect.flip(migrations.alertsToTurnOn(orgId, id, ["other"]))).toBeInstanceOf(
					MigrationInvalidError,
				)

				yield* update(id, {
					accept_items: [{ id: checked.id, checked_at: checked.check?.checked_at ?? "" }],
				})
				const ready = yield* migrations.alertsToTurnOn(orgId, id, [checked.id])
				expect(ready).toMatchObject([{ name: "High error rate", ruleId: RULE }])
				expect(checked.maple_url).toBe(`http://127.0.0.1:3471/alerts/rules/${RULE}`)

				// A second old alert became the same rule, which now waits for both.
				const linked = yield* migrations.linkItems(orgId, [
					{
						...alert,
						source_id: "8",
						name: "High error rate, EU",
						state: "created",
						maple_id: RULE,
					},
				])
				expect(linked.alerts_to_turn_on).toEqual([])
				expect(yield* migrations.alertsToTurnOn(orgId, id, undefined)).toEqual([])
				const waits = yield* Effect.flip(migrations.alertsToTurnOn(orgId, id, [checked.id]))
				expect(waits.message).toContain('"High error rate, EU" was not compared')
				const both = yield* compare({ kind: "alert", sourceId: "8" }, 3, 3)
				expect(both.migration.alerts_to_turn_on).toEqual([
					{ id: checked.id, name: "High error rate" },
				])
				yield* sql(db, "update alert_rules set enabled = true")
				yield* tick
				const after = yield* migrations.alertsTurnedOn(orgId, id, {
					names: ["High error rate"],
					isDecided: true,
				})
				expect(after.activity[0]).toMatchObject({
					actor: "person",
					text: "Turned on 1 alert",
					detail: "High error rate",
				})
				expect(after.alerts_to_turn_on).toEqual([])
				expect(yield* migrations.alertsToTurnOn(orgId, id, [checked.id])).toEqual([])
			}),
		),
	)
})

describe("the history", () => {
	it.effect("goes no further back than the organization keeps the data", () =>
		withDb((db) =>
			Effect.gen(function* () {
				yield* sql(
					db,
					`insert into org_retention_policies (org_id, retention_days, created_at, updated_at)
					values ($1, '{"logs": 7}'::jsonb, now(), now())`,
					[orgId],
				)
				yield* start()
				const read = yield* reportSentry("read", true)
				const logs = Arr.filter(read.history, (row) => row.signal === "logs")[0]
				// A week of 60 days, although a month is selected.
				expect(logs).toMatchObject({
					selected_days: 30,
					kept_days: 7,
					days: 7,
					from_day: "2026-12-13",
					records: 700,
				})
			}),
		),
	)

	it.effect("estimates from the tool's totals, then counts what was uploaded", () =>
		withDb((db) =>
			Effect.gen(function* () {
				const migrations = yield* MigrationService
				const { migration } = yield* start()
				const read = yield* reportSentry("read", true)
				const rowOf = (view: typeof read, signal: string) =>
					Arr.filter(view.history, (row) => row.signal === signal)[0]
				// 30 of 60 days of logs: half of the records and bytes.
				expect(rowOf(read, "logs")).toMatchObject({
					from_day: "2026-11-20",
					to_day: "2026-12-19",
					settled: false,
					days: 30,
					uploaded_days: 0,
					records: 3_000,
					bytes: 30_000_000_000,
				})
				const usage = migrationUsageOf(
					"logs",
					{ records: 3_000, bytes: 30_000_000_000 },
					DEFAULT_RETENTION_DAYS,
				)
				expect(rowOf(read, "logs")?.usage_usd).toBeCloseTo(usage.ingestUsd + usage.storageUsd, 6)
				// The tool holds only 10 of the 30 selected days.
				expect(rowOf(read, "traces")).toMatchObject({ days: 10, records: 1_000 })
				expect(rowOf(read, "metrics")).toMatchObject({
					days: 0,
					from_day: null,
					records: 0,
					unavailable: "Sentry has no export for metrics",
				})

				yield* update(migration.id, { history_selection: { logs: 0 } })
				const file = (day: string, state: string, imported: number) =>
					sql(
						db,
						`insert into migration_files (org_id, migration_id, tool, signal, day, part, state, records, bytes,
							imported_records, cut_records, created_at, updated_at)
						values ($1, $2, 'sentry', 'traces', $3, 0, $4, 10, 1000, $5, 1, now(), now())`,
						[orgId, migration.id, day, state, imported],
					)
				const complete = (day: string) =>
					sql(
						db,
						`insert into migration_days (org_id, migration_id, tool, signal, day, parts, source_records, updated_at)
						values ($1, $2, 'sentry', 'traces', $3, 1, 11, now())`,
						[orgId, migration.id, day],
					)
				const days = Arr.makeBy(10, (index) => `2026-12-${10 + index}`)
				yield* Effect.forEach(Arr.take(days, 9), complete)
				yield* file("2026-12-10", "imported", 9)
				yield* file("2026-12-19", "stored", 0)
				yield* reportServices("api")
				yield* goLive(db, "api", NOW)
				yield* sql(db, "update migrations set import_approved_at = now()")
				yield* TestClock.adjust(MIGRATION_SERVICE_SILENT_MS)
				yield* migrations.touch(orgId, {})

				const importing = yield* migrations.get(orgId, migration.id)
				expect(rowOf(importing, "traces")).toMatchObject({
					days: 11,
					uploaded_days: 9,
					records: 1_000,
				})
				// A file of a day that is still being sent is nothing to import yet.
				expect(importing.next_step.code).toBe("uploading")
				yield* complete("2026-12-19")
				expect((yield* migrations.get(orgId, migration.id)).next_step.code).toBe("importing")
				yield* sql(db, "update migration_files set state = 'imported', imported_records = 9")
				expect((yield* migrations.get(orgId, migration.id)).next_step.code).toBe("uploading")

				yield* complete("2026-12-20")
				const uploaded = yield* migrations.get(orgId, migration.id)
				expect(rowOf(uploaded, "traces")).toMatchObject({
					uploaded_days: 11,
					records: 20,
					bytes: 2_000,
					imported_records: 18,
					cut_records: 2,
				})
				const [summary] = yield* migrations.list(orgId, { limit: 1, offset: 0 })
				const imported = migrationUsageOf(
					"traces",
					{ records: 18, bytes: 1_800 },
					DEFAULT_RETENTION_DAYS,
				)
				expect(summary?.usage_usd).toBeCloseTo(imported.ingestUsd + imported.storageUsd, 12)

				const listed = yield* migrations.listDays(orgId, migration.id, { signal: "traces" })
				expect(listed).toHaveLength(11)
				expect(listed[1]).toMatchObject({
					day: "2026-12-19",
					uploaded: true,
					source_records: 11,
					uploaded_records: 10,
					imported_records: 9,
				})
				expect(yield* migrations.listDays(orgId, migration.id, { tool: "datadog" })).toEqual([])
			}),
		),
	)
})

it.effect("the importer wakes when a person changes something and when a pull request is reported", () =>
	withDb(() =>
		Effect.gen(function* () {
			const migrations = yield* MigrationService
			const { migration } = yield* start()
			const wakesOf = Effect.sync(
				() =>
					Arr.filter(
						wakes,
						(wake) => wake._tag === "MigrationImport" && wake.migrationId === migration.id,
					).length,
			)
			yield* reportSentry("read", true)
			yield* reportServices("api")
			expect(yield* wakesOf).toBe(0)
			yield* migrations.reportPullRequest(orgId, {
				url: "https://github.com/acme/shop/pull/412",
				purpose: "send",
				state: "open",
			})
			expect(yield* wakesOf).toBe(1)
			const changes = [
				{ history_selection: { logs: 7 } },
				{ import: "start" },
				{ skip_service: "api" },
				{ end: "stop" },
			] as const
			yield* Effect.forEach(changes, (change) => update(migration.id, change))
			expect(yield* wakesOf).toBe(5)
		}),
	),
)

describe("the next step", () => {
	it.effect("waits for the last day, which is complete an hour after the last service is live", () =>
		withDb((db) =>
			Effect.gen(function* () {
				const migrations = yield* MigrationService
				const { migration } = yield* start()
				yield* reportSentry("read", true)
				yield* reportServices("api")
				yield* goLive(db, "api", NOW)
				const send = (day: string) =>
					sql(
						db,
						`insert into migration_days (org_id, migration_id, tool, signal, day, parts, updated_at)
						select $1, $2, 'sentry', signal, to_char(day, 'YYYY-MM-DD'), 0, now()
						from generate_series(date '2026-11-01', date '2026-12-20', interval '1 day') day,
							unnest(array['logs', 'traces']) signal
						where to_char(day, 'YYYY-MM-DD') <= $3
						on conflict do nothing`,
						[orgId, migration.id, day],
					)
				yield* sql(db, "update migrations set import_approved_at = now()")
				const step = Effect.map(migrations.get(orgId, migration.id), (view) => view.next_step)
				expect((yield* step).code).toBe("uploading")
				yield* send("2026-12-19")
				expect(yield* step).toMatchObject({
					code: "waiting_for_last_day",
					turn: "wait",
					until: "2026-12-20T13:00:00.000Z",
				})
				yield* TestClock.adjust("1 hour")
				yield* migrations.touch(orgId, {})
				expect((yield* step).code).toBe("uploading")
				yield* send("2026-12-20")
				expect((yield* step).code).toBe("importing")
			}),
		),
	)

	it.effect("asks for the issues of a tool that has nothing else to import", () =>
		withDb((db) =>
			Effect.gen(function* () {
				const migrations = yield* MigrationService
				const { migration } = yield* start()
				yield* migrations.reportTools(orgId, {
					tools: [
						{
							tool: "sentry",
							name: "Sentry",
							state: "read",
							signals: [{ signal: "issues", records: 40 }],
						},
					],
					finished: true,
				})
				yield* reportServices("api")
				yield* goLive(db, "api", NOW - HOUR)
				yield* update(migration.id, { import: "start" })
				const code = Effect.map(migrations.get(orgId, migration.id), (view) => view.next_step.code)
				expect(yield* code).toBe("uploading")
				yield* sql(
					db,
					`insert into migration_days (org_id, migration_id, tool, signal, day, parts, updated_at)
					values ($1, $2, 'sentry', 'issues', '2026-12-20', 0, now())`,
					[orgId, migration.id],
				)
				expect(yield* code).toBe("importing")
			}),
		),
	)

	it.effect("asks what moves first, and moves only the history without a pull request", () =>
		withDb((db) =>
			Effect.gen(function* () {
				const migrations = yield* MigrationService
				const { migration } = yield* start()
				yield* sql(db, "update migrations set scope = null")
				expect((yield* migrations.touch(orgId, {})).next_step.code).toBe("answer_questions")
				expect(yield* Effect.flip(update(migration.id, { import: "start" }))).toBeInstanceOf(
					MigrationConflictError,
				)
				const decided = yield* decide({ scope: "history" })
				expect(decided).toMatchObject({ scope: "history", next_step: { code: "finding_tools" } })
				expect(decided.activity[0]?.text).toBe("Moves the history only")
				expect(
					yield* Effect.flip(update(migration.id, { continue_to_history: true })),
				).toBeInstanceOf(MigrationConflictError)
				const read = yield* reportSentry("read", true)
				expect(read.next_step.code).toBe("choose_history")

				const started = yield* update(migration.id, { import: "start" })
				expect(started.next_step.code).toBe("uploading")
				// The last full day before the start, and nothing after it.
				expect(started.history[0]).toMatchObject({ to_day: "2026-12-19", settled: true })
				expect(yield* Effect.flip(decide({ scope: "both" }))).toBeInstanceOf(MigrationInvalidError)

				yield* migrations.linkItems(orgId, [
					item({ state: "cannot_move", reason: "Maple has no map widget" }),
				])
				yield* sql(db, "update migrations set import_state = 'done', check_started_at = now()")
				yield* sql(
					db,
					`insert into migration_days (org_id, migration_id, tool, signal, day, parts, updated_at)
					select $1, $2, 'sentry', signal, to_char(day, 'YYYY-MM-DD'), 0, now()
					from generate_series(date '2026-11-01', date '2026-12-31', interval '1 day') day,
						unnest(array['logs', 'traces']) signal`,
					[orgId, migration.id],
				)
				const checked = yield* migrations.finishCheck(orgId, {})
				expect(checked).toMatchObject({ finished_at: null, next_step: { code: "review_check" } })
				// Nothing is left after that: the old tools stay in the code.
				expect((yield* update(migration.id, { finish_review: true })).finished_at).not.toBeNull()
			}),
		),
	)

	it.effect("finishes when the change to live data alone leaves nothing to do", () =>
		withDb((db) =>
			Effect.gen(function* () {
				yield* start()
				yield* sql(
					db,
					"update migrations set scope = 'both', check_finished_at = now(), alerts_decided_at = now(), reviewed_at = now()",
				)
				yield* sql(
					db,
					"insert into migration_pull_requests select (jsonb_populate_record(null::migration_pull_requests, jsonb_build_object('org_id', org_id, 'migration_id', id, 'url', 'https://github.com/acme/shop/pull/2', 'purpose', 'remove', 'state', 'merged', 'state_changed_at', now(), 'created_at', now(), 'updated_at', now()))).* from migrations",
				)
				expect((yield* decide({ scope: "live" })).finished_at).not.toBeNull()
			}),
		),
	)

	it.effect("imports nothing when only live data moves", () =>
		withDb((db) =>
			Effect.gen(function* () {
				const migrations = yield* MigrationService
				const { migration } = yield* start()
				yield* decide({ scope: "live" })
				yield* reportSentry("read", true)
				yield* reportServices("api")
				yield* goLive(db, "api", NOW - 2 * MIGRATION_DAY_MS)
				const view = yield* migrations.get(orgId, migration.id)
				expect(view).toMatchObject({ history: [], next_step: { code: "start_check" } })
			}),
		),
	)

	it.effect("moves from connecting to removing as the facts arrive", () =>
		withDb((db) =>
			Effect.gen(function* () {
				const migrations = yield* MigrationService
				const { migration } = yield* start()
				const seen: Array<string> = []
				const note = (view: {
					readonly next_step: { readonly step: string; readonly code: string }
				}) => Effect.sync(() => seen.push(`${view.next_step.step}: ${view.next_step.code}`))
				const look = Effect.flatMap(migrations.get(orgId, migration.id), note)

				yield* look
				yield* note(yield* migrations.touch(orgId, { agent: "Claude Code" }))
				yield* note(yield* reportSentry("needs_access"))
				yield* note(yield* reportSentry("reading"))
				yield* note(yield* reportSentry("read", true))
				yield* reportServices("api", "web")
				const pullRequest = { url: "https://github.com/acme/shop/pull/412", purpose: "send" } as const
				yield* note(yield* migrations.reportPullRequest(orgId, { ...pullRequest, state: "open" }))
				yield* note(yield* migrations.reportPullRequest(orgId, { ...pullRequest, state: "merged" }))
				yield* goLive(db, "api", NOW)
				yield* look
				yield* note(yield* update(migration.id, { continue_to_history: true }))
				yield* note(yield* update(migration.id, { import: "start" }))
				yield* sql(
					db,
					`insert into migration_days (org_id, migration_id, tool, signal, day, parts, updated_at)
					select $1, $2, 'sentry', signal, to_char(day, 'YYYY-MM-DD'), 0, now()
					from generate_series(date '2026-11-01', date '2026-12-31', interval '1 day') day,
						unnest(array['logs', 'traces']) signal`,
					[orgId, migration.id],
				)
				yield* look
				yield* goLive(db, "web", NOW)
				yield* sql(db, "update migrations set import_state = 'done'")
				yield* look
				yield* TestClock.adjust(MIGRATION_DAY_MS)
				yield* look
				yield* sql(db, "update migrations set check_started_at = now()")
				yield* migrations.touch(orgId, {})
				yield* look

				yield* insertAlertRule(db, RULE, false)
				yield* migrations.linkItems(orgId, [
					item({ kind: "alert", state: "created", maple_id: RULE }),
				])
				yield* sql(db, "update migration_items set check_state = 'matches'")
				yield* sql(db, "update migrations set check_finished_at = now()")
				yield* look
				yield* sql(db, "update alert_rules set enabled = true")
				yield* look
				yield* note(yield* update(migration.id, { end: "finish" }))

				expect(seen).toEqual([
					"connect: waiting_for_agent",
					"find: finding_tools",
					"find: needs_access",
					"find: reading_tools",
					"live: preparing_pull_request",
					"live: merge_pull_request",
					"live: waiting_for_data",
					"live: services_going_live",
					"history: choose_history",
					"history: uploading",
					"history: services_going_live",
					"check: waiting_to_check",
					"check: start_check",
					"check: checking",
					"check: turn_on_alerts",
					"remove: offer_removal",
					"remove: finished",
				])
			}),
		),
	)
})

it("words", () => {
	expect(namesOf(["a"])).toBe("a")
	expect(namesOf(["a", "b", "c"])).toBe("a, b and c")
	expect(namesOf(Str.split(",")("a,b,c,d,e,f,g"))).toBe("a, b, c, d, e and 2 more")
	expect(pullRequestLabel("https://github.com/acme/shop/pull/412/files")).toBe("acme/shop#412")
	expect(pullRequestLabel("https://gitlab.com/acme/web/shop/-/merge_requests/7")).toBe("acme/web/shop#7")
	expect(pullRequestLabel("https://git.acme.dev/shop/changes/9")).toBe("git.acme.dev/shop/changes/9")
})
