import { Result, Array as Arr, DateTime, String as Str, Option } from "effect"
import { createHmac } from "node:crypto"
import { afterEach, assert, describe, it } from "@effect/vitest"
import { Effect, Schema } from "effect"
import { OrgId } from "@maple/domain/http"
import { DetectedIssueWriterLive } from "@maple/backend-errors/DetectedIssueWriterLive"
import {
	cleanupTestDbs,
	createTestDb,
	executeSql,
	queryFirstRow,
	type TestDb,
} from "@maple/backend-testing/test-pglite"
import {
	PLANETSCALE_WEBHOOK_EVENTS,
	PLANETSCALE_WEBHOOK_TIMESTAMP_TOLERANCE_MS,
	PlanetScaleWebhookPayload,
	checkPlanetScaleWebhookTimestamp,
	classifyPlanetScaleEvent,
	decodePlanetScaleWebhookPayload,
	deployRequestNumber,
	insertPlanetScaleEvent,
	planetScaleIssueFingerprint,
	projectPlanetScaleWebhookEvent as projectPlanetScaleWebhookEventResult,
	truncateToSecond,
	upsertPlanetScaleIssue,
	verifyPlanetScaleSignature,
} from "@maple/backend-integrations/planetscale/webhook-events"

const projectPlanetScaleWebhookEvent = (...args: Parameters<typeof projectPlanetScaleWebhookEventResult>) =>
	Result.getOrThrow(projectPlanetScaleWebhookEventResult(...args))

const trackedDbs: TestDb[] = []

afterEach(async () => {
	await cleanupTestDbs(trackedDbs)
})

const asOrgId = Schema.decodeUnknownSync(OrgId)

const OOM_PAYLOAD = JSON.stringify({
	timestamp: 1698252879,
	event: "branch.out_of_memory",
	organization: "acme",
	database: "main-db",
	resource: { id: "br_1", type: "Branch", name: "main", production: true },
})

it("verifyPlanetScaleSignature", () => {
	// accepts the HMAC-SHA256 hex digest of the raw body
	const secret = "shh"
	const signature = createHmac("sha256", secret).update(OOM_PAYLOAD, "utf8").digest("hex")
	assert.isTrue(verifyPlanetScaleSignature(OOM_PAYLOAD, secret, signature))

	// rejects a wrong or missing signature
	assert.isFalse(verifyPlanetScaleSignature(OOM_PAYLOAD, "shh", "deadbeef"))
	assert.isFalse(verifyPlanetScaleSignature(OOM_PAYLOAD, "shh", undefined))
	const other = createHmac("sha256", "other-secret").update(OOM_PAYLOAD, "utf8").digest("hex")
	assert.isFalse(verifyPlanetScaleSignature(OOM_PAYLOAD, "shh", other))

	// rejects a signature of the expected length in other characters
	assert.isFalse(verifyPlanetScaleSignature(OOM_PAYLOAD, "shh", Str.repeat(64)("\u00e9")))
})

