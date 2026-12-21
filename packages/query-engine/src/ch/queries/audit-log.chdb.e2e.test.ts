// Real ClickHouse (chDB) verification for `auditLogEntriesQuery`: proves unmerged ReplacingMergeTree
// deduplication (latest `RecordedAt`), exact `(OccurredAt DESC, Id DESC)` ordering, lookahead/keyset/offset
// pagination, filter semantics, and reverse primary-key streaming without full-table hash aggregation.
import { assert, describe, layer } from "@effect/vitest"
import { Array as Arr, DateTime, Effect, String as Str } from "effect"
import { OrgId } from "@maple/domain"
import { compile } from "@maple-dev/effect-orm/clickhouse"
import { auditLogEntriesQuery, type AuditLogEntriesOpts } from "./audit-log"
import { ChdbEngine, chdbEnabled, chdbEngineLayer, quote } from "../../runtime/chdb-oracle-test-support"

const ORG_ID = OrgId.make("org_audit_log_chdb")
const OTHER_ORG_ID = OrgId.make("org_audit_log_chdb_other")

interface SeedRow {
	readonly orgId: string
	readonly id: string
	readonly occurredAt: string
	readonly recordedAt: string
	readonly actorType?: string
	readonly actorLabel: string
	readonly action?: string
	readonly outcome?: string
	readonly changedFields?: ReadonlyArray<string>
	readonly metadata?: string
}

const rowSql = (entry: SeedRow): string =>
	`(${Arr.join(
		[
			quote(entry.orgId),
			quote(entry.id),
			quote(entry.occurredAt),
			quote(entry.recordedAt),
			quote(entry.actorType ?? "user"),
			"'user_1'",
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
			`[${Arr.join(Arr.map(entry.changedFields ?? [], quote), ", ")}]`,
			"''",
			quote(entry.metadata ?? ""),
			"'req_1'",
			"'203.0.113.1'",
			"'US'",
		],
		", ",
	)})`

const insertPart = (rows: ReadonlyArray<SeedRow>) =>
	Effect.flatMap(ChdbEngine, (engine) =>
		engine.exec(
			`INSERT INTO audit_log
			 (OrgId, Id, OccurredAt, RecordedAt, ActorType, UserId, ApiKeyId, ActorId, ActorLabel, AffectedUserId, Source, Action, Outcome, DenialReason, ResourceType, ResourceId, ChangedFields, Changes, Metadata, RequestId, OriginIp, OriginCountry)
			 VALUES\n${Arr.join(Arr.map(rows, rowSql), ",\n")}`,
		),
	)

const runEntries = (opts: AuditLogEntriesOpts, params: Record<string, unknown>) =>
	Effect.gen(function* () {
		const engine = yield* ChdbEngine
		const compiled = yield* compile(auditLogEntriesQuery(opts), params as never)
		const raw = yield* engine.query(compiled.sql)
		return yield* compiled.decodeRows(raw)
	})

