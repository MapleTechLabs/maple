import { Array as Arr, Option, Predicate, Record as Rec, String as Str } from "effect"
import { describe, expect, it } from "vitest"
import { type BackfillSpec, isBackfill, renderStatementFull } from "../backfill"
import { migration_0004_service_namespace_projections } from "./0004_service_namespace_projections"
import {
	migration_0008_service_operations_minutely,
	serviceOperationsMinutelyBackfill,
} from "./0008_service_operations_minutely"
import { migration_0009_one_year_service_history } from "./0009_one_year_service_history"
import { migration_0011_session_analytics_columns } from "./0011_session_analytics_columns"
import { migration_0014_web_events, webEventsBackfill } from "./0014_web_events"
import { migration_0015_service_overview_minutely } from "./0015_service_overview_minutely"
import { migration_0017_error_service_version_columns } from "./0017_error_service_version_columns"
import { migration_0026_ai_trace_index_filter_columns } from "./0026_ai_trace_index_filter_columns"
import { migration_0030_error_events_attribute_fallback } from "./0030_error_events_attribute_fallback"
import { migration_0034_trace_facets_hourly, traceFacetsHourlyBackfill } from "./0034_trace_facets_hourly"
import { migration_0037_service_overview_spans_span_kind } from "./0037_service_overview_spans_span_kind"
import { migration_0038_external_edges_legacy_db_system } from "./0038_external_edges_legacy_db_system"
import { migration_0045_ttl_only_drop_parts } from "./0045_ttl_only_drop_parts"
import { migration_0068_service_usage_profiles } from "./0068_service_usage_profiles"
import { migration_0077_retention_storage } from "./0077_retention_storage"
import { migration_0082_trace_index_span_count_and_links } from "./0082_trace_index_span_count_and_links"
import { migration_0083_dependency_edge_targets } from "./0083_dependency_edge_targets"
import { migration_0084_metric_catalog_key_rollups } from "./0084_metric_catalog_key_rollups"
import { migration_0085_span_log_fidelity } from "./0085_span_log_fidelity"
import { migration_0088_traces_deployment_env } from "./0088_traces_deployment_env"
import { migration_0089_logs_deployment_env } from "./0089_logs_deployment_env"
import { DEPLOYMENT_ENV_SQL } from "../../tinybird/semconv-renames"
import { migration_0086_ai_trace_index_provider_operation } from "./0086_ai_trace_index_provider_operation"
import { gatewaySelfManagedOmittedColumns } from "../../tinybird/ingest-token"
import { latestSnapshotStatements } from "../../generated/clickhouse-schema"
import { migrationFailureIsSkippable, migrations, replacementViews, withoutSupersededViews } from "./index"

const indexWhere = <A>(xs: ReadonlyArray<A>, predicate: (a: A) => boolean): number =>
	Option.getOrElse(Arr.findFirstIndex(xs, predicate), () => -1)
const firstGroup =
	(regex: RegExp) =>
	(text: string): string | undefined =>
		Option.getOrUndefined(
			Option.flatMap(Str.match(regex)(text), (match) => Option.fromNullishOr(match[1])),
		)

// Full rendered SQL (structural strings + backfills rendered to their full
// INSERT…SELECT, qualified into `default`) — what the non-chunking path runs.
const renderedSql = Arr.join(
	Arr.map(migration_0004_service_namespace_projections.statements, (s) =>
		renderStatementFull(s, "default"),
	),
	"\n\n",
)

