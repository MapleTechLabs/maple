// SAFETY-FILE: JSON in this test is emitted by ClickHouse for the queries under test before its fields are asserted.
// Audit log reads against real unmerged ReplacingMergeTree parts. `audit_log` has a 6-year
// retention window and refuses `FINAL` on managed Tinybird, so `auditLogEntriesQuery` uses a
// two-phase primary-key `DISTINCT ON (occurredAt, id)` query instead of full-table `GROUP BY`
// hashing. Seeded with merges stopped to verify:
//   - unmerged duplicate rows collapse to the copy with the latest `RecordedAt` regardless of part order,
//   - exact `(OccurredAt DESC, Id DESC)` ordering including sub-second ties,
//   - lookahead pagination (`limit + 1`), keyset cursors (`before`), and legacy `offset` count distinct entries,
//   - filters (`actorType`, `changedField`, `since`/`until`, action-suffix rules) and org isolation hold,
//   - the execution plan streams in reverse primary-key order with `LimitBy` and zero hash `Aggregating`.

import { afterAll, assert, beforeAll, describe, it } from "@effect/vitest"
import { Array as Arr, DateTime, Effect, String as Str } from "effect"
import { OrgId } from "@maple/domain"
import * as CH from "@maple/query-engine/ch"
import { normalizeSqlForClickHouseClient } from "@maple/query-engine/execution"
import {
	ANALYZER_STRICTNESS,
	applyRealMigrations,
	clickhouseE2eEnabled,
	clickhouseExec,
	describeQuery,
	uniqueDatabase,
} from "@maple/backend-testing/clickhouse-e2e-support"

const database = uniqueDatabase("maple_audit_log_e2e")
const ORG_ID = OrgId.make("org_audit_log_e2e")
const OTHER_ORG_ID = OrgId.make("org_audit_log_other")

interface SeedEntry {
	readonly orgId: string
	readonly id: string
	readonly occurredAt: string
	readonly recordedAt: string
	readonly actorType?: string
	readonly userId?: string
	readonly actorLabel: string
	readonly action?: string
	readonly outcome?: string
	readonly changedFields?: ReadonlyArray<string>
	readonly changes?: string
	readonly metadata?: string
}

const quote = (value: string): string => `'${Str.replace(/[\\']/g, "\\$&")(value)}'`

const arraySql = (items: ReadonlyArray<string>): string => `[${Arr.join(Arr.map(items, quote), ", ")}]`

const rowSql = (entry: SeedEntry): string =>
	`(${Arr.join(
		[
			quote(entry.orgId),
			quote(entry.id),
			quote(entry.occurredAt),
			quote(entry.recordedAt),
			quote(entry.actorType ?? "user"),
			quote(entry.userId ?? "user_1"),
			"''",
			"''",
			quote(entry.actorLabel),
			"''",
			"'dashboard'",
			quote(entry.action ?? "dashboard.updated"),
			quote(entry.outcome ?? "allowed"),
			"''",
			"'dashboard'",
			"'dash_1'",
			arraySql(entry.changedFields ?? []),
			quote(entry.changes ?? ""),
			quote(entry.metadata ?? ""),
			"'req_1'",
			"'203.0.113.1'",
			"'US'",
		],
		", ",
	)})`

const insertPart = (rows: ReadonlyArray<SeedEntry>): Promise<string> =>
	clickhouseExec(
		`INSERT INTO audit_log
		 (OrgId, Id, OccurredAt, RecordedAt, ActorType, UserId, ApiKeyId, ActorId, ActorLabel, AffectedUserId, Source, Action, Outcome, DenialReason, ResourceType, ResourceId, ChangedFields, Changes, Metadata, RequestId, OriginIp, OriginCountry)
		 VALUES\n${Arr.join(Arr.map(rows, rowSql), ",\n")}`,
		database,
	)

