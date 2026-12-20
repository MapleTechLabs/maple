import * as PgliteClient from "@effect/sql-pglite/PgliteClient"
import { PGlite } from "@electric-sql/pglite"
import * as Migrate from "@maple-dev/effect-orm/migrate"
import { Effect, Layer, Array as Arr, Order } from "effect"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { migrateBundled } from "./migrate"
import {
	DB_ACCESS_ROLES,
	type DbAccess,
	INGEST_GATEWAY_GRANTS,
	INGEST_GATEWAY_ROLE,
	INTERNAL_STATS_COLUMNS,
	INTERNAL_STATS_ROLE,
	INTERNAL_STATS_TABLE_NAMES,
	ingestRoleMembershipSql,
	internalStatsRoleMembershipSql,
} from "./roles"

// The real schema, migrated as the owner; each check runs as a login holding only the given roles.
const pg = new PGlite()

beforeAll(async () => {
	await Effect.runPromise(
		migrateBundled.pipe(
			Effect.provide(
				Migrate.layerSqlClient().pipe(Layer.provide(PgliteClient.layer({ liveClient: pg }))),
			),
		),
	)
	await pg.exec(`CREATE ROLE login_read NOLOGIN IN ROLE ${Arr.join(DB_ACCESS_ROLES.read, ", ")}`)
	await pg.exec(`CREATE ROLE login_readwrite NOLOGIN IN ROLE ${Arr.join(DB_ACCESS_ROLES.readWrite, ", ")}`)
	// The previous grant, kept as the control the checks below must tell apart.
	await pg.exec("CREATE ROLE login_owner NOLOGIN IN ROLE postgres")
	// The gateway's login: no built-in role, then the deploy's membership grant.
	await pg.exec("CREATE ROLE login_ingest NOLOGIN")
	await pg.exec(ingestRoleMembershipSql("login_ingest"))
	// The internal dashboard collector's login, the same way.
	await pg.exec("CREATE ROLE login_internal NOLOGIN")
	await pg.exec(internalStatsRoleMembershipSql("login_internal"))
}, 120_000)

afterAll(() => pg.close())

const loginFor = { read: "login_read", readWrite: "login_readwrite" } satisfies Record<DbAccess, string>

/**
 * Runs one statement as `role` and rolls back. "denied" is a privilege refusal; "ok" includes
 * an error raised after the privilege check passed (a dependent object blocking a DROP).
 */
const runAs = async (role: string, statement: string): Promise<"ok" | "denied"> => {
	await pg.exec(`BEGIN; SET LOCAL ROLE ${role}`)
	const error = await pg.exec(statement).then(
		() => undefined,
		(cause: unknown) => (cause instanceof Error ? cause.message : String(cause)),
	)
	await pg.exec("ROLLBACK")
	if (error === undefined || /depend on it/.test(error)) return "ok"
	if (/permission denied|must be owner/.test(error)) return "denied"
	return expect.unreachable(error)
}

const reads = ["SELECT count(*) FROM sources", "SELECT count(*) FROM org_ingest_keys"]
const writes = [
	"INSERT INTO sources SELECT * FROM sources WHERE false",
	"UPDATE sources SET last_used_at = now() WHERE id = 'missing'",
	"DELETE FROM api_keys WHERE id = 'missing'",
	"SELECT nextval('scrape_target_checks_id_seq')",
]
const ddl = [
	"CREATE TABLE public.injected (id int)",
	"DROP TABLE sources",
	"ALTER TABLE sources ADD COLUMN injected int",
	"TRUNCATE sources",
	"CREATE ROLE injected",
]

it("runtime database roles", async () => {
	// allows reads under the read-only login
	for (const statement of reads) {
		expect(await runAs(loginFor.read, statement), statement).toBe("ok")
	}

	// denies writes under the read-only login
	for (const statement of writes) {
		expect(await runAs(loginFor.read, statement), statement).toBe("denied")
	}

	// allows reads and writes under the read-write login
	for (const statement of [...reads, ...writes]) {
		expect(await runAs(loginFor.readWrite, statement), statement).toBe("ok")
	}

	// denies DDL under the read-write login
	for (const statement of ddl) {
		expect(await runAs(loginFor.readWrite, statement), statement).toBe("denied")
	}

	// covers a table a later migration creates, with no extra grant
	await pg.exec("CREATE TABLE public.later_migration (id int)")
	expect(await runAs(loginFor.readWrite, "INSERT INTO later_migration VALUES (1)")).toBe("ok")
	expect(await runAs(loginFor.read, "SELECT * FROM later_migration")).toBe("ok")

	// allows owner operations under the former login
	for (const statement of ddl.slice(0, 3)) {
		expect(await runAs("login_owner", statement), statement).toBe("ok")
	}
})