describe("ClickHouse migrations", () => {
	it("recreates both error-events MVs with the span-attribute exception fallback", () => {
		{
			const statements: ReadonlyArray<string> = Arr.filter(
				migration_0030_error_events_attribute_fallback.statements,
				(stmt) => !isBackfill(stmt),
			)
			const sql = Arr.join(statements, "\n")

			// An MV's SELECT is frozen at creation, so both views are dropped before
			// they are recreated; error_events_by_time_mv shares the projection
			// byte-for-byte and must never disagree with error_events_mv on a label.
			for (const view of ["error_events_mv", "error_events_by_time_mv"]) {
				const dropAt = indexWhere(statements, (stmt) => stmt === `DROP VIEW IF EXISTS ${view}`)
				const createAt = indexWhere(statements, (stmt) =>
					Str.startsWith(`CREATE MATERIALIZED VIEW IF NOT EXISTS ${view} `)(stmt),
				)
				expect.soft(dropAt).toBeGreaterThanOrEqual(0)
				expect.soft(createAt).toBeGreaterThan(dropAt)
			}

			// Nothing is rewritten: error_events keeps no span attributes to re-derive
			// from, and recomputing FingerprintHash would re-bucket every issue.
			expect.soft(sql).not.toContain("ALTER TABLE error_events")
			expect
				.soft(Arr.some(migration_0030_error_events_attribute_fallback.statements, isBackfill))
				.toBe(false)
		}
		{
			// adds the ServiceVersion columns before recreating the MVs that write them
			const statements: ReadonlyArray<string> = Arr.filter(
				migration_0017_error_service_version_columns.statements,
				(stmt) => !isBackfill(stmt),
			)
			const sql = Arr.join(statements, "\n")

			// The drifted columns: present in the 0001 snapshot, never ALTERed onto a
			// server provisioned before they were added to the datasource definitions.
			expect
				.soft(sql)
				.toContain(
					"ALTER TABLE error_events ADD COLUMN IF NOT EXISTS ServiceVersion LowCardinality(String)",
				)
			expect
				.soft(sql)
				.toContain(
					"ALTER TABLE error_events_by_time ADD COLUMN IF NOT EXISTS ServiceVersion LowCardinality(String)",
				)
			expect
				.soft(sql)
				.toContain(
					"ALTER TABLE error_fingerprints_minutely ADD COLUMN IF NOT EXISTS ServiceVersions SimpleAggregateFunction(groupUniqArrayArray, Array(String))",
				)

			// An MV's SELECT is frozen at creation, so each view is dropped and
			// recreated from the current snapshot body.
			for (const view of [
				"error_events_mv",
				"error_events_by_time_mv",
				"error_fingerprints_minutely_mv",
			]) {
				const dropAt = indexWhere(statements, (stmt) => stmt === `DROP VIEW IF EXISTS ${view}`)
				const createAt = indexWhere(statements, (stmt) =>
					Str.startsWith(`CREATE MATERIALIZED VIEW IF NOT EXISTS ${view} `)(stmt),
				)
				expect.soft(dropAt).toBeGreaterThanOrEqual(0)
				expect.soft(createAt).toBeGreaterThan(dropAt)
			}

			// Every ALTER must land before the first view that writes into it — a
			// recreated MV needs somewhere to put the new column.
			const lastAlter = Arr.reduce(statements, -1, (last, stmt, index) =>
				Str.startsWith("ALTER TABLE ")(stmt) ? index : last,
			)
			const firstDrop = indexWhere(statements, (stmt) => Str.startsWith("DROP VIEW ")(stmt))
			expect.soft(lastAlter).toBeLessThan(firstDrop)

			// The recreated bodies must actually populate the columns, or the ALTERs
			// are cosmetic and errorIssuesScan keeps returning empty version arrays.
			// oxlint-disable-next-line test-slop/no-sql-text-pin -- MV must write the ALTERed column
			expect.soft(sql).toContain("AS ServiceVersion")
			expect.soft(sql).toContain("groupUniqArray(ServiceVersion) AS ServiceVersions")

			// Nothing is backfilled: ServiceVersion comes from the source span's
			// resource attributes, which these target tables do not keep.
			expect
				.soft(Arr.some(migration_0017_error_service_version_columns.statements, isBackfill))
				.toBe(false)
		}
		{
			// orders 0015 so the backfill and the MV never both write
			const kinds = Arr.map(migration_0015_service_overview_minutely.statements, (stmt) =>
				isBackfill(stmt) ? "backfill" : Str.trim(Str.split("\n")(stmt)[0]),
			)

			const dropIndex = indexWhere(kinds, (kind) => Str.startsWith("DROP VIEW")(kind))
			const truncateIndex = indexWhere(kinds, (kind) => Str.startsWith("TRUNCATE")(kind))
			const backfillIndex = kinds.indexOf("backfill")
			const createMvIndex = indexWhere(kinds, (kind) =>
				Str.startsWith("CREATE MATERIALIZED VIEW")(kind),
			)

			// DROP → TRUNCATE → backfill → CREATE MV. The truncate makes a re-apply
			// converge instead of doubling, and is only safe because the view is
			// detached first.
			expect.soft(dropIndex).toBeGreaterThanOrEqual(0)
			expect.soft(dropIndex).toBeLessThan(truncateIndex)
			expect.soft(truncateIndex).toBeLessThan(backfillIndex)
			expect.soft(backfillIndex).toBeLessThan(createMvIndex)
		}
		{
			// orders the web_events backfill so it can never overlap the materialized view
			// The whole double-count hazard is an ordering property, and nothing else
			// checks it. web_events has no dedup, so a backfill running while the view
			// is attached counts every page view in the overlap twice.
			const kinds = Arr.map(migration_0014_web_events.statements, (stmt) =>
				isBackfill(stmt)
					? "backfill"
					: Str.includes("CREATE MATERIALIZED VIEW")(String(stmt))
						? "create-view"
						: Str.includes("DROP VIEW")(String(stmt))
							? "drop-view"
							: Str.includes("TRUNCATE")(String(stmt))
								? "truncate"
								: "create-table",
			)
			expect.soft(kinds).toEqual(["drop-view", "create-table", "truncate", "backfill", "create-view"])

			// Restated as the invariant rather than the sequence, so a future insertion
			// between them still has to preserve it.
			expect.soft(kinds.indexOf("backfill")).toBeLessThan(kinds.indexOf("create-view"))
			expect.soft(kinds.indexOf("drop-view")).toBeLessThan(kinds.indexOf("truncate"))
			expect.soft(kinds.indexOf("truncate")).toBeLessThan(kinds.indexOf("backfill"))
		}
	})

	it("keeps the web_events backfill projection identical to its materialized view", () => {
		{
			// Two divergent copies of this SELECT would show up as a page-view count
			// that steps at the backfill boundary — on a table with no dedup, nothing
			// else would catch it.
			const mvBody = Option.getOrUndefined(
				Arr.findFirst(
					Arr.filter(migration_0014_web_events.statements, (s) => typeof s === "string"),
					(s) => Str.includes("CREATE MATERIALIZED VIEW")(s),
				),
			)
			expect.soft(mvBody).toContain(webEventsBackfill.select)
			expect.soft(webEventsBackfill.where).toBe("Type IN ('navigation', 'custom')")
			expect.soft(webEventsBackfill.from).toBe("session_events")
			expect.soft(webEventsBackfill.tsColumn).toBe("Timestamp")
			// Row-wise: no GROUP BY means no group can straddle a chunk boundary.
			expect.soft(webEventsBackfill.groupBy).toBeUndefined()
		}
		{
			// keeps the service_operations_minutely backfill aligned with its table and live MV
			// The rollout runs this backfill by hand; a drifted SELECT or column list steps the series.
			const statements = Arr.map(migration_0008_service_operations_minutely.statements, String)
			const table = Option.getOrElse(
				Arr.findFirst(statements, (s) => Str.includes("CREATE TABLE")(s)),
				() => "",
			)
			const tableColumns = Arr.map(
				Arr.fromIterable(Str.matchAll(/^\s+(\w+) [A-Z]/gm)(table)),
				(match) => match[1],
			)
			expect.soft(serviceOperationsMinutelyBackfill.columns).toEqual(tableColumns)
			const mvBody = Option.getOrUndefined(
				Arr.findFirst(statements, (s) => Str.includes("CREATE MATERIALIZED VIEW")(s)),
			)
			expect.soft(mvBody).toContain(serviceOperationsMinutelyBackfill.select)
		}
		{
			// adds session analytics columns with defaults so older SDK rows never quarantine
			const sql = Arr.join(migration_0011_session_analytics_columns.statements, "\n")

			expect.soft(sql).toContain("ADD COLUMN IF NOT EXISTS VisitorId String DEFAULT ''")
			expect.soft(sql).toContain("ADD COLUMN IF NOT EXISTS GroupId String DEFAULT ''")
			expect
				.soft(sql)
				.toContain("ADD COLUMN IF NOT EXISTS UserTraits Map(String, String) DEFAULT map()")
			expect
				.soft(sql)
				.toContain("ADD COLUMN IF NOT EXISTS ReferrerHost LowCardinality(String) DEFAULT ''")
			expect.soft(sql).toContain("ADD INDEX IF NOT EXISTS idx_type Type TYPE set(16)")

			// Every session_replays column add must carry a DEFAULT — Tinybird
			// quarantines rows omitting a non-defaulted column, which is exactly what
			// an older SDK sends. Nullable columns default to NULL implicitly.
			const columnAdds = Arr.filter(migration_0011_session_analytics_columns.statements, (s) =>
				Str.includes("ADD COLUMN")(s),
			)
			for (const statement of columnAdds) {
				expect
					.soft(Str.includes("DEFAULT")(statement) || Str.includes("Nullable(")(statement))
					.toBe(true)
			}

			// Gates direct ingest: the native INSERT names every column explicitly, so
			// a BYO cluster without them must not be routed direct writes. Read off the
			// typed array — the migration literal itself simply omits the field.
			expect
				.soft(
					Option.getOrUndefined(Arr.findFirst(migrations, (m) => m.version === 11))
						?.requiredForIngest,
				)
				.toBeUndefined()
		}
		{
			// orders 0009 so a re-apply converges instead of doubling the annual rollups
			// The targets are additive AggregatingMergeTrees retained a year: replaying
			// the backfills after a partial failure (chunk N fails, admin re-runs the
			// apply) would double every sum until TTL. DROP → TRUNCATE → backfill →
			// CREATE MV is the 0015 cutover shape, restated as invariants.
			const kinds = Arr.map(migration_0009_one_year_service_history.statements, (stmt) =>
				// Str.split returns a NonEmptyArray, so the head index is statically safe.
				isBackfill(stmt) ? `backfill:${stmt.target}` : Str.trim(Str.split(stmt, "\n")[0]),
			)
			const at = (needle: string) => {
				const index = indexWhere(kinds, (kind) => Str.startsWith(needle)(kind))
				expect.soft(index, needle).toBeGreaterThanOrEqual(0)
				return index
			}

			// Both live writers are detached before either target is truncated.
			expect
				.soft(at("DROP VIEW IF EXISTS service_overview_hourly_mv"))
				.toBeLessThan(at("TRUNCATE TABLE IF EXISTS service_overview_hourly"))
			expect
				.soft(at("DROP VIEW IF EXISTS service_operations_hourly_mv"))
				.toBeLessThan(at("TRUNCATE TABLE IF EXISTS service_operations_hourly"))
			// Each target is emptied before its backfill, and its view reattaches after.
			expect
				.soft(at("TRUNCATE TABLE IF EXISTS service_overview_hourly"))
				.toBeLessThan(at("backfill:service_overview_hourly"))
			expect
				.soft(at("backfill:service_overview_hourly"))
				.toBeLessThan(at("CREATE MATERIALIZED VIEW IF NOT EXISTS service_overview_hourly_mv"))
			expect
				.soft(at("TRUNCATE TABLE IF EXISTS service_operations_hourly"))
				.toBeLessThan(at("backfill:service_operations_hourly"))
			expect
				.soft(at("backfill:service_operations_hourly"))
				.toBeLessThan(at("CREATE MATERIALIZED VIEW IF NOT EXISTS service_operations_hourly_mv"))
		}
	})

	it("keeps every backfill convergent on re-apply: target emptied or rebuilt first", () => {
		// A migration is recorded only after every statement succeeds, so a failure
		// anywhere replays the WHOLE migration — including backfills that already
		// inserted. Every backfill target must therefore be emptied of the rows the
		// backfill writes earlier in the same migration: truncated, rebuilt from
		// scratch (DROP TABLE IF EXISTS <fresh> + rename swap), or scoped-deleted
		// for a dual-fed target (0021). An additive INSERT…SELECT into a surviving
		// table doubles on the rerun and nothing downstream can detect it.
		// identity_links and trace_index are exempt because a replay is a merge
		// no-op: their only aggregates are SimpleAggregateFunction(min/max) keyed by
		// the full sorting key, so re-inserted rows collapse to the values stored.
		// person_properties likewise: max/min plus argMaxIf/argMinIf by time, so a
		// replayed row ties with itself and changes nothing, and emptying it would
		// drop the property writes the views made from events and spans.
		// A backfill that skips every span its target already holds (0047) converges
		// without emptying a target that outlives its source.
		const mergeIdempotentTargets = new Set(["identity_links", "person_properties", "trace_index"])
		const skipsStored = (stmt: BackfillSpec) =>
			stmt.where !== undefined &&
			Str.includes(`(TraceId, SpanId) NOT IN (SELECT TraceId, SpanId FROM ${stmt.target})`)(stmt.where)
		for (const migration of migrations) {
			Arr.forEach(migration.statements, (stmt, index) => {
				if (!isBackfill(stmt) || mergeIdempotentTargets.has(stmt.target) || skipsStored(stmt)) return
				const before = Arr.filter(
					migration.statements.slice(0, index),
					(s): s is string => typeof s === "string",
				)
				const emptied = Arr.some(
					before,
					(s) =>
						Str.startsWith(`TRUNCATE TABLE IF EXISTS ${stmt.target}`)(s) ||
						Str.startsWith(`DROP TABLE IF EXISTS ${stmt.target}`)(s) ||
						Str.startsWith(`DELETE FROM ${stmt.target} `)(s),
				)
				expect.soft(emptied, `m${migration.version} backfill:${stmt.target}`).toBe(true)
			})
		}

		// renders backfills to positional-safe INSERT … (col, …) SELECT
		// No bare positional INSERT … SELECT (would silently drift on appended cols).
		expect
			.soft(renderedSql)
			.not.toMatch(
				/INSERT INTO `default`\.`(service_overview_spans|trace_list_mv|logs_aggregates_hourly__v4)` SELECT/,
			)
		expect
			.soft(renderedSql)
			.toContain("INSERT INTO `default`.`service_overview_spans` (OrgId, Timestamp, ServiceName,")
	})
})