describe("checkPlanetScaleWebhookTimestamp", () => {
	const nowMs = 1_700_000_000_000
	const nowSec = nowMs / 1_000
	const toleranceSec = PLANETSCALE_WEBHOOK_TIMESTAMP_TOLERANCE_MS / 1_000

	const payloadWith = (timestamp?: number | null): PlanetScaleWebhookPayload => ({
		event: "branch.out_of_memory",
		...Option.match(Option.fromUndefinedOr(timestamp), {
			onNone: () => undefined,
			onSome: (timestamp) => ({ timestamp }),
		}),
	})

	it("accepts timestamps within the tolerance window (inclusive)", () => {
		assert.deepStrictEqual(checkPlanetScaleWebhookTimestamp(payloadWith(nowSec), nowMs), {
			_tag: "ok",
			timestampMs: nowMs,
		})
		assert.strictEqual(
			checkPlanetScaleWebhookTimestamp(payloadWith(nowSec - toleranceSec), nowMs)._tag,
			"ok",
		)
		assert.strictEqual(
			checkPlanetScaleWebhookTimestamp(payloadWith(nowSec + toleranceSec), nowMs)._tag,
			"ok",
		)

		// rejects timestamps older or newer than the tolerance window
		const past = checkPlanetScaleWebhookTimestamp(payloadWith(nowSec - toleranceSec - 1), nowMs)
		assert.strictEqual(past._tag, "stale")
		const future = checkPlanetScaleWebhookTimestamp(payloadWith(nowSec + toleranceSec + 1), nowMs)
		assert.strictEqual(future._tag, "stale")

		// rejects missing, null, non-positive, or non-finite timestamps
		assert.deepStrictEqual(checkPlanetScaleWebhookTimestamp(payloadWith(undefined), nowMs), {
			_tag: "missing",
		})
		assert.deepStrictEqual(checkPlanetScaleWebhookTimestamp(payloadWith(null), nowMs), {
			_tag: "missing",
		})
		assert.deepStrictEqual(checkPlanetScaleWebhookTimestamp(payloadWith(0), nowMs), { _tag: "missing" })
		assert.deepStrictEqual(checkPlanetScaleWebhookTimestamp(payloadWith(-10), nowMs), { _tag: "missing" })
		assert.deepStrictEqual(checkPlanetScaleWebhookTimestamp(payloadWith(Number.NaN), nowMs), {
			_tag: "missing",
		})
		assert.deepStrictEqual(
			checkPlanetScaleWebhookTimestamp(payloadWith(Number.POSITIVE_INFINITY), nowMs),
			{ _tag: "missing" },
		)
	})
})

describe("classifyPlanetScaleEvent", () => {
	it("acts on every event Maple subscribes its webhooks to", () => {
		const ignored = Arr.filter(PLANETSCALE_WEBHOOK_EVENTS, (event) => {
			const { action } = classifyPlanetScaleEvent(event)
			return action !== "issue" && action !== "timeline"
		})
		assert.deepStrictEqual(ignored, [])

		// normalizes queued webhooks into deterministic common CloudEvents
		const payload = Schema.decodeUnknownSync(PlanetScaleWebhookPayload)(JSON.parse(OOM_PAYLOAD))
		const input = {
			orgId: "org_events",
			connectionId: "connection-1",
			payload,
			receivedAt: 1_698_252_880_000,
		}
		const event = projectPlanetScaleWebhookEvent(input)
		assert.deepStrictEqual(event, projectPlanetScaleWebhookEvent(input))
		assert.strictEqual(event.type, "dev.maple.planetscale.webhook.received.v1")
		assert.strictEqual(event.tenantid, "org_events")
		assert.strictEqual(event.subject, "planetscale-databases/main-db")
		assert.strictEqual((event.data as { readonly event: string }).event, "branch.out_of_memory")
		const invalid = projectPlanetScaleWebhookEventResult({
			...input,
			receivedAt: Number.MAX_SAFE_INTEGER,
		})
		assert.isTrue(Result.isFailure(invalid))
		if (Result.isFailure(invalid))
			assert.strictEqual(
				invalid.failure._tag,
				"@maple/backend/planetscale/PlanetScaleWebhookProjectionInvalid",
			)

		// keeps source-timestamp retries byte-identical and falls back for missing timestamps
		const timestamped = Schema.decodeUnknownSync(PlanetScaleWebhookPayload)(JSON.parse(OOM_PAYLOAD))
		const first = projectPlanetScaleWebhookEvent({
			orgId: "org_events",
			connectionId: "connection-1",
			payload: timestamped,
			receivedAt: 1_698_252_880_000,
		})
		const redelivery = projectPlanetScaleWebhookEvent({
			orgId: "org_events",
			connectionId: "connection-1",
			payload: timestamped,
			receivedAt: 1_698_252_990_000,
		})
		assert.deepStrictEqual(first, redelivery)

		const withoutTimestamp = Schema.decodeSync(PlanetScaleWebhookPayload)({
			event: "branch.ready",
			database: "main-db",
		})
		const fallback = projectPlanetScaleWebhookEvent({
			orgId: "org_events",
			connectionId: "connection-1",
			payload: withoutTimestamp,
			receivedAt: 1_698_252_880_000,
		})
		assert.strictEqual(fallback.time, DateTime.formatIso(DateTime.makeUnsafe(1_698_252_880_000)))

		// maps health events to issues and lifecycle events to timeline rows
		assert.strictEqual(classifyPlanetScaleEvent("branch.out_of_memory").action, "issue")
		assert.strictEqual(classifyPlanetScaleEvent("branch.anomaly").action, "issue")
		assert.strictEqual(classifyPlanetScaleEvent("cluster.storage").action, "issue")
		assert.strictEqual(classifyPlanetScaleEvent("keyspace.storage").action, "issue")
		assert.strictEqual(classifyPlanetScaleEvent("deploy_request.opened").action, "timeline")
		assert.strictEqual(classifyPlanetScaleEvent("deploy_request.schema_applied").action, "timeline")
		assert.strictEqual(classifyPlanetScaleEvent("branch.ready").action, "timeline")
		assert.strictEqual(classifyPlanetScaleEvent("database.access_request").action, "timeline")
		assert.strictEqual(classifyPlanetScaleEvent("webhook.test").action, "test")
		// Forward-compatible: unknown events are acknowledged, never rejected.
		assert.strictEqual(classifyPlanetScaleEvent("branch.some_future_event").action, "log")
	})

	it("gives health events a timeline spec too — they belong on the chart as well as in triage", () => {
		const oom = classifyPlanetScaleEvent("branch.out_of_memory")
		assert.strictEqual(oom.action, "issue")
		if (oom.action !== "issue") return
		assert.strictEqual(oom.timeline.category, "branch")
		assert.strictEqual(oom.timeline.state, "out_of_memory")
	})

	it("derives the lifecycle state from the event name", () => {
		const applied = classifyPlanetScaleEvent("deploy_request.schema_applied")
		assert.strictEqual(applied.action, "timeline")
		if (applied.action !== "timeline") return
		assert.strictEqual(applied.timeline.category, "deploy_request")
		assert.strictEqual(applied.timeline.state, "schema_applied")
	})
})