// The statement shapes PostgresKeyStore (apps/ingest/src/main.rs) runs, one per query it issues.
// The gateway's VISIT_WINDOW_MS: the SDK's 30 idle minutes plus its 2-minute touch throttle.
const claimVisit = (visitor: string, token: string) =>
	`INSERT INTO cookieless_visits AS v (org_id, visitor_id, visit_token, last_seen_at) VALUES ('o', '${visitor}', '${token}', now()) ON CONFLICT (org_id, visitor_id) DO UPDATE SET visit_token = CASE WHEN v.last_seen_at < now() - 1920000::bigint * interval '1 millisecond' THEN EXCLUDED.visit_token ELSE v.visit_token END, last_seen_at = now() RETURNING visit_token = '${token}' AS new_visit`

const gatewayStatements = [
	"SELECT k.org_id, s.sync_status, ds.id, ds.retention_days::text, rp.retention_days::text FROM org_ingest_keys k LEFT JOIN org_clickhouse_settings s ON s.org_id = k.org_id LEFT JOIN sources ds ON ds.org_id = k.org_id AND ds.kind = 'default' LEFT JOIN org_retention_policies rp ON rp.org_id = k.org_id WHERE k.private_key_hash = 'x' LIMIT 1",
	"SELECT k.id, k.allowed_signals, s.sync_status, k.retention_days::text, rp.retention_days::text FROM sources k LEFT JOIN org_clickhouse_settings s ON s.org_id = k.org_id LEFT JOIN org_retention_policies rp ON rp.org_id = k.org_id WHERE k.key_hash = 'x' LIMIT 1",
	"SELECT id, retention_days::text FROM sources WHERE org_id = 'o' AND id = ANY(ARRAY['x']) AND kind = 'integration'",
	"SELECT c.org_id, src.id, src.retention_days::text, rp.retention_days::text FROM cloudflare_logpush_connectors c LEFT JOIN org_clickhouse_settings s ON s.org_id = c.org_id LEFT JOIN sources src ON src.id = c.source_id AND src.org_id = c.org_id LEFT JOIN org_retention_policies rp ON rp.org_id = c.org_id WHERE c.id = 'x' LIMIT 1",
	"SELECT c.org_id, c.project_id, src.retention_days::text, rp.retention_days::text FROM gcp_connectors c LEFT JOIN org_clickhouse_settings s ON s.org_id = c.org_id LEFT JOIN sources src ON src.id = c.source_id AND src.org_id = c.org_id LEFT JOIN org_retention_policies rp ON rp.org_id = c.org_id WHERE c.id = 'x' LIMIT 1",
	"SELECT c.org_id, src.retention_days::text, rp.retention_days::text FROM aws_connections c LEFT JOIN org_clickhouse_settings s ON s.org_id = c.org_id LEFT JOIN sources src ON src.id = c.source_id AND src.org_id = c.org_id LEFT JOIN org_retention_policies rp ON rp.org_id = c.org_id WHERE c.id = 'x' LIMIT 1",
	"SELECT trace_sample_ratio FROM org_ingest_sampling_policies WHERE org_id = 'x' LIMIT 1",
	"SELECT source_key, target_key FROM org_ingest_attribute_mappings WHERE org_id = 'x' AND enabled = true",
	"SELECT project_id, name FROM vercel_projects WHERE org_id = 'x'",
	"SELECT r.id, s.hash_salt FROM org_ingest_rules r LEFT JOIN org_ingest_rule_settings s ON s.org_id = r.org_id WHERE r.org_id = 'x'",
	"SELECT ch_url, ch_password_ciphertext FROM org_clickhouse_settings WHERE org_id = 'x' LIMIT 1",
	"SELECT billing_org_id FROM org_billing_links WHERE org_id = 'x'",
	"UPDATE sources SET last_used_at = now() WHERE id = 'x'",
	"UPDATE sources SET last_rejected_at = now(), last_rejection = 'x' WHERE id = 'x'",
	"UPDATE cloudflare_logpush_connectors SET last_received_at = now(), last_error = NULL, updated_at = now() WHERE id = 'x'",
	"UPDATE gcp_connectors SET last_received_at = now(), last_error = NULL, updated_at = now() WHERE id = 'x'",
	"UPDATE gcp_connectors SET last_error = 'x', updated_at = now() WHERE id = 'x'",
	"UPDATE gcp_connectors SET applied_logs_enabled = COALESCE(true, applied_logs_enabled), applied_metrics_enabled = COALESCE(false, applied_metrics_enabled), setup_reported_at = now(), last_error = CASE WHEN true THEN NULL ELSE last_error END, updated_at = now() WHERE id = 'x'",
	"UPDATE aws_connections SET stream_last_received_at = now(), stream_last_error = NULL WHERE id = 'x'",
	"UPDATE aws_connections SET stream_last_error = 'x' WHERE id = 'x'",
	"INSERT INTO org_ingest_rule_stats (org_id, rule_id, bucket, signal, matched, dropped, dropped_bytes, redacted_values) VALUES ('o', 'r', now(), 'traces', 1, 0, 0, 0) ON CONFLICT (org_id, rule_id, bucket, signal) DO UPDATE SET matched = org_ingest_rule_stats.matched + EXCLUDED.matched",
	"INSERT INTO ingest_storage_ledger (org_id, signal, day, retention_days, bytes) VALUES ('o', 'logs', now(), 30, 10) ON CONFLICT (org_id, signal, day, retention_days) DO UPDATE SET bytes = ingest_storage_ledger.bytes + EXCLUDED.bytes",
	"WITH inserted AS (INSERT INTO cookieless_salts (day, salt) VALUES ('2026-11-22', 'c2FsdA==') ON CONFLICT (day) DO NOTHING RETURNING salt) SELECT salt FROM inserted UNION ALL SELECT salt FROM cookieless_salts WHERE day = '2026-11-22' LIMIT 1",
	"DELETE FROM cookieless_salts WHERE day < '2026-11-21'",
	"DELETE FROM cookieless_visits WHERE last_seen_at < now() - interval '1 day'",
	claimVisit("v", "t"),
	"UPDATE cookieless_visits SET last_seen_at = now() WHERE org_id = 'o' AND visitor_id = 'v' AND last_seen_at >= now() - 1920000::bigint * interval '1 millisecond'",
]