describe("migration 0026 — ai_trace_index filter columns", () => {
	const statements = migration_0026_ai_trace_index_filter_columns.statements

	it("widens the index with idempotent ALTERs before recreating its view", () => {
		const alters = Arr.filter(statements, (stmt) =>
			Str.startsWith("ALTER TABLE ai_trace_index ADD COLUMN IF NOT EXISTS")(stmt),
		)
		expect(Arr.map(alters, (stmt) => Str.split(" ")(stmt)[8])).toEqual([
			"DeploymentEnv",
			"Model",
			"AgentName",
			"ToolName",
			"SpanId",
			"ParentSpanId",
			"Duration",
			"IsError",
			"IsLlmCall",
			"IsToolCall",
			"Tokens",
			"Cost",
		])
		// The facet dimensions are LowCardinality(String): never free text.
		for (const stmt of alters.slice(0, 4)) expect(stmt).toMatch(/ LowCardinality\(String\)$/)
		// The view's SELECT is frozen at creation, so the body change needs a drop
		// — and the drop must come after the ALTERs and before the CREATE, or the
		// recreated view maps a column its target does not yet have.
		const drop = statements.indexOf("DROP VIEW IF EXISTS ai_trace_index_mv")
		const create = indexWhere(statements, (stmt) => Str.startsWith("CREATE MATERIALIZED VIEW")(stmt))
		expect(drop).toBe(alters.length)
		expect(create).toBe(drop + 1)
		expect(statements).toHaveLength(alters.length + 2)
	})
})