describe("deployRequestNumber", () => {
	const payload = (resource: Record<string, unknown> | null) =>
		Schema.decodeUnknownSync(PlanetScaleWebhookPayload)({
			event: "deploy_request.opened",
			database: "main-db",
			resource,
		})

	it("prefers the deploy-request number the PlanetScale UI shows and falls back to the id, then to empty", () => {
		assert.strictEqual(deployRequestNumber(payload({ number: 42, id: "dr_x" })), "42")
		assert.strictEqual(deployRequestNumber(payload({ number: "42" })), "42")

		assert.strictEqual(deployRequestNumber(payload({ id: "dr_x" })), "dr_x")
		assert.strictEqual(deployRequestNumber(payload({})), "")
		assert.strictEqual(deployRequestNumber(payload(null)), "")
	})
})

describe("truncateToSecond", () => {
	it("collapses the webhook's second precision and the backfill's millisecond precision", () => {
		// Same transition, two sources — must produce one dedupe key.
		assert.strictEqual(truncateToSecond(1_698_252_879_000), 1_698_252_879_000)
		assert.strictEqual(truncateToSecond(1_698_252_879_412), 1_698_252_879_000)
	})
})

describe("insertPlanetScaleEvent", () => {
	const input = (over: Record<string, unknown> = {}) => ({
		orgId: asOrgId("org_events"),
		databaseName: "main-db",
		branchName: "",
		category: "deploy_request" as const,
		eventType: "deploy_request.schema_applied",
		state: "schema_applied",
		externalId: "42",
		title: "Deploy request #42 applied its schema",
		source: "webhook" as const,
		occurredAtMs: 1_698_252_879_000,
		createdAtMs: 1_698_252_880_000,
		...over,
	})

	const countRows = (testDb: TestDb) =>
		Effect.promise(() =>
			queryFirstRow<{ n: number }>(testDb, "SELECT count(*)::int AS n FROM planetscale_events"),
		)

	it.effect("inserts once, and queue redelivery of the same transition is a no-op", () =>
		Effect.gen(function* () {
			{
				const testDb = createTestDb(trackedDbs)
				yield* Effect.gen(function* () {
					const first = yield* insertPlanetScaleEvent(input())
					assert.isTrue(first.inserted)

					const second = yield* insertPlanetScaleEvent(input())
					assert.isFalse(second.inserted)

					assert.strictEqual((yield* countRows(testDb))?.n, 1)
				}).pipe(Effect.provide([testDb.layer, DetectedIssueWriterLive]))
			}
			{
				// collapses a webhook row and a backfill row of the same transition
				const testDb = createTestDb(trackedDbs)
				yield* Effect.gen(function* () {
					yield* insertPlanetScaleEvent(input())
					// The REST backfill carries millisecond precision for the same second;
					// without truncation this would insert a duplicate marker.
					const backfilled = yield* insertPlanetScaleEvent(
						input({ source: "backfill", occurredAtMs: 1_698_252_879_631 }),
					)
					assert.isFalse(backfilled.inserted)
					assert.strictEqual((yield* countRows(testDb))?.n, 1)
				}).pipe(Effect.provide([testDb.layer, DetectedIssueWriterLive]))
			}
			{
				// keeps distinct transitions of the same deploy request apart
				const testDb = createTestDb(trackedDbs)
				yield* Effect.gen(function* () {
					yield* insertPlanetScaleEvent(input())
					yield* insertPlanetScaleEvent(
						input({ eventType: "deploy_request.closed", state: "closed" }),
					)
					assert.strictEqual((yield* countRows(testDb))?.n, 2)
				}).pipe(Effect.provide([testDb.layer, DetectedIssueWriterLive]))
			}
			{
				// resolves the database id from the inventory, and tolerates its absence
				const testDb = createTestDb(trackedDbs)
				yield* Effect.gen(function* () {
					// Unknown to the inventory: the read path keys on the name anyway.
					yield* insertPlanetScaleEvent(input())
					const unresolved = yield* Effect.promise(() =>
						queryFirstRow<{ database_id: string }>(
							testDb,
							"SELECT database_id FROM planetscale_events LIMIT 1",
						),
					)
					assert.strictEqual(unresolved?.database_id, "")

					yield* Effect.promise(() =>
						executeSql(
							testDb,
							`INSERT INTO planetscale_databases
					 (id, org_id, database_id, name, kind, created_at, updated_at)
					 VALUES ('row1', 'org_events', 'db_abc', 'main-db', 'mysql', now(), now())`,
						),
					)
					yield* insertPlanetScaleEvent(
						input({ eventType: "deploy_request.closed", state: "closed" }),
					)
					const resolved = yield* Effect.promise(() =>
						queryFirstRow<{ database_id: string }>(
							testDb,
							"SELECT database_id FROM planetscale_events WHERE event_type = 'deploy_request.closed'",
						),
					)
					assert.strictEqual(resolved?.database_id, "db_abc")
				}).pipe(Effect.provide([testDb.layer, DetectedIssueWriterLive]))
			}
		}),
	)
})

