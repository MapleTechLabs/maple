import { afterEach, assert, describe, it } from "@effect/vitest"
import * as PG from "@maple-dev/effect-orm/postgres"
import {
	Actors,
	ErrorIncidents,
	ErrorIssueEvents,
	ErrorIssueFingerprints,
	ErrorIssues,
	ErrorNotificationDeliveries,
	MigrationItems,
} from "@maple/db/tables"
import type { MigrationIssueRecord } from "@maple/domain/migration/spec"
import { MigrationId } from "@maple/primitives"
import { formatWarehouseDateTime } from "@maple/query-engine"
import { Database } from "@maple/backend-platform/DatabaseLive"
import { cleanupTestDbs } from "@maple/backend-testing/test-pglite"
import { MigrationIssueWriter } from "@maple/backend-core/errors/MigrationIssueWriter"
import { OrgMembersService } from "@maple/backend-core/org/OrgMembersService"
import { Array as Arr, Effect, Layer } from "effect"
import { TestClock } from "effect/testing"
import { ErrorsService } from "./ErrorsService"
import {
	createdDbs,
	grouping,
	makeErrorsLayer,
	ORG,
	scanRow,
	seedIngestKey,
	TICK_MS,
	USER,
} from "./errors-service-test-support"
import { MigrationIssueWriterLive } from "./MigrationIssueWriterLive"

afterEach(() => cleanupTestDbs(createdDbs))
afterEach(() => {
	grouping.samples = []
	grouping.spans = []
})

const MIGRATION = MigrationId.make("11111111-1111-4111-8111-111111111111")
const LIVE_HASH = "5000000000000000001"
const TYPE = "SiteUnavailable"
const MESSAGE = "Site is unavailable under current access"

const record: MigrationIssueRecord = {
	type: "issue",
	source_id: "4001",
	url: "https://old.example.test/issues/4001",
	title: `${TYPE}: ${MESSAGE}`,
	service: "checkout-api",
	status: "open",
	assignee_email: "Ada@Example.test",
	first_seen: "2025-03-01T08:00:00Z",
	last_seen: "2025-04-01T08:00:00Z",
	count: 40,
	exception: { type: TYPE, message: MESSAGE, stack: `${TYPE}: ${MESSAGE}\n    at open (src/site.ts:3:4)` },
	comments: [{ time: "2025-03-02T09:00:00Z", author: "Ada", body: "Looking at it" }],
}

/** The error tick over a live occurrence of the same error, and the writer beside it. */
const makeLayer = () => {
	grouping.samples = [
		{
			fingerprintHash: LIVE_HASH,
			serviceName: "checkout-api",
			serviceVersion: "",
			timestamp: formatWarehouseDateTime(TICK_MS - 90_000),
			traceId: "trace",
			spanId: "span",
			exceptionType: TYPE,
			statusMessage: MESSAGE,
			exceptionStacktrace: `${TYPE}: ${MESSAGE}\n    at Hr (dist/assets/site-BaWgZTwa.js:12:40)`,
		},
	]
	grouping.spans = [
		{
			traceId: "trace",
			spanId: "span",
			spanName: "SiteHosting.resolve",
			spanKind: "Internal",
			spanFingerprint: "",
			eventsName: '["exception"]',
			eventsAttributes: "[{}]",
		},
	]
	const rows = [
		scanRow({ fingerprintHash: LIVE_HASH, exceptionType: TYPE, exceptionMessage: MESSAGE, count: 2 }),
	]
	return MigrationIssueWriterLive.pipe(
		Layer.provide(
			Layer.mock(OrgMembersService)({
				listMembers: () =>
					Effect.succeed([
						{
							userId: USER,
							email: "ada@example.test",
							name: "Ada",
							imageUrl: null,
							role: "member",
						},
					]),
			}),
		),
		Layer.provideMerge(makeErrorsLayer(() => rows)),
	)
}

const importIssue = (issue: MigrationIssueRecord) =>
	MigrationIssueWriter.use((writer) => writer.importIssues(ORG, { id: MIGRATION, tool: "sentry" }, [issue]))