describe("migration 0034: trace_facets_hourly", () => {
	it("backfills with the view detached, then attaches it, in the emitter's DDL", () => {
		const [drop, table, truncate, backfill, view, ...rest] = migration_0034_trace_facets_hourly.statements
		expect(rest).toEqual([])
		expect(drop).toBe("DROP VIEW IF EXISTS trace_facets_hourly_mv")
		expect(truncate).toBe("TRUNCATE TABLE IF EXISTS trace_facets_hourly")
		expect(backfill).toBe(traceFacetsHourlyBackfill)
		// 0045 moved its TTL onto the partition's day and 0077 added RetentionDays, so the table and
		// view are checked for what this one created.
		// 0034 predates per-row retention: its table has the fixed TTL and no RetentionDays column.
		expect(table).toContain("TTL Hour + INTERVAL 30 DAY")
		expect(table).not.toContain("RetentionDays")
		expect(view).toContain(
			"CREATE MATERIALIZED VIEW IF NOT EXISTS trace_facets_hourly_mv TO trace_facets_hourly",
		)
		expect(view).toContain("FROM trace_list_mv")
	})
})

describe("migration 0037: service_overview_spans records why a row is an entry point", () => {
	it("adds the columns before recreating the view that fills them", () => {
		const [addKind, addRoot, drop, create, ...rest] =
			migration_0037_service_overview_spans_span_kind.statements
		expect(rest).toEqual([])
		expect(addKind).toContain("ADD COLUMN IF NOT EXISTS SpanKind")
		expect(addRoot).toContain("ADD COLUMN IF NOT EXISTS IsRoot")
		expect(drop).toBe("DROP VIEW IF EXISTS service_overview_spans_mv")
		// Migration 0077 recreated the view again, so this one is checked for what it added.
		expect(create).toContain("CREATE MATERIALIZED VIEW IF NOT EXISTS service_overview_spans_mv TO")
		expect(create).toContain("SpanKind")
		expect(create).toContain("toUInt8(ParentSpanId = '') AS IsRoot")
	})
})

describe("migration 0077: span projections and product events carry their retention", () => {
	const statements = Arr.filter(migration_0077_retention_storage.statements, Predicate.isString)
	const creates = Arr.filter(statements, (stmt) => Str.startsWith("CREATE MATERIALIZED VIEW")(stmt))
	const viewName = (stmt: string) => Arr.getUnsafe(Str.split(" ")(stmt), 6)

	it("drops each view right before creating it as the schema ships it, the key tables' around their key change", () => {
		const viewNames = Arr.map(creates, viewName)
		const keyTableViews = ["trace_index_mv", "trace_facets_hourly_mv"]
		for (const name of viewNames) {
			const drop = statements.indexOf(`DROP VIEW IF EXISTS ${name}`)
			const create = indexWhere(statements, (stmt) =>
				Str.startsWith(`CREATE MATERIALIZED VIEW IF NOT EXISTS ${name} `)(stmt),
			)
			expect.soft(drop, name).toBeGreaterThanOrEqual(0)
			if (!keyTableViews.includes(name)) {
				expect.soft(create, name).toBe(drop + 1)
				continue
			}
			// No insert reaches the table while its key column has no DEFAULT, and the view is
			// dropped only once merges stopped, so a missing SYSTEM MERGES grant leaves it intact.
			const table = Str.replace(/_mv$/, "")(name)
			const between = statements.slice(drop + 1, create)
			expect.soft(statements[drop - 1], name).toBe(`SYSTEM STOP MERGES ${table}`)
			expect
				.soft(between, name)
				.toContain(`ALTER TABLE ${table} MODIFY COLUMN RetentionDays UInt16 DEFAULT 30`)
			expect.soft(between, name).toContain(`SYSTEM START MERGES ${table}`)
		}
		// Migration 0082 rebuilt trace_index_mv with two more columns and 0086 ai_trace_index_mv, so
		// the schema ships those.
		const rebuiltSince = ["trace_index_mv", "ai_trace_index_mv"]
		for (const create of Arr.filter(creates, (stmt) => !Arr.contains(rebuiltSince, viewName(stmt)))) {
			expect.soft(latestSnapshotStatements, viewName(create)).toContain(create)
		}

		// repairs stored 0s after merges restart and before the facet TTL reads RetentionDays
		const all = migration_0077_retention_storage.statements
		const at = (predicate: (stmt: (typeof all)[number]) => boolean) => indexWhere(all, predicate)
		for (const table of ["trace_index", "trace_facets_hourly"]) {
			const repair = at(
				(stmt) =>
					Predicate.hasProperty(stmt, "kind") &&
					stmt.kind === "repair-zero-key-column" &&
					stmt.table === table,
			)
			expect.soft(repair, table).toBe(at((stmt) => stmt === `SYSTEM START MERGES ${table}`) + 1)
		}
		const facetRepair = at(
			(stmt) =>
				Predicate.hasProperty(stmt, "kind") &&
				stmt.kind === "repair-zero-key-column" &&
				stmt.table === "trace_facets_hourly",
		)
		expect
			.soft(facetRepair)
			.toBeLessThan(
				at(
					(stmt) =>
						Predicate.isString(stmt) && Str.includes("trace_facets_hourly MODIFY TTL")(stmt),
				),
			)

		// copies each span's RetentionDays, and the events period into product_events
		for (const create of creates) {
			const fromTraces = Str.includes("FROM traces")(create)
			const fromTraceList = Str.includes("FROM trace_list_mv")(create)
			const intoEvents = Str.includes(" TO product_events AS")(create)
			expect
				.soft(create, viewName(create))
				.toMatch(
					intoEvents
						? /EventsRetentionDays AS RetentionDays/
						: /\bRetentionDays\n\s+FROM trace(s|_list_mv)\n/,
				)
			expect.soft(fromTraces || fromTraceList || intoEvents, viewName(create)).toBe(true)
		}
		expect.soft(migration_0077_retention_storage.requiredForIngest).toBe(false)

		// fails the apply when a statement fails, so a dropped view is never left missing
		expect.soft(migrationFailureIsSkippable(migration_0077_retention_storage)).toBe(false)
		expect.soft(migrationFailureIsSkippable(migration_0068_service_usage_profiles)).toBe(true)

		// adds trace_index's column to its sorting key, then its default, as the schema ships it
		const traceIndexAlters = Arr.filter(
			statements,
			(stmt) =>
				Str.startsWith("ALTER TABLE trace_index ")(stmt) || Str.endsWith(" MERGES trace_index")(stmt),
		)
		expect
			.soft(traceIndexAlters)
			.toEqual([
				"SYSTEM STOP MERGES trace_index",
				"ALTER TABLE trace_index ADD COLUMN IF NOT EXISTS RetentionDays UInt16, MODIFY ORDER BY (OrgId, TraceId, ServiceName, Bucket, RetentionDays)",
				"ALTER TABLE trace_index MODIFY COLUMN RetentionDays UInt16 DEFAULT 30",
				"SYSTEM START MERGES trace_index",
			])
		const createTraceIndex = Arr.findFirst(latestSnapshotStatements, (stmt) =>
			Str.includes("CREATE TABLE IF NOT EXISTS trace_index ")(stmt),
		)
		expect
			.soft(Option.getOrThrow(createTraceIndex))
			.toContain("ORDER BY (OrgId, TraceId, ServiceName, Bucket, RetentionDays)")
	})
})