describe("upsertPlanetScaleIssue", () => {
	it.effect("creates a kind=integration issue, dedupes repeats, and reopens resolved ones", () =>
		Effect.gen(function* () {
			{
				const testDb = createTestDb(trackedDbs)
				yield* Effect.gen(function* () {
					const payload = yield* decodePlanetScaleWebhookPayload(OOM_PAYLOAD)
					const orgId = asOrgId("org_1")
					const base = {
						orgId,
						payload,
						severity: "high" as const,
						title: "PlanetScale branch out of memory",
						description: "Branch main of main-db was restarted after running out of memory.",
					}

					const first = yield* upsertPlanetScaleIssue({
						...base,
						eventId: "event-1",
						timestamp: 1_000,
					})
					assert.strictEqual(first.action, "created")
					assert.isNotNull(first.issueId)

					const row = yield* Effect.promise(() =>
						queryFirstRow<{ kind: string; fingerprint_hash: string; occurrence_count: number }>(
							testDb,
							"SELECT kind, fingerprint_hash, occurrence_count FROM error_issues WHERE id = $1",
							[first.issueId],
						),
					)
					assert.strictEqual(row?.kind, "integration")
					assert.strictEqual(
						row?.fingerprint_hash,
						planetScaleIssueFingerprint("main-db", "branch.out_of_memory"),
					)

					// Repeat firing dedupes into the same issue and bumps the count.
					const second = yield* upsertPlanetScaleIssue({
						...base,
						eventId: "event-2",
						timestamp: 2_000,
					})
					assert.strictEqual(second.action, "refreshed")
					assert.strictEqual(second.issueId, first.issueId)

					// A resolved issue re-opens on the next firing.
					yield* Effect.promise(() =>
						executeSql(testDb, "UPDATE error_issues SET workflow_state = 'done' WHERE id = $1", [
							first.issueId,
						]),
					)
					const third = yield* upsertPlanetScaleIssue({
						...base,
						eventId: "event-3",
						description: "Third restart.",
						payload: { ...payload, organization: "third-org" },
						timestamp: 3_000,
					})
					assert.strictEqual(third.action, "reopened")

					const reopened = yield* Effect.promise(() =>
						queryFirstRow<{ workflow_state: string; occurrence_count: number }>(
							testDb,
							"SELECT workflow_state, occurrence_count FROM error_issues WHERE id = $1",
							[first.issueId],
						),
					)
					assert.strictEqual(reopened?.workflow_state, "regressed")
					assert.strictEqual(reopened?.occurrence_count, 3)

					// An event from before the fix, delivered late, counts but reopens nothing.
					yield* Effect.promise(() =>
						executeSql(
							testDb,
							"UPDATE error_issues SET workflow_state = 'done', resolved_at = to_timestamp(5) WHERE id = $1",
							[first.issueId],
						),
					)
					const late = yield* upsertPlanetScaleIssue({
						...base,
						eventId: "event-4",
						timestamp: 2_500,
					})
					assert.strictEqual(late.action, "refreshed")

					const kept = yield* Effect.promise(() =>
						queryFirstRow<{
							workflow_state: string
							occurrence_count: number
							seen: boolean
							updated: boolean
							exception_message: string
							organization: string
						}>(
							testDb,
							"SELECT workflow_state, occurrence_count, last_seen_at = to_timestamp(3) AS seen, updated_at = to_timestamp(3) AS updated, exception_message, source_ref_json->>'organization' AS organization FROM error_issues WHERE id = $1",
							[first.issueId],
						),
					)
					assert.deepStrictEqual(kept, {
						workflow_state: "done",
						occurrence_count: 4,
						seen: true,
						updated: true,
						exception_message: "Third restart.",
						organization: "third-org",
					})
				}).pipe(Effect.provide([testDb.layer, DetectedIssueWriterLive]))
			}
			{
				// counts concurrent distinct events against an initially absent issue
				const testDb = createTestDb(trackedDbs)
				yield* Effect.gen(function* () {
					const payload = yield* decodePlanetScaleWebhookPayload(OOM_PAYLOAD)
					const base = {
						orgId: asOrgId("org_1"),
						payload,
						severity: "high" as const,
						title: "PlanetScale branch out of memory",
						description: "Branch main of main-db was restarted after running out of memory.",
					}
					const results = yield* Effect.all(
						[
							upsertPlanetScaleIssue({ ...base, eventId: "event-a", timestamp: 1_000 }),
							upsertPlanetScaleIssue({ ...base, eventId: "event-b", timestamp: 2_000 }),
						],
						{ concurrency: "unbounded" },
					)
					assert.deepStrictEqual(Arr.map(results, ({ action }) => action).sort(), [
						"created",
						"refreshed",
					])
					assert.strictEqual(results[0].issueId, results[1].issueId)

					const aggregate = yield* Effect.promise(() =>
						queryFirstRow<{ occurrence_count: number; receipts: number; created_events: number }>(
							testDb,
							`SELECT i.occurrence_count,
					        (SELECT count(*)::int FROM planetscale_issue_receipts) AS receipts,
					        (SELECT count(*)::int FROM error_issue_events WHERE issue_id = i.id AND type = 'created') AS created_events
					 FROM error_issues i`,
						),
					)
					assert.strictEqual(aggregate?.occurrence_count, 2)
					assert.strictEqual(aggregate?.receipts, 2)
					assert.strictEqual(aggregate?.created_events, 1)
				}).pipe(Effect.provide([testDb.layer, DetectedIssueWriterLive]))
			}
		}),
	)

	it.effect("serializes concurrent distinct events when reopening a resolved issue", () =>
		Effect.gen(function* () {
			{
				const testDb = createTestDb(trackedDbs)
				yield* Effect.gen(function* () {
					const payload = yield* decodePlanetScaleWebhookPayload(OOM_PAYLOAD)
					const base = {
						orgId: asOrgId("org_1"),
						payload,
						severity: "high" as const,
						title: "PlanetScale branch out of memory",
						description: "Branch main of main-db was restarted after running out of memory.",
					}
					const initial = yield* upsertPlanetScaleIssue({
						...base,
						eventId: "event-initial",
						timestamp: 1_000,
					})
					yield* Effect.promise(() =>
						executeSql(testDb, "UPDATE error_issues SET workflow_state = 'done' WHERE id = $1", [
							initial.issueId,
						]),
					)

					const results = yield* Effect.all(
						[
							upsertPlanetScaleIssue({ ...base, eventId: "event-a", timestamp: 2_000 }),
							upsertPlanetScaleIssue({ ...base, eventId: "event-b", timestamp: 3_000 }),
						],
						{ concurrency: "unbounded" },
					)
					assert.deepStrictEqual(Arr.map(results, ({ action }) => action).sort(), [
						"refreshed",
						"reopened",
					])

					const aggregate = yield* Effect.promise(() =>
						queryFirstRow<{
							workflow_state: string
							occurrence_count: number
							state_changes: number
							regressions: number
						}>(
							testDb,
							`SELECT i.workflow_state, i.occurrence_count,
					        (SELECT count(*)::int FROM error_issue_events WHERE issue_id = i.id AND type = 'state_change') AS state_changes,
					        (SELECT count(*)::int FROM error_issue_events WHERE issue_id = i.id AND type = 'regression') AS regressions
					 FROM error_issues i WHERE i.id = $1`,
							[initial.issueId],
						),
					)
					assert.strictEqual(aggregate?.workflow_state, "regressed")
					assert.strictEqual(aggregate?.occurrence_count, 3)
					assert.strictEqual(aggregate?.state_changes, 1)
					assert.strictEqual(aggregate?.regressions, 1)
				}).pipe(Effect.provide([testDb.layer, DetectedIssueWriterLive]))
			}
			{
				// leaves a wontfix issue with an active snooze entirely alone
				const testDb = createTestDb(trackedDbs)
				yield* Effect.gen(function* () {
					const payload = yield* decodePlanetScaleWebhookPayload(OOM_PAYLOAD)
					const orgId = asOrgId("org_1")
					const base = {
						orgId,
						payload,
						severity: "high" as const,
						title: "PlanetScale branch out of memory",
						description: "Branch main of main-db was restarted after running out of memory.",
					}

					const first = yield* upsertPlanetScaleIssue({
						...base,
						eventId: "event-1",
						timestamp: 1_000,
					})
					assert.strictEqual(first.action, "created")

					// Operator marks it wontfix with a snooze that has not yet expired.
					yield* Effect.promise(() =>
						executeSql(
							testDb,
							"UPDATE error_issues SET workflow_state = 'wontfix', snooze_until = $2 WHERE id = $1",
							[first.issueId, DateTime.formatIso(DateTime.makeUnsafe(10_000))],
						),
					)

					const second = yield* upsertPlanetScaleIssue({
						...base,
						eventId: "event-2",
						timestamp: 5_000,
					})
					assert.strictEqual(second.action, "skipped")
					assert.strictEqual(second.issueId, first.issueId)

					// The skipped branch returns before any write: state, snooze,
					// occurrence count, and last-seen are all untouched.
					const row = yield* Effect.promise(() =>
						queryFirstRow<{
							workflow_state: string
							occurrence_count: number
							snooze_null: boolean
							last_seen_ms: number
						}>(
							testDb,
							"SELECT workflow_state, occurrence_count, snooze_until IS NULL AS snooze_null, (EXTRACT(EPOCH FROM last_seen_at) * 1000)::int AS last_seen_ms FROM error_issues WHERE id = $1",
							[first.issueId],
						),
					)
					assert.strictEqual(row?.workflow_state, "wontfix")
					assert.strictEqual(row?.occurrence_count, 1)
					assert.strictEqual(row?.snooze_null, false)
					assert.strictEqual(row?.last_seen_ms, 1_000)

					// No state_change/regression events were recorded for the skipped firing.
					const events = yield* Effect.promise(() =>
						queryFirstRow<{ count: number }>(
							testDb,
							"SELECT count(*)::int AS count FROM error_issue_events WHERE issue_id = $1 AND type <> 'created'",
							[first.issueId],
						),
					)
					assert.strictEqual(events?.count, 0)
				}).pipe(Effect.provide([testDb.layer, DetectedIssueWriterLive]))
			}
		}),
	)

	it.effect("treats wontfix with no snooze deadline as snoozed indefinitely", () =>
		Effect.gen(function* () {
			{
				const testDb = createTestDb(trackedDbs)
				yield* Effect.gen(function* () {
					const payload = yield* decodePlanetScaleWebhookPayload(OOM_PAYLOAD)
					const orgId = asOrgId("org_1")
					const base = {
						orgId,
						payload,
						severity: "high" as const,
						title: "PlanetScale branch out of memory",
						description: "Branch main of main-db was restarted after running out of memory.",
					}

					const first = yield* upsertPlanetScaleIssue({
						...base,
						eventId: "event-1",
						timestamp: 1_000,
					})
					assert.strictEqual(first.action, "created")

					// "Won't fix" with snooze_until NULL means "stop resurfacing this" —
					// no timestamp, however far in the future, ever reopens it.
					yield* Effect.promise(() =>
						executeSql(
							testDb,
							"UPDATE error_issues SET workflow_state = 'wontfix', snooze_until = NULL WHERE id = $1",
							[first.issueId],
						),
					)

					const farFuture = Date.UTC(2099, 0, 1)
					const second = yield* upsertPlanetScaleIssue({
						...base,
						eventId: "event-2",
						timestamp: farFuture,
					})
					assert.strictEqual(second.action, "skipped")
					assert.strictEqual(second.issueId, first.issueId)

					const row = yield* Effect.promise(() =>
						queryFirstRow<{ workflow_state: string; occurrence_count: number }>(
							testDb,
							"SELECT workflow_state, occurrence_count FROM error_issues WHERE id = $1",
							[first.issueId],
						),
					)
					assert.strictEqual(row?.workflow_state, "wontfix")
					assert.strictEqual(row?.occurrence_count, 1)
				}).pipe(Effect.provide([testDb.layer, DetectedIssueWriterLive]))
			}
			{
				// reopens a wontfix issue once its snooze has expired
				const testDb = createTestDb(trackedDbs)
				yield* Effect.gen(function* () {
					const payload = yield* decodePlanetScaleWebhookPayload(OOM_PAYLOAD)
					const orgId = asOrgId("org_1")
					const base = {
						orgId,
						payload,
						severity: "high" as const,
						title: "PlanetScale branch out of memory",
						description: "Branch main of main-db was restarted after running out of memory.",
					}

					const first = yield* upsertPlanetScaleIssue({
						...base,
						eventId: "event-1",
						timestamp: 1_000,
					})
					assert.strictEqual(first.action, "created")

					// Snooze deadline is before the next firing's timestamp → expired.
					yield* Effect.promise(() =>
						executeSql(
							testDb,
							"UPDATE error_issues SET workflow_state = 'wontfix', snooze_until = $2 WHERE id = $1",
							[first.issueId, DateTime.formatIso(DateTime.makeUnsafe(5_000))],
						),
					)

					const second = yield* upsertPlanetScaleIssue({
						...base,
						eventId: "event-2",
						timestamp: 10_000,
					})
					assert.strictEqual(second.action, "reopened")
					assert.strictEqual(second.issueId, first.issueId)

					const row = yield* Effect.promise(() =>
						queryFirstRow<{
							workflow_state: string
							occurrence_count: number
							snooze_null: boolean
						}>(
							testDb,
							"SELECT workflow_state, occurrence_count, snooze_until IS NULL AS snooze_null FROM error_issues WHERE id = $1",
							[first.issueId],
						),
					)
					assert.strictEqual(row?.workflow_state, "triage")
					assert.strictEqual(row?.occurrence_count, 2)
					// Reopening clears the stale snooze deadline.
					assert.strictEqual(row?.snooze_null, true)

					// The reopen is audited as a state_change from wontfix plus a regression.
					const stateChange = yield* Effect.promise(() =>
						queryFirstRow<{ from_state: string; to_state: string }>(
							testDb,
							"SELECT from_state, to_state FROM error_issue_events WHERE issue_id = $1 AND type = 'state_change'",
							[first.issueId],
						),
					)
					assert.strictEqual(stateChange?.from_state, "wontfix")
					assert.strictEqual(stateChange?.to_state, "triage")
					const regression = yield* Effect.promise(() =>
						queryFirstRow<{ count: number }>(
							testDb,
							"SELECT count(*)::int AS count FROM error_issue_events WHERE issue_id = $1 AND type = 'regression'",
							[first.issueId],
						),
					)
					assert.strictEqual(regression?.count, 1)
				}).pipe(Effect.provide([testDb.layer, DetectedIssueWriterLive]))
			}
		}),
	)

	it.effect("rolls back issue creation when its audit event fails, then retries cleanly", () => {
		const testDb = createTestDb(trackedDbs)
		return Effect.gen(function* () {
			const payload = yield* decodePlanetScaleWebhookPayload(OOM_PAYLOAD)
			const input = {
				orgId: asOrgId("org_1"),
				eventId: "event-1",
				payload,
				severity: "high" as const,
				title: "PlanetScale branch out of memory",
				description: "Branch main of main-db was restarted after running out of memory.",
				timestamp: 1_000,
			}
			yield* Effect.promise(() =>
				testDb.pglite.exec(`CREATE FUNCTION reject_planetscale_issue_event() RETURNS trigger AS $$
						BEGIN RAISE EXCEPTION 'forced event failure'; END;
						$$ LANGUAGE plpgsql;
						CREATE TRIGGER reject_planetscale_issue_event
						BEFORE INSERT ON error_issue_events
						FOR EACH ROW EXECUTE FUNCTION reject_planetscale_issue_event();`),
			)

			const error = yield* upsertPlanetScaleIssue(input).pipe(Effect.flip)
			assert.strictEqual(error._tag, "@maple/backend/lib/DatabaseError")
			const afterFailure = yield* Effect.promise(() =>
				queryFirstRow<{ count: number }>(
					testDb,
					"SELECT count(*)::int AS count FROM error_issues WHERE org_id = $1",
					[input.orgId],
				),
			)
			assert.strictEqual(afterFailure?.count, 0)

			yield* Effect.promise(() =>
				testDb.pglite.exec(`DROP TRIGGER reject_planetscale_issue_event ON error_issue_events;
						DROP FUNCTION reject_planetscale_issue_event();`),
			)
			const retry = yield* upsertPlanetScaleIssue(input)
			assert.strictEqual(retry.action, "created")
			const event = yield* Effect.promise(() =>
				queryFirstRow<{ count: number }>(
					testDb,
					"SELECT count(*)::int AS count FROM error_issue_events WHERE issue_id = $1 AND type = 'created'",
					[retry.issueId],
				),
			)
			assert.strictEqual(event?.count, 1)
		}).pipe(Effect.provide([testDb.layer, DetectedIssueWriterLive]))
	})
})