const tick = Effect.andThen(
	seedIngestKey(ORG),
	ErrorsService.use((errors) => errors.runTick),
)
const read = Database.use((database) =>
	database.execute((db) =>
		Effect.all({
			issues: db.run(
				PG.from(ErrorIssues)
					.select()
					.where(($) => [$.orgId.eq(ORG)]),
			),
			events: db.run(
				PG.from(ErrorIssueEvents)
					.select()
					.where(($) => [$.orgId.eq(ORG)])
					.orderBy(["createdAt", "asc"]),
			),
			aliases: db.run(
				PG.from(ErrorIssueFingerprints)
					.select()
					.where(($) => [$.orgId.eq(ORG)]),
			),
			items: db.run(
				PG.from(MigrationItems)
					.select()
					.where(($) => [$.orgId.eq(ORG)]),
			),
			actors: db.run(
				PG.from(Actors)
					.select()
					.where(($) => [$.orgId.eq(ORG)]),
			),
			incidents: db.run(
				PG.from(ErrorIncidents)
					.select()
					.where(($) => [$.orgId.eq(ORG)]),
			),
			deliveries: db.run(
				PG.from(ErrorNotificationDeliveries)
					.select()
					.where(($) => [$.orgId.eq(ORG)]),
			),
		}),
	),
)
const setState = (workflowState: "in_progress" | "triage") =>
	Database.use((database) =>
		database.execute((db) =>
			db.run(
				PG.update(ErrorIssues)
					.set({ workflowState })
					.where(($) => [$.orgId.eq(ORG)]),
			),
		),
	)
const only = Effect.map(read, ({ issues }) => {
	assert.lengthOf(issues, 1)
	return Arr.getUnsafe(issues, 0)
})