describe("migration 0082: trace_index counts spans and marks a root, span_links locates links", () => {
	const statements = migration_0082_trace_index_span_count_and_links.statements
	const snapshot = (needle: string) =>
		Option.getOrUndefined(Arr.findFirst(latestSnapshotStatements, (stmt) => Str.includes(needle)(stmt)))

	it("adds the columns before rebuilding the view that fills them, as the schema ships it", () => {
		expect
			.soft(statements.slice(0, 5))
			.toEqual([
				"ALTER TABLE trace_index ADD COLUMN IF NOT EXISTS SpanCount SimpleAggregateFunction(sum, UInt64)",
				"ALTER TABLE trace_index ADD COLUMN IF NOT EXISTS HasRoot SimpleAggregateFunction(max, UInt8)",
				"ALTER TABLE trace_index ADD COLUMN IF NOT EXISTS AllSpansCounted SimpleAggregateFunction(min, UInt8)",
				"DROP VIEW IF EXISTS trace_index_mv",
				snapshot("trace_index_mv TO trace_index AS"),
			])
		expect.soft(statements[4]).toContain("count() AS SpanCount")
		expect.soft(statements[4]).toContain("max(ParentSpanId = '') AS HasRoot")
		// Every new row says its spans were counted; a row from before reads the column's 0.
		expect.soft(statements[4]).toContain("toUInt8(1) AS AllSpansCounted")
		// The locator every trace-id read seeks through is never emptied to refill it.
		expect.soft(Arr.some(statements, (stmt) => /TRUNCATE|INSERT INTO/.test(stmt))).toBe(false)

		// creates span_links with its whole-part TTL setting, then its view, outside the ingest gate
		expect
			.soft(statements.slice(5))
			.toEqual([
				"DROP VIEW IF EXISTS span_links_mv",
				snapshot("CREATE TABLE IF NOT EXISTS span_links "),
				"ALTER TABLE span_links MODIFY SETTING ttl_only_drop_parts = 1",
				snapshot("span_links_mv TO span_links AS"),
			])
		expect.soft(statements[6]).toContain("ORDER BY (OrgId, LinkedTraceId, LinkedSpanId, Timestamp)")
		// Bounded fan-out, and uneven link arrays cannot fail the insert into traces.
		expect
			.soft(statements[8])
			.toContain(
				"arraySlice(arrayZip(LinksTraceId, arrayResize(LinksSpanId, length(LinksTraceId))), 1, 128)",
			)
		expect.soft(migration_0082_trace_index_span_count_and_links.requiredForIngest).toBe(false)
	})
})

describe("a migration that drops a view feeding an older table", () => {
	// The rule dates from 0077; the earlier migrations that predate it are applied history.
	const FIRST_ENFORCED_VERSION = 77
	const named = (pattern: RegExp) => (stmt: string) => Option.fromNullishOr(pattern.exec(stmt)?.[1])
	/** The views `migration` drops whose target table it does not create: they fed it before. */
	const droppedFeeders = (migration: (typeof migrations)[number]): ReadonlyArray<string> => {
		const sql = Arr.filter(migration.statements, Predicate.isString)
		const created = Arr.getSomes(Arr.map(sql, named(/^CREATE TABLE (?:IF NOT EXISTS )?(\w+)/)))
		const targetOf = (view: string) =>
			Arr.findFirst(
				sql,
				named(new RegExp(`^CREATE MATERIALIZED VIEW (?:IF NOT EXISTS )?${view} TO (\\w+)`)),
			)
		return Arr.filter(
			Arr.getSomes(Arr.map(sql, named(/^DROP VIEW (?:IF EXISTS )?(\w+)/))),
			(view) => !Option.exists(targetOf(view), (table) => created.includes(table)),
		)
	}

	it("fails the apply on a failed statement, so the view is never left missing", () => {
		const enforced = Arr.filter(migrations, (migration) => migration.version >= FIRST_ENFORCED_VERSION)
		const dropping = Arr.filter(enforced, (migration) => droppedFeeders(migration).length > 0)
		// 0077 and 0082 both rebuild trace_index_mv; with none found the patterns stopped matching.
		expect
			.soft(Arr.map(dropping, (migration) => migration.version))
			.toEqual(expect.arrayContaining([77, 80]))
		const skippable = Arr.filter(dropping, migrationFailureIsSkippable)
		expect
			.soft(
				Arr.map(
					skippable,
					(migration) =>
						`migration ${migration.version} drops ${Arr.join(droppedFeeders(migration), ", ")}: set failureIsFatal`,
				),
			)
			.toEqual([])

		// leaves a migration that only creates a table and its views skippable
		expect
			.soft(droppedFeeders(migration_0082_trace_index_span_count_and_links))
			.toEqual(["trace_index_mv"])
		expect.soft(migrationFailureIsSkippable(migration_0068_service_usage_profiles)).toBe(true)
	})
})