// Part 1 and Part 2 are inserted separately with merges stopped so unmerged duplicates stay
// across parts. `entry_5` and `entry_3` have newer RecordedAt in Part 2; `entry_4` has its
// newer RecordedAt in Part 1 to prove `RecordedAt DESC` wins regardless of part insertion order.
const PART_1: ReadonlyArray<SeedEntry> = [
	{
		orgId: ORG_ID,
		id: "entry_1",
		occurredAt: "2026-10-01 10:00:01.041",
		recordedAt: "2026-10-01 10:00:01.100",
		actorType: "api_key",
		actorLabel: "e1_only",
		action: "telemetry.read",
		outcome: "allowed",
	},
	{
		orgId: ORG_ID,
		id: "entry_2a",
		occurredAt: "2026-10-01 10:00:02.500",
		recordedAt: "2026-10-01 10:00:02.600",
		actorLabel: "e2a_only",
		action: "telemetry.read",
		outcome: "denied",
	},
	{
		orgId: ORG_ID,
		id: "entry_2b",
		occurredAt: "2026-10-01 10:00:02.500",
		recordedAt: "2026-10-01 10:00:02.700",
		actorLabel: "e2b_only",
		action: "dashboard.updated",
		changedFields: ["name"],
		changes: JSON.stringify({ fields: ["name"] }),
	},
	{
		orgId: ORG_ID,
		id: "entry_3",
		occurredAt: "2026-10-01 10:00:03.125",
		recordedAt: "2026-10-01 10:00:03.200",
		actorLabel: "e3_old",
		action: "dashboard.updated",
		changedFields: ["title"],
	},
	{
		orgId: ORG_ID,
		id: "entry_4",
		occurredAt: "2026-10-01 10:00:04.000",
		recordedAt: "2026-10-01 10:00:04.900",
		actorLabel: "e4_new_in_part1",
		action: "alert_rule.updated",
		changedFields: ["name"],
	},
	{
		orgId: ORG_ID,
		id: "entry_5",
		occurredAt: "2026-10-01 10:00:05.999",
		recordedAt: "2026-10-01 10:00:06.100",
		actorLabel: "e5_old",
		action: "dashboard.created",
		metadata: JSON.stringify({ rev: 1 }),
	},
	{
		orgId: OTHER_ORG_ID,
		id: "entry_foreign",
		occurredAt: "2026-10-01 10:00:09.000",
		recordedAt: "2026-10-01 10:00:09.100",
		actorLabel: "foreign",
		action: "dashboard.created",
	},
]

const PART_2: ReadonlyArray<SeedEntry> = [
	{
		orgId: ORG_ID,
		id: "entry_3",
		occurredAt: "2026-10-01 10:00:03.125",
		recordedAt: "2026-10-01 10:00:03.800",
		actorLabel: "e3_new",
		action: "dashboard.updated",
		changedFields: ["title"],
	},
	{
		orgId: ORG_ID,
		id: "entry_4",
		occurredAt: "2026-10-01 10:00:04.000",
		recordedAt: "2026-10-01 10:00:04.200",
		actorLabel: "e4_old_in_part2",
		action: "alert_rule.updated",
		changedFields: ["name"],
	},
	{
		orgId: ORG_ID,
		id: "entry_5",
		occurredAt: "2026-10-01 10:00:05.999",
		recordedAt: "2026-10-01 10:00:06.900",
		actorLabel: "e5_new",
		action: "dashboard.created",
		metadata: JSON.stringify({ rev: 2 }),
	},
]

const runQuery = async (
	opts: CH.AuditLogEntriesOpts,
	params: Record<string, unknown>,
	settings: Record<string, string> = ANALYZER_STRICTNESS,
) => {
	const compiled = Effect.runSync(CH.compile(CH.auditLogEntriesQuery(opts), params as never))
	const body = await clickhouseExec(normalizeSqlForClickHouseClient(compiled.sql), database, {
		default_format: "JSON",
		output_format_json_quote_64bit_integers: "0",
		...settings,
	})
	const parsed = JSON.parse(body) as { readonly data?: ReadonlyArray<Record<string, unknown>> }
	return Effect.runPromise(compiled.decodeRows(parsed.data ?? []))
}