const outsideTheGateway = [
	"SELECT count(*) FROM api_keys",
	"UPDATE org_ingest_keys SET private_key_hash = 'x' WHERE org_id = 'x'",
	"UPDATE sources SET key_hash = 'x' WHERE id = 'x'",
	"UPDATE sources SET org_id = 'x' WHERE id = 'x'",
	"UPDATE sources SET allowed_signals = NULL WHERE id = 'x'",
	"UPDATE cloudflare_logpush_connectors SET secret_hash = 'x' WHERE id = 'x'",
	"UPDATE gcp_connectors SET secret_hash = 'x' WHERE id = 'x'",
	"UPDATE aws_connections SET stream_secret_hash = 'x' WHERE id = 'x'",
	"DELETE FROM sources WHERE id = 'x'",
	"UPDATE org_retention_policies SET retention_days = '{}' WHERE org_id = 'x'",
	"INSERT INTO sources SELECT * FROM sources WHERE false",
	"TRUNCATE org_ingest_rule_stats",
	"DELETE FROM ingest_storage_ledger",
	"CREATE TABLE public.injected (id int)",
]

const PRIVILEGES = ["SELECT", "INSERT", "UPDATE", "DELETE", "TRUNCATE", "REFERENCES", "TRIGGER"]

it("ingest gateway role", async () => {
	{
		// holds exactly the grants the gateway's tables list, on every table in the schema
		const result = await pg.query<{ grant: string }>(
			`SELECT t.tablename || ' ' || p.privilege AS grant
			 FROM pg_tables t CROSS JOIN unnest($1::text[]) AS p(privilege)
			 WHERE t.schemaname = 'public'
			   AND has_table_privilege($2, format('public.%I', t.tablename), p.privilege)
			 ORDER BY 1`,
			[PRIVILEGES, INGEST_GATEWAY_ROLE],
		)
		const expected = Arr.sort(
			Arr.flatMap(INGEST_GATEWAY_GRANTS, ({ table, privileges }) =>
				Arr.map(privileges, (privilege) => `${table.name} ${privilege}`),
			),
			Order.String,
		)
		expect(Arr.map(result.rows, (row) => row.grant)).toEqual(expected)
	}
	{
		// holds column-scoped UPDATE grants on exactly the listed health columns
		const result = await pg.query<{ grant: string }>(
			`SELECT c.relname || '.' || a.attname AS grant
			 FROM pg_class c
			 JOIN pg_namespace n ON n.oid = c.relnamespace
			 JOIN pg_attribute a ON a.attrelid = c.oid
			 WHERE n.nspname = 'public'
			   AND c.relkind = 'r'
			   AND a.attnum > 0
			   AND NOT a.attisdropped
			   AND NOT has_table_privilege($1, c.oid, 'UPDATE')
			   AND has_column_privilege($1, c.oid, a.attnum, 'UPDATE')
			 ORDER BY 1`,
			[INGEST_GATEWAY_ROLE],
		)
		const expected = Arr.sort(
			Arr.flatMap(INGEST_GATEWAY_GRANTS, ({ table, updateColumns }) =>
				Arr.map(updateColumns ?? [], (column) => `${table.name}.${column}`),
			),
			Order.String,
		)
		expect(Arr.map(result.rows, (row) => row.grant)).toEqual(expected)
	}

	// allows all gateway statements
	for (const statement of gatewayStatements) {
		expect(await runAs("login_ingest", statement), statement).toBe("ok")
	}

	// denies statements outside the gateway grants
	for (const statement of outsideTheGateway) {
		expect(await runAs("login_ingest", statement), statement).toBe("denied")
	}

	// finds the login's role when the connection username carries a branch suffix
	await pg.exec("CREATE ROLE login_suffixed NOLOGIN")
	await pg.exec(ingestRoleMembershipSql("login_suffixed.branch123"))
	expect(await runAs("login_suffixed", "SELECT count(*) FROM org_ingest_keys")).toBe("ok")

	// grants as `postgres` when the admin login is only a member of it, as on the hosted branch
	await pg.exec("CREATE ROLE admin_member NOLOGIN IN ROLE postgres; CREATE ROLE login_hosted NOLOGIN")
	await pg.exec("BEGIN; SET LOCAL ROLE admin_member")
	await pg.exec(ingestRoleMembershipSql("login_hosted"))
	await pg.exec("COMMIT")
	expect(await runAs("login_hosted", "UPDATE sources SET last_used_at = now() WHERE id = 'x'")).toBe("ok")

	// refuses to grant the role to a login that still reads every table
	await expect(pg.exec(ingestRoleMembershipSql(loginFor.readWrite))).rejects.toThrow(
		"still inherits pg_read_all_data or pg_write_all_data",
	)
})