describe("withoutSupersededViews", () => {
	const at = (version: number) =>
		Option.getOrThrow(Arr.findFirst(migrations, (migration) => migration.version === version))
	const upTo = (version: number) =>
		new Set(
			Arr.map(
				Arr.filter(migrations, (m) => m.version <= version),
				(m) => m.version,
			),
		)

	it("keeps a late retry from putting an old or replaced error view back", () => {
		const applied = upTo(92)
		applied.delete(73)
		expect(withoutSupersededViews(at(73), applied).statements).toEqual([])
		applied.delete(87)
		expect(withoutSupersededViews(at(87), applied).statements).toEqual([])

		// changes nothing on the way up, where no newer migration has run
		expect(withoutSupersededViews(at(73), upTo(72)).statements).toEqual(at(73).statements)
		expect(withoutSupersededViews(at(92), upTo(91)).statements).toEqual(at(92).statements)
	})

	it("keeps a retried migration's columns, and all of one that swaps a table or must succeed", () => {
		const kept = withoutSupersededViews(at(57), upTo(92)).statements
		expect(kept).toEqual(Arr.take(at(57).statements, 3))
		for (const version of [21, 77, 91])
			expect(withoutSupersededViews(at(version), upTo(92))).toBe(at(version))
	})

	it("names as replacements exactly what 0092 creates", () => {
		const created = Arr.filter(
			Arr.filter(at(92).statements, Predicate.isString),
			Str.startsWith("CREATE"),
		)
		const names = Rec.keys(replacementViews)
		expect(created).toHaveLength(names.length)
		expect(Arr.every(created, (sql) => Arr.some(names, (name) => Str.includes(name)(sql)))).toBe(true)
	})
})

describe("migration 0038: legacy db.system spans stay off the external edges", () => {
	it("recreates the view excluding on the db.system.name -> db.system coalesce", () => {
		const [drop, create, ...rest] = migration_0038_external_edges_legacy_db_system.statements
		expect(rest).toEqual([])
		expect(drop).toBe("DROP VIEW IF EXISTS service_external_edges_hourly_mv")
		// Frozen v38 DDL: migration 0083 recreates the view as the schema ships it today.
		expect(create).toContain("CREATE MATERIALIZED VIEW IF NOT EXISTS service_external_edges_hourly_mv TO")
		expect(create).toContain(
			"AND coalesce(nullIf(SpanAttributes['db.system.name'], ''), SpanAttributes['db.system']) = ''",
		)
	})
})

describe("migration 0083: dependency edge targets", () => {
	it("drops each edge view right before recreating it as the schema ships it, outside the ingest gate", () => {
		const views = [
			"service_map_db_edges_hourly_mv",
			"service_map_db_edges_minutely_mv",
			"service_map_db_query_shapes_hourly_mv",
			"service_external_edges_hourly_mv",
		]
		expect(migration_0083_dependency_edge_targets.statements).toEqual(
			Arr.flatMap(views, (view) => [
				`DROP VIEW IF EXISTS ${view}`,
				Option.getOrThrow(
					Arr.findFirst(
						latestSnapshotStatements,
						Str.startsWith(`CREATE MATERIALIZED VIEW IF NOT EXISTS ${view} TO `),
					),
				),
			]),
		)
		expect(migration_0083_dependency_edge_targets.requiredForIngest).toBe(false)
		// A view is dropped before it is recreated: a failure must not be skipped.
		expect(migrationFailureIsSkippable(migration_0083_dependency_edge_targets)).toBe(false)
	})
})

describe("migration 0068: service_usage counts profile rows", () => {
	it("adds the columns, then recreates every service_usage view from the snapshot, outside the ingest gate", () => {
		const statements = migration_0068_service_usage_profiles.statements
		const serviceUsageViews = Arr.filter(latestSnapshotStatements, (stmt) =>
			Str.includes(" TO service_usage AS")(stmt),
		)
		expect(statements.slice(0, 2)).toEqual([
			"ALTER TABLE service_usage ADD COLUMN IF NOT EXISTS ProfileRowCount UInt64 DEFAULT 0",
			"ALTER TABLE service_usage ADD COLUMN IF NOT EXISTS ProfileSizeBytes UInt64 DEFAULT 0",
		])
		const drops = Arr.filter(statements, (stmt) => Str.startsWith("DROP VIEW")(stmt))
		const creates = Arr.filter(statements, (stmt) => Str.startsWith("CREATE MATERIALIZED VIEW")(stmt))
		// Every view writing service_usage must emit the new columns, so all of them are replaced.
		expect(drops).toHaveLength(serviceUsageViews.length)
		expect([...creates].sort()).toEqual([...serviceUsageViews].sort())
		expect(statements).toEqual([...statements.slice(0, 2), ...drops, ...creates])
		for (const view of creates) expect(view).toContain("AS ProfileRowCount")
		expect(migration_0068_service_usage_profiles.requiredForIngest).toBe(false)
	})
})