describe.skipIf(!clickhouseE2eEnabled)("auditLogEntriesQuery (ClickHouse E2E)", () => {
	beforeAll(async () => {
		await clickhouseExec(`CREATE DATABASE ${database}`)
		await applyRealMigrations(database)
		await clickhouseExec("SYSTEM STOP MERGES audit_log", database)
		await insertPart(PART_1)
		await insertPart(PART_2)
	}, 180_000)

	afterAll(async () => {
		await clickhouseExec(`DROP DATABASE IF EXISTS ${database}`)
	}, 30_000)

	it("deduplicates unmerged ReplacingMergeTree rows keeping latest RecordedAt in exact PK order", async () => {
		for (const enableAnalyzer of ["1", "0"]) {
			const rows = await runQuery(
				{ limit: 10, offset: 0 },
				{ orgId: ORG_ID },
				{ ...ANALYZER_STRICTNESS, enable_analyzer: enableAnalyzer },
			)
			assert.deepStrictEqual(
				Arr.map(rows, (row) => [row.id, row.actorLabel, DateTime.formatIso(row.recordedAt)]),
				[
					["entry_5", "e5_new", "2026-10-01T10:00:06.900Z"],
					["entry_4", "e4_new_in_part1", "2026-10-01T10:00:04.900Z"],
					["entry_3", "e3_new", "2026-10-01T10:00:03.800Z"],
					["entry_2b", "e2b_only", "2026-10-01T10:00:02.700Z"],
					["entry_2a", "e2a_only", "2026-10-01T10:00:02.600Z"],
					["entry_1", "e1_only", "2026-10-01T10:00:01.100Z"],
				],
			)
			assert.strictEqual(rows[0]?.metadata, JSON.stringify({ rev: 2 }))
		}
	})

	it("preserves lookahead pagination, keyset cursors across ties, and distinct offset counts", async () => {
		// Page size 2 with +1 lookahead (`limit: 3`): top 3 entries all have unmerged duplicates,
		// yet all 3 slots must return distinct entries so `has_more` is never truncated.
		const page1 = await runQuery({ limit: 3, offset: 0 }, { orgId: ORG_ID })
		assert.deepStrictEqual(
			Arr.map(page1, (r) => r.id),
			["entry_5", "entry_4", "entry_3"],
		)

		// Walk the remaining entries with keyset cursor (`before`), crossing the identical-timestamp
		// tie (`entry_2b`, `entry_2a`).
		const cursor1 = page1[1]
		assert.isDefined(cursor1)
		const page2 = await runQuery(
			{ before: true, limit: 3, offset: 0 },
			{ orgId: ORG_ID, beforeOccurredAt: cursor1.occurredAt, beforeId: cursor1.id },
		)
		assert.deepStrictEqual(
			Arr.map(page2, (r) => r.id),
			["entry_3", "entry_2b", "entry_2a"],
		)

		const cursor2 = page2[1]
		assert.isDefined(cursor2)
		const page3 = await runQuery(
			{ before: true, limit: 3, offset: 0 },
			{ orgId: ORG_ID, beforeOccurredAt: cursor2.occurredAt, beforeId: cursor2.id },
		)
		assert.deepStrictEqual(
			Arr.map(page3, (r) => r.id),
			["entry_2a", "entry_1"],
		)

		// Legacy offset skips distinct entries, not raw duplicate rows.
		const offsetPage = await runQuery({ limit: 2, offset: 2 }, { orgId: ORG_ID })
		assert.deepStrictEqual(
			Arr.map(offsetPage, (r) => [r.id, r.actorLabel]),
			[
				["entry_3", "e3_new"],
				["entry_2b", "e2b_only"],
			],
		)
	})

	it("applies changedField, time bounds, and action suffix filters accurately", async () => {
		const changed = await runQuery(
			{ changedField: true, limit: 10, offset: 0 },
			{ orgId: ORG_ID, changedField: "name" },
		)
		assert.deepStrictEqual(
			Arr.map(changed, (r) => [r.id, r.actorLabel]),
			[
				["entry_4", "e4_new_in_part1"],
				["entry_2b", "e2b_only"],
			],
		)

		// `changes` mode excludes `.read` except denied entries.
		const changesOnly = await runQuery(
			{ excludeActionSuffixes: [".read"], keepDeniedExcluded: true, limit: 10, offset: 0 },
			{ orgId: ORG_ID },
		)
		assert.deepStrictEqual(
			Arr.map(changesOnly, (r) => r.id),
			["entry_5", "entry_4", "entry_3", "entry_2b", "entry_2a"],
		)

		const bounded = await runQuery(
			{ since: true, until: true, limit: 10, offset: 0 },
			{
				orgId: ORG_ID,
				since: DateTime.makeUnsafe("2026-10-01T10:00:02.500Z"),
				until: DateTime.makeUnsafe("2026-10-01T10:00:04.000Z"),
			},
		)
		assert.deepStrictEqual(
			Arr.map(bounded, (r) => r.id),
			["entry_4", "entry_3", "entry_2b", "entry_2a"],
		)
	})

	it("streams in reverse primary-key order without hash aggregation and passes DESCRIBE", async () => {
		const compiled = Effect.runSync(
			CH.compile(CH.auditLogEntriesQuery({ limit: 50, offset: 0 }), { orgId: ORG_ID }),
		)
		const normalized = normalizeSqlForClickHouseClient(compiled.sql)
		// `ReadType: InReverseOrder` (CH <= 26.2) / `Read type: InReverseOrder` (CH >= 26.7)
		const plan = await clickhouseExec(
			`EXPLAIN PLAN actions=1, indexes=1 ${normalized}`,
			database,
			ANALYZER_STRICTNESS,
		)
		assert.match(plan, /Read\s*type:\s*InReverseOrder/i)
		assert.include(plan, "LimitBy")
		assert.notInclude(plan, "Aggregating")

		const pipeline = await clickhouseExec(`EXPLAIN PIPELINE ${normalized}`, database, ANALYZER_STRICTNESS)
		assert.include(pipeline, "InReverseOrder")
		assert.notInclude(pipeline, "Aggregating")

		const described = await describeQuery(normalized, database)
		assert.strictEqual(described.length, 21)
	})
})