// The statement shapes the collector (apps/internal/src/collector/postgres-source.ts) runs.
const collectorStatements = (table: string) => [
	`SELECT org_id AS org, floor(extract(epoch from created_at) / 86400)::int AS day, count(*)::int AS events FROM "${table}" WHERE created_at >= to_timestamp(0::double precision) AND created_at < to_timestamp(1::double precision) AND org_id <> 'internal'::text GROUP BY 1, 2`,
	`SELECT count(*)::int AS orgs, (count(*) FILTER (WHERE first_at >= to_timestamp(0::double precision)))::int AS "first30d" FROM (SELECT org_id, min(created_at) AS first_at FROM "${table}" WHERE org_id <> 'internal'::text GROUP BY org_id) s`,
]

const outsideTheCollector = [
	"SELECT * FROM api_keys",
	"SELECT key_hash FROM api_keys",
	"SELECT token_hash FROM mcp_oauth_refresh_tokens",
	"SELECT ch_password_ciphertext FROM org_clickhouse_settings",
	"SELECT name FROM dashboards",
	"SELECT count(*) FROM sources",
	"SELECT count(*) FROM org_ingest_keys",
	"UPDATE dashboards SET org_id = org_id WHERE false",
	"INSERT INTO api_keys SELECT * FROM api_keys WHERE false",
	"DELETE FROM dashboards WHERE false",
	"CREATE TABLE public.injected (id int)",
]