describe("migration 0084: catalog temporality, metric_resources and the discovery views", () => {
	const statements = migration_0084_metric_catalog_key_rollups.statements
	const viewName = (stmt: string) => Arr.getUnsafe(Str.split(" ")(stmt), 6)
	const creates = Arr.filter(statements, (stmt) => Str.startsWith("CREATE MATERIALIZED VIEW")(stmt))

	it("adds the column, then recreates every metric_catalog view from the snapshot, outside the ingest gate", () => {
		expect
			.soft(statements[0])
			.toBe(
				"ALTER TABLE metric_catalog ADD COLUMN IF NOT EXISTS Temporalities SimpleAggregateFunction(groupBitOr, UInt8)",
			)
		const catalogViews = Arr.filter(latestSnapshotStatements, (stmt) =>
			Str.includes(" TO metric_catalog AS")(stmt),
		)
		const recreated = Arr.filter(creates, (stmt) => Str.includes(" TO metric_catalog AS")(stmt))
		// Every view writing metric_catalog must emit the new column, so all of them are replaced.
		expect.soft([...recreated].sort()).toEqual([...catalogViews].sort())
		for (const view of recreated) expect.soft(view).toContain("AS Temporalities")
		expect.soft(migration_0084_metric_catalog_key_rollups.requiredForIngest).toBe(false)

		// Each statement is a durable step: a stall between a drop and its create leaves that view
		// missing, and points ingested meanwhile never reach its target.
		// recreates each view in the step right after its drop, and fails the apply when a step fails
		const dropped = Arr.flatMap(statements, (stmt, index) =>
			Str.startsWith("DROP VIEW IF EXISTS ")(stmt)
				? [{ view: Str.replace("DROP VIEW IF EXISTS ", "")(stmt), next: statements[index + 1] ?? "" }]
				: [],
		)
		expect.soft(dropped).toHaveLength(18)
		for (const { view, next } of dropped) {
			expect.soft(next, view).toMatch(new RegExp(`^CREATE MATERIALIZED VIEW IF NOT EXISTS ${view} TO `))
		}
		expect.soft(migrationFailureIsSkippable(migration_0084_metric_catalog_key_rollups)).toBe(false)

		// drops each view it creates first, and creates metric_resources before the views that read or write it
		const drops = Arr.map(
			Arr.filter(statements, (stmt) => Str.startsWith("DROP VIEW IF EXISTS ")(stmt)),
			(stmt) => Str.replace("DROP VIEW IF EXISTS ", "")(stmt),
		)
		expect.soft([...drops].sort()).toEqual(Arr.map(creates, viewName).sort())
		const table = indexWhere(statements, (stmt) =>
			Str.startsWith("CREATE TABLE IF NOT EXISTS metric_resources (")(stmt),
		)
		expect
			.soft(statements[table + 1])
			.toBe("ALTER TABLE metric_resources MODIFY SETTING ttl_only_drop_parts = 1")
		const touching = Arr.filter(
			Arr.map(statements, (stmt, index) => ({ stmt, index })),
			({ stmt }) =>
				Str.startsWith("CREATE MATERIALIZED VIEW")(stmt) && Str.includes("metric_resources")(stmt),
		)
		// Four views write it and two fold it into the attribute rollups.
		expect.soft(touching).toHaveLength(6)
		for (const { index } of touching) expect.soft(index).toBeGreaterThan(table)

		// creates every view as the schema ships it, and backfills nothing
		for (const view of creates) expect.soft(latestSnapshotStatements).toContain(view)
		expect.soft(Arr.filter(statements, isBackfill)).toEqual([])
		// The sum label views are unchanged, so they are left alone.
		expect.soft(Arr.map(creates, viewName)).not.toContain("metric_attribute_keys_mv")
	})
})

describe("migration 0085: span and log fidelity columns", () => {
	const statements = migration_0085_span_log_fidelity.statements
	const ADD_COLUMN = /^ALTER TABLE (traces|logs) ADD COLUMN IF NOT EXISTS (\w+) (.+)$/
	const added = Arr.map(statements, (stmt) => {
		const [, table = "", column = "", definition = ""] = ADD_COLUMN.exec(stmt) ?? []
		return { table, column, definition }
	})
	const createTable = (table: string) =>
		Option.getOrElse(
			Arr.findFirst(latestSnapshotStatements, Str.startsWith(`CREATE TABLE IF NOT EXISTS ${table} (`)),
			() => "",
		)

	it("only adds columns to traces and logs: no rewrite, key, view or TTL change", () => {
		expect
			.soft(Arr.map(added, ({ table, column }) => `${table}.${column}`))
			.toEqual([
				"traces.Flags",
				"traces.DroppedAttributesCount",
				"traces.DroppedEventsCount",
				"traces.DroppedLinksCount",
				"logs.ObservedTimestamp",
				"logs.EventName",
				"logs.DroppedAttributesCount",
			])
		expect.soft(Arr.filter(statements, isBackfill)).toEqual([])
		expect
			.soft(Arr.some(statements, (stmt) => /MATERIALIZE|MODIFY|DROP|CREATE|UPDATE/.test(stmt)))
			.toBe(false)

		// adds each column as the schema ships it, outside the sorting key
		for (const { table, column, definition } of added) {
			const ddl = createTable(table)
			expect.soft(ddl, `${table}.${column}`).toContain(`    ${column} ${definition},\n`)
			const sortingKey = firstGroup(/\nORDER BY \(([^\n]+)\)/)(ddl) ?? ""
			expect.soft(sortingKey, table).not.toBe("")
			expect.soft(sortingKey, `${table}.${column}`).not.toMatch(new RegExp(`\\b${column}\\b`))
		}

		// reads a row from before as unknown: NULL, or the name its attribute holds, never 0
		for (const { column, definition } of added) {
			if (column === "EventName") {
				expect.soft(definition).toBe("LowCardinality(String) DEFAULT LogAttributes['event.name']")
			} else {
				expect.soft(definition, column).toMatch(/^Nullable\((UInt32|DateTime64\(9\))\)$/)
			}
		}

		// stays outside the ingest gate: the gateway's self-managed insert names none of the columns
		expect.soft(migration_0085_span_log_fidelity.requiredForIngest).toBe(false)
		// `EventName` has no JSON path: ClickHouse computes it on every insert.
		const written = Arr.filter(added, ({ column }) => column !== "EventName")
		for (const { table, column } of written) {
			expect.soft(gatewaySelfManagedOmittedColumns(table).has(column), `${table}.${column}`).toBe(true)
		}

		// needs no view change: no materialized view selects every column of its source
		const views = Arr.filter(latestSnapshotStatements, Str.startsWith("CREATE MATERIALIZED VIEW"))
		expect.soft(views.length).toBeGreaterThan(0)
		for (const view of views) expect.soft(view).not.toMatch(/(SELECT|,)\s*(\w+\.)?\*\s*(,|FROM|EXCEPT)/)
	})
})