describe("MigrationIssueWriterLive", () => {
	it.effect("imports an issue with its state, person, dates, count and comments, and tells nobody", () =>
		Effect.gen(function* () {
			yield* TestClock.setTime(TICK_MS)
			yield* importIssue(record)
			const { issues, events, items, actors, incidents, deliveries } = yield* read
			const issue = Arr.getUnsafe(issues, 0)
			assert.deepInclude(issue, {
				kind: "error",
				serviceName: "checkout-api",
				errorLabel: record.title,
				exceptionType: TYPE,
				workflowState: "triage",
				occurrenceCount: 40,
				firstSeenAt: Date.UTC(2025, 2, 1, 8),
				lastSeenAt: Date.UTC(2025, 3, 1, 8),
				createdAt: Date.UTC(2025, 2, 1, 8),
				assignedActorId: Arr.findFirst(actors, (actor) => actor.userId === USER).pipe((found) =>
					found._tag === "Some" ? found.value.id : null,
				),
			})
			assert.deepStrictEqual(
				Arr.map(events, ({ type, payloadJson }) => [type, payloadJson]),
				[
					["created", {}],
					["comment", { body: "Ada: Looking at it", visibility: "internal" }],
					[
						"comment",
						{
							body: `Imported from sentry: ${record.url}\n\nIts occurrences up to now stay in sentry. New ones show up here.\n\n${record.exception.stack}`,
							visibility: "internal",
						},
					],
				],
			)
			assert.deepInclude(Arr.getUnsafe(items, 0), {
				kind: "issue",
				sourceId: "4001",
				state: "created",
				mapleId: issue.id,
				sourceUrl: record.url ?? null,
			})
			assert.lengthOf(incidents, 0)
			assert.lengthOf(deliveries, 0)
		}).pipe(Effect.provide(makeLayer())),
	)

	it.effect("leaves out a link that is no plain web address", () =>
		Effect.gen(function* () {
			yield* TestClock.setTime(TICK_MS)
			yield* importIssue({ ...record, url: "javascript:alert(1)" })
			const { issues, events, items } = yield* read
			assert.isNull(Arr.getUnsafe(items, 0).sourceUrl)
			assert.notInclude(
				Arr.join(
					Arr.map([...events, ...issues], (row) => JSON.stringify(row)),
					"\n",
				),
				"javascript:",
			)
		}).pipe(Effect.provide(makeLayer())),
	)

	it.effect("gives the live error of the same kind to the imported issue", () =>
		Effect.gen(function* () {
			yield* TestClock.setTime(TICK_MS)
			yield* importIssue(record)
			yield* tick
			assert.deepInclude(yield* only, {
				workflowState: "triage",
				occurrenceCount: 42,
				firstSeenAt: Date.UTC(2025, 2, 1, 8),
			})
			// The import comes again after that: the live count stays.
			yield* importIssue({ ...record, count: 41 })
			assert.strictEqual((yield* only).occurrenceCount, 43)
		}).pipe(Effect.provide(makeLayer())),
	)

	it.effect("joins the issue a live error opened before the import", () =>
		Effect.gen(function* () {
			yield* TestClock.setTime(TICK_MS)
			yield* tick
			const before = yield* only
			const { deliveries: queued } = yield* read
			yield* importIssue({ ...record, status: "resolved" })
			yield* importIssue({ ...record, status: "resolved" })
			const issue = yield* only
			assert.strictEqual(issue.id, before.id)
			// It happens now, so it is not resolved.
			assert.deepInclude(issue, {
				workflowState: "triage",
				occurrenceCount: 42,
				firstSeenAt: Date.UTC(2025, 2, 1, 8),
			})
			const { aliases, events, deliveries } = yield* read
			assert.deepInclude(aliases[0], { fingerprintHash: "import:sentry:4001", issueId: issue.id })
			assert.lengthOf(
				Arr.filter(events, ({ type }) => type === "comment"),
				2,
			)
			assert.strictEqual(deliveries.length, queued.length)
		}).pipe(Effect.provide(makeLayer())),
	)

	it.effect("resolves as of the import and keeps when it was resolved", () =>
		Effect.gen(function* () {
			yield* TestClock.setTime(TICK_MS)
			yield* importIssue({ ...record, status: "resolved", resolved_at: "2025-04-02T08:00:00Z" })
			assert.deepInclude(yield* only, {
				workflowState: "done",
				resolvedAt: TICK_MS,
				lastResolvedAt: Date.UTC(2025, 3, 2, 8),
			})
			const { events } = yield* read
			assert.deepInclude(Arr.filter(events, ({ type }) => type === "state_change")[0], {
				fromState: "triage",
				toState: "done",
				createdAt: Date.UTC(2025, 3, 2, 8),
			})
		}).pipe(Effect.provide(makeLayer())),
	)

	it.effect("follows the old tool until a person changes the issue in Maple", () =>
		Effect.gen(function* () {
			yield* TestClock.setTime(TICK_MS)
			yield* importIssue(record)
			yield* importIssue({ ...record, status: "ignored", ignored_until: "2099-01-01T00:00:00Z" })
			assert.deepInclude(yield* only, {
				workflowState: "wontfix",
				snoozeUntil: Date.UTC(2099, 0, 1),
			})
			yield* setState("in_progress")
			yield* importIssue({ ...record, status: "resolved" })
			assert.deepInclude(yield* only, { workflowState: "in_progress", occurrenceCount: 40 })
		}).pipe(Effect.provide(makeLayer())),
	)

	it.effect("keeps an issue open while one of the old issues in it is", () =>
		Effect.gen(function* () {
			yield* TestClock.setTime(TICK_MS)
			yield* importIssue({ ...record, status: "resolved" })
			yield* importIssue({ ...record, source_id: "4002", count: 2 })
			assert.deepInclude(yield* only, {
				workflowState: "triage",
				resolvedAt: null,
				occurrenceCount: 42,
			})
			assert.lengthOf((yield* read).items, 2)
		}).pipe(Effect.provide(makeLayer())),
	)

	it.effect("resolves an issue only with the last of the old issues in it", () =>
		Effect.gen(function* () {
			yield* TestClock.setTime(TICK_MS)
			const other = { ...record, source_id: "4002" }
			yield* importIssue(record)
			yield* importIssue(other)
			yield* importIssue({ ...record, status: "resolved" })
			assert.strictEqual((yield* only).workflowState, "triage")
			yield* importIssue({ ...other, status: "resolved" })
			assert.strictEqual((yield* only).workflowState, "done")
			// Open again in the old tool.
			yield* importIssue(record)
			assert.deepInclude(yield* only, {
				workflowState: "triage",
				resolvedAt: null,
				lastResolvedAt: Date.parse(record.last_seen),
			})
		}).pipe(Effect.provide(makeLayer())),
	)

	it.effect("opens an issue again with any of the old issues in it", () =>
		Effect.gen(function* () {
			yield* TestClock.setTime(TICK_MS)
			const other = { ...record, source_id: "4002" }
			yield* importIssue({ ...record, status: "resolved" })
			yield* importIssue({ ...other, status: "ignored", ignored_until: "2099-01-01T00:00:00Z" })
			assert.strictEqual((yield* only).workflowState, "done")
			yield* importIssue(other)
			assert.strictEqual((yield* only).workflowState, "triage")
		}).pipe(Effect.provide(makeLayer())),
	)
})