it.effect("fails to decode a body that is not valid JSON", () =>
	Effect.gen(function* () {
		{
			const failure = yield* Effect.flip(decodePlanetScaleWebhookPayload("not json {"))
			assert.strictEqual(failure._tag, "SchemaError")
		}
		{
			// fails to decode a body missing the required event field
			const failure = yield* Effect.flip(
				decodePlanetScaleWebhookPayload(JSON.stringify({ database: "main-db" })),
			)
			assert.strictEqual(failure._tag, "SchemaError")
		}
	}),
)

describe("consumed PlanetScale receipts", () => {
	it.effect("skips a redelivery after its issue has been hard deleted", () => {
		const testDb = createTestDb(trackedDbs)
		return Effect.gen(function* () {
			const payload = Schema.decodeUnknownSync(PlanetScaleWebhookPayload)(JSON.parse(OOM_PAYLOAD))
			yield* Effect.promise(() =>
				executeSql(
					testDb,
					"INSERT INTO planetscale_issue_receipts (org_id, event_id, processed_at) VALUES ($1, $2, now())",
					["org_1", "already-consumed"],
				),
			)
			const result = yield* upsertPlanetScaleIssue({
				orgId: asOrgId("org_1"),
				eventId: "already-consumed",
				payload,
				severity: "high",
				title: "OOM",
				description: "OOM",
				timestamp: 1_000,
			})
			assert.deepStrictEqual(result, { issueId: null, action: "skipped" })
		}).pipe(Effect.provide([testDb.layer, DetectedIssueWriterLive]))
	})
})