describe("migration 0045: TTL eviction drops whole parts", () => {
	const tables = Arr.flatMap(latestSnapshotStatements, (stmt) => {
		const name = firstGroup(/^CREATE TABLE IF NOT EXISTS (\w+) \(/)(stmt)
		const partition = firstGroup(/\nPARTITION BY (.+)/)(stmt)
		const ttl = firstGroup(/\nTTL (.+)/)(stmt)
		return name === undefined || ttl === undefined ? [] : [{ name, partition, ttl }]
	})
	const datePartitioned = Arr.filter(
		tables,
		(table) => table.partition !== undefined && table.partition !== "tuple()",
	)
	const statements = Arr.flatMap(migrations, (migration) =>
		Arr.filter(migration.statements, (stmt): stmt is string => typeof stmt === "string"),
	)

	it("keys each date-partitioned TTL off the day of its partition column", () => {
		const misaligned = Arr.map(
			Arr.filter(datePartitioned, ({ partition, ttl }) => {
				const column = Option.getOrUndefined(
					Option.map(Option.fromUndefinedOr(partition), (partition) =>
						firstGroup(/^to(?:Date|YYYYMM)\((\w+)\)$/)(partition),
					),
				)
				return (
					column === undefined ||
					!(
						Str.startsWith(`toDate(${column}) + INTERVAL `)(ttl) ||
						Str.startsWith(`toDate(${column}) + toIntervalDay(`)(ttl)
					)
				)
			}),
			({ name }) => name,
		)
		expect.soft(misaligned).toEqual([])

		// sets ttl_only_drop_parts on every date-partitioned table, and only on those
		const withSetting = Arr.flatMap(statements, (stmt) =>
			Arr.fromNullishOr(firstGroup(/^ALTER TABLE (\w+) MODIFY SETTING ttl_only_drop_parts = 1$/)(stmt)),
		)
		expect.soft([...withSetting].sort()).toEqual(Arr.map(datePartitioned, ({ name }) => name).sort())

		// sets the setting before it moves any TTL
		const kinds = Arr.map(migration_0045_ttl_only_drop_parts.statements, (stmt) =>
			Str.includes("MODIFY SETTING")(stmt) ? "setting" : "ttl",
		)
		expect.soft(kinds.indexOf("ttl")).toBe(kinds.lastIndexOf("setting") + 1)
	})
})

describe("migration 0086: provider and operation on ai_trace_index", () => {
	const statements = migration_0086_ai_trace_index_provider_operation.statements

	it("adds the two columns in place, then recreates the view that fills them", () => {
		const [addProvider, addOperation, drop, create, ...rest] = statements
		expect.soft(rest).toEqual([])
		expect
			.soft(addProvider)
			.toBe("ALTER TABLE ai_trace_index ADD COLUMN IF NOT EXISTS Provider LowCardinality(String)")
		expect
			.soft(addOperation)
			.toBe("ALTER TABLE ai_trace_index ADD COLUMN IF NOT EXISTS Operation LowCardinality(String)")
		expect.soft(drop).toBe("DROP VIEW IF EXISTS ai_trace_index_mv")
		expect
			.soft(create)
			.toMatch(/^CREATE MATERIALIZED VIEW IF NOT EXISTS ai_trace_index_mv TO ai_trace_index AS/)
		// No backfill: rows from before read '' and the raw table is never replayed.
		expect.soft(Arr.filter(statements, isBackfill)).toEqual([])
		expect
			.soft(Arr.some(statements, (stmt) => /\bMATERIALIZE\b|MODIFY|\bUPDATE\b|TRUNCATE/.test(stmt)))
			.toBe(false)

		// recreates the view as the schema ships it, so a fresh cluster and a migrated one agree
		const shipped = Option.getOrElse(
			Arr.findFirst(
				latestSnapshotStatements,
				Str.startsWith("CREATE MATERIALIZED VIEW IF NOT EXISTS ai_trace_index_mv "),
			),
			() => "",
		)
		expect.soft(shipped).not.toBe("")
		expect.soft(statements[3]).toBe(shipped)
		expect.soft(shipped).toContain("AS Provider")
		expect.soft(shipped).toContain("SpanAttributes['gen_ai.operation.name'] AS Operation")
		// The provider reads the current key first and an old `gen_ai.system` value under its new name.
		expect.soft(shipped).toContain("SpanAttributes['gen_ai.provider.name'] != ''")
		expect.soft(shipped).toContain("'vertex_ai'")
		expect.soft(shipped).toContain("'gcp.vertex_ai'")

		// ships the columns outside the sorting key, and fails loudly: a dropped view must come back
		const table = Option.getOrElse(
			Arr.findFirst(
				latestSnapshotStatements,
				Str.startsWith("CREATE TABLE IF NOT EXISTS ai_trace_index ("),
			),
			() => "",
		)
		expect.soft(table).toContain("    Provider LowCardinality(String)")
		expect.soft(table).toContain("    Operation LowCardinality(String)")
		const sortingKey = firstGroup(/\nORDER BY \(([^\n]+)\)/)(table) ?? ""
		expect.soft(sortingKey).not.toBe("")
		expect.soft(sortingKey).not.toMatch(/\b(Provider|Operation)\b/)
		expect.soft(migration_0086_ai_trace_index_provider_operation.failureIsFatal).toBe(true)
		expect.soft(migration_0086_ai_trace_index_provider_operation.requiredForIngest).toBe(false)
	})
})

describe.each([
	{ migration: migration_0088_traces_deployment_env, table: "traces" },
	{ migration: migration_0089_logs_deployment_env, table: "logs" },
])("migration $migration.version: the deployment environment on $table", ({ migration, table }) => {
	it("only adds the column the schema ships, computed so older rows read it too", () => {
		const [statement, ...rest] = migration.statements
		expect(rest).toEqual([])
		const definition = Str.replace(`ALTER TABLE ${table} ADD COLUMN IF NOT EXISTS `, "")(statement)
		expect(definition).toBe(`DeploymentEnv LowCardinality(String) DEFAULT ${DEPLOYMENT_ENV_SQL}`)
		const shipped = Arr.findFirst(
			latestSnapshotStatements,
			Str.startsWith(`CREATE TABLE IF NOT EXISTS ${table} (`),
		)
		expect(Option.getOrElse(shipped, () => "")).toContain(`    ${definition}`)
		expect(migration.requiredForIngest).toBe(false)
	})
})