describe.skipIf(!chdbEnabled)("auditLogEntriesQuery (chDB E2E)", () => {
	layer(chdbEngineLayer, { timeout: "30 seconds" })("unmerged ReplacingMergeTree parts", (it) => {
		it.effect(
			"deduplicates keeping latest RecordedAt, preserves pagination and filters, and streams without hash aggregation",
			() =>
				Effect.gen(function* () {
					const engine = yield* ChdbEngine
					yield* engine.reset
					yield* engine.exec("SYSTEM STOP MERGES audit_log")

					yield* insertPart([
						{
							orgId: ORG_ID,
							id: "e1",
							occurredAt: "2026-10-01 10:00:01.041",
							recordedAt: "2026-10-01 10:00:01.100",
							actorLabel: "e1_only",
							action: "telemetry.read",
						},
						{
							orgId: ORG_ID,
							id: "e2a",
							occurredAt: "2026-10-01 10:00:02.500",
							recordedAt: "2026-10-01 10:00:02.600",
							actorLabel: "e2a_only",
							action: "telemetry.read",
							outcome: "denied",
						},
						{
							orgId: ORG_ID,
							id: "e2b",
							occurredAt: "2026-10-01 10:00:02.500",
							recordedAt: "2026-10-01 10:00:02.700",
							actorLabel: "e2b_only",
							changedFields: ["name"],
						},
						{
							orgId: ORG_ID,
							id: "e3",
							occurredAt: "2026-10-01 10:00:03.125",
							recordedAt: "2026-10-01 10:00:03.200",
							actorLabel: "e3_old",
						},
						{
							orgId: ORG_ID,
							id: "e4",
							occurredAt: "2026-10-01 10:00:04.000",
							recordedAt: "2026-10-01 10:00:04.900",
							actorLabel: "e4_new_in_part1",
							changedFields: ["name"],
						},
						{
							orgId: ORG_ID,
							id: "e5",
							occurredAt: "2026-10-01 10:00:05.999",
							recordedAt: "2026-10-01 10:00:06.100",
							actorLabel: "e5_old",
							metadata: JSON.stringify({ rev: 1 }),
						},
						{
							orgId: OTHER_ORG_ID,
							id: "foreign",
							occurredAt: "2026-10-01 10:00:09.000",
							recordedAt: "2026-10-01 10:00:09.100",
							actorLabel: "foreign",
						},
					])

					// Second unmerged part: newer RecordedAt for e3/e5, older RecordedAt for e4.
					yield* insertPart([
						{
							orgId: ORG_ID,
							id: "e3",
							occurredAt: "2026-10-01 10:00:03.125",
							recordedAt: "2026-10-01 10:00:03.800",
							actorLabel: "e3_new",
						},
						{
							orgId: ORG_ID,
							id: "e4",
							occurredAt: "2026-10-01 10:00:04.000",
							recordedAt: "2026-10-01 10:00:04.200",
							actorLabel: "e4_old_in_part2",
							changedFields: ["name"],
						},
						{
							orgId: ORG_ID,
							id: "e5",
							occurredAt: "2026-10-01 10:00:05.999",
							recordedAt: "2026-10-01 10:00:06.900",
							actorLabel: "e5_new",
							metadata: JSON.stringify({ rev: 2 }),
						},
					])

					// 1. Full deduped list in exact (OccurredAt DESC, Id DESC) order keeping latest RecordedAt.
					const all = yield* runEntries({ limit: 10, offset: 0 }, { orgId: ORG_ID })
					assert.deepStrictEqual(
						Arr.map(all, (r) => [r.id, r.actorLabel, DateTime.formatIso(r.recordedAt)]),
						[
							["e5", "e5_new", "2026-10-01T10:00:06.900Z"],
							["e4", "e4_new_in_part1", "2026-10-01T10:00:04.900Z"],
							["e3", "e3_new", "2026-10-01T10:00:03.800Z"],
							["e2b", "e2b_only", "2026-10-01T10:00:02.700Z"],
							["e2a", "e2a_only", "2026-10-01T10:00:02.600Z"],
							["e1", "e1_only", "2026-10-01T10:00:01.100Z"],
						],
					)
					assert.strictEqual(all[0]?.metadata, JSON.stringify({ rev: 2 }))

					// 2. Lookahead pagination (limit 2+1=3) is not truncated by unmerged duplicates.
					const page1 = yield* runEntries({ limit: 3, offset: 0 }, { orgId: ORG_ID })
					assert.deepStrictEqual(
						Arr.map(page1, (r) => r.id),
						["e5", "e4", "e3"],
					)
					const cursor1 = page1[1]
					assert.isDefined(cursor1)
					const page2 = yield* runEntries(
						{ before: true, limit: 3, offset: 0 },
						{ orgId: ORG_ID, beforeOccurredAt: cursor1.occurredAt, beforeId: cursor1.id },
					)
					assert.deepStrictEqual(
						Arr.map(page2, (r) => r.id),
						["e3", "e2b", "e2a"],
					)
					const cursor2 = page2[1]
					assert.isDefined(cursor2)
					const page3 = yield* runEntries(
						{ before: true, limit: 3, offset: 0 },
						{ orgId: ORG_ID, beforeOccurredAt: cursor2.occurredAt, beforeId: cursor2.id },
					)
					assert.deepStrictEqual(
						Arr.map(page3, (r) => r.id),
						["e2a", "e1"],
					)

					// 3. Offset skips distinct entries, not duplicate rows.
					const offsetPage = yield* runEntries({ limit: 2, offset: 2 }, { orgId: ORG_ID })
					assert.deepStrictEqual(
						Arr.map(offsetPage, (r) => [r.id, r.actorLabel]),
						[
							["e3", "e3_new"],
							["e2b", "e2b_only"],
						],
					)

					// 4. Filters (changedField + excludeActionSuffixes with keepDeniedExcluded).
					const changed = yield* runEntries(
						{ changedField: true, limit: 10, offset: 0 },
						{ orgId: ORG_ID, changedField: "name" },
					)
					assert.deepStrictEqual(
						Arr.map(changed, (r) => [r.id, r.actorLabel]),
						[
							["e4", "e4_new_in_part1"],
							["e2b", "e2b_only"],
						],
					)
					const changesOnly = yield* runEntries(
						{ excludeActionSuffixes: [".read"], keepDeniedExcluded: true, limit: 10, offset: 0 },
						{ orgId: ORG_ID },
					)
					assert.deepStrictEqual(
						Arr.map(changesOnly, (r) => r.id),
						["e5", "e4", "e3", "e2b", "e2a"],
					)

					// 5. Execution plan streams in reverse primary-key order with LimitBy and no hash Aggregating.
					const compiled = yield* compile(auditLogEntriesQuery({ limit: 50, offset: 0 }), {
						orgId: ORG_ID,
					})
					const planRows = yield* engine.query(`EXPLAIN PLAN actions=1, indexes=1 ${compiled.sql}`)
					const planText = Arr.join(
						Arr.map(planRows, (r) => (typeof r.explain === "string" ? r.explain : "")),
						"\n",
					)
					assert.match(planText, /Read\s*type:\s*InReverseOrder/i)
					assert.isTrue(Str.includes("LimitBy")(planText))
					assert.isFalse(Str.includes("Aggregating")(planText))
				}),
		)
	})
})