it("internal stats role", async () => {
	{
		// holds column-level SELECT on exactly org_id and created_at of the listed tables
		const result = await pg.query<{ grant: string }>(
			`SELECT c.relname || '.' || a.attname AS grant
			 FROM pg_class c
			 JOIN pg_namespace n ON n.oid = c.relnamespace
			 JOIN pg_attribute a ON a.attrelid = c.oid
			 WHERE n.nspname = 'public'
			   AND c.relkind IN ('r', 'v', 'm', 'p')
			   AND a.attnum > 0
			   AND NOT a.attisdropped
			   AND has_column_privilege($1, c.oid, a.attnum, 'SELECT')
			 ORDER BY 1`,
			[INTERNAL_STATS_ROLE],
		)
		const expected = Arr.sort(
			Arr.flatMap(INTERNAL_STATS_TABLE_NAMES, (table) =>
				Arr.map(INTERNAL_STATS_COLUMNS, (column) => `${table}.${column}`),
			),
			Order.String,
		)
		expect(Arr.map(result.rows, (row) => row.grant)).toEqual(expected)
	}
	{
		// holds no table-wide privilege and no column privilege but SELECT, anywhere in the schema
		const result = await pg.query<{ grant: string }>(
			`SELECT t.tablename || ' ' || p.privilege AS grant
			 FROM pg_tables t CROSS JOIN unnest($1::text[]) AS p(privilege)
			 WHERE t.schemaname = 'public'
			   AND (has_table_privilege($2, format('public.%I', t.tablename), p.privilege)
			     OR (p.privilege IN ('INSERT', 'UPDATE', 'REFERENCES')
			       AND has_any_column_privilege($2, format('public.%I', t.tablename), p.privilege)))
			 ORDER BY 1`,
			[PRIVILEGES, INTERNAL_STATS_ROLE],
		)
		expect(result.rows).toEqual([])
	}

	// information_schema shows the login only the columns it may read, which is all the collector asks for
	await pg.exec("BEGIN; SET LOCAL ROLE login_internal")
	const visible = await pg.query<{ column: string }>(
		`SELECT table_name || '.' || column_name AS column FROM information_schema.columns
		 WHERE table_schema = 'public' AND table_name = 'api_keys' ORDER BY 1`,
	)
	await pg.exec("ROLLBACK")
	expect(Arr.map(visible.rows, (row) => row.column)).toEqual(["api_keys.created_at", "api_keys.org_id"])

	// allows the collector's statements on every listed table
	for (const statement of Arr.flatMap(INTERNAL_STATS_TABLE_NAMES, collectorStatements)) {
		expect(await runAs("login_internal", statement), statement).toBe("ok")
	}

	// denies other columns, other tables and every write
	for (const statement of outsideTheCollector) {
		expect(await runAs("login_internal", statement), statement).toBe("denied")
	}

	// refuses to grant the role to a login that still reads every table
	await expect(pg.exec(internalStatsRoleMembershipSql(loginFor.read))).rejects.toThrow(
		"still inherits pg_read_all_data or pg_write_all_data",
	)
})

describe("cookieless visit claim", () => {
	let claims = 0
	const claimAsGateway = async (visitor: string) => {
		claims += 1
		await pg.exec("SET ROLE login_ingest")
		const result = await pg.query<{ new_visit: boolean }>(claimVisit(visitor, `token_${claims}`))
		await pg.exec("RESET ROLE")
		return result.rows[0]?.new_visit
	}

	it("opens a visit on the first start and keeps it open until the gateway's 32-minute window passes", async () => {
		expect(await claimAsGateway("visitor_a")).toBe(true)
		expect(await claimAsGateway("visitor_a")).toBe(false)
		expect(await claimAsGateway("visitor_b")).toBe(true)

		await pg.exec(
			"UPDATE cookieless_visits SET last_seen_at = now() - interval '31 minutes' WHERE visitor_id = 'visitor_a'",
		)
		expect(await claimAsGateway("visitor_a")).toBe(false)
		await pg.exec(
			"UPDATE cookieless_visits SET last_seen_at = now() - interval '33 minutes' WHERE visitor_id = 'visitor_a'",
		)
		expect(await claimAsGateway("visitor_a")).toBe(true)

		// keeps the salt the first task stored for a day
		const store = async (candidate: string) => {
			await pg.exec("SET ROLE login_ingest")
			const result = await pg.query<{ salt: string }>(
				`WITH inserted AS (INSERT INTO cookieless_salts (day, salt) VALUES ('2026-01-01', '${candidate}') ON CONFLICT (day) DO NOTHING RETURNING salt) SELECT salt FROM inserted UNION ALL SELECT salt FROM cookieless_salts WHERE day = '2026-01-01' LIMIT 1`,
			)
			await pg.exec("RESET ROLE")
			return result.rows[0]?.salt
		}
		expect(await store("first")).toBe("first")
		expect(await store("second")).toBe("first")
	})
})
