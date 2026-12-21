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
	POLLERS_GRANTS,
	POLLERS_ROLE,
	roleMembershipSql,
	type TableGrant,
	type TablePrivilege,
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
	await pg.exec(roleMembershipSql(INGEST_GATEWAY_ROLE, "login_ingest"))
	await pg.exec("CREATE ROLE login_pollers NOLOGIN")
	await pg.exec(roleMembershipSql(POLLERS_ROLE, "login_pollers"))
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

const pollersStatements = [
	// Per-org advisory locks, and the raw page the secret reseal reads and writes.
	"SELECT pg_advisory_xact_lock(hashtext('o'), hashtext('sources'))",
	"SELECT pg_advisory_xact_lock_shared(hashtext('org_billing_links'))",
	"SELECT jsonb_build_array(org_id, id)::text FROM alert_destinations WHERE NOT starts_with(secret_ciphertext, 'x') ORDER BY org_id LIMIT 1",
	"UPDATE alert_destinations SET secret_ciphertext = 'x' WHERE (org_id, id) = ('o', 'x') RETURNING 1 AS written",
	// `sources` rows are cleared through foreign keys on tables that reference it.
	"INSERT INTO sources (id, org_id, name, platform, kind, created_at, updated_at) VALUES ('s', 'o', 'n', 'aws', 'integration', now(), now()) ON CONFLICT DO NOTHING; DELETE FROM sources WHERE id = 's'",
	// Its checks cascade from here; the pollers hold nothing on them.
	"DELETE FROM scrape_targets WHERE id = 'x'",
]

const PRIVILEGES = ["SELECT", "INSERT", "UPDATE", "DELETE", "TRUNCATE", "REFERENCES", "TRIGGER"]

/** Every table-wide privilege `role` holds in the schema, sorted. */
const heldPrivileges = async (role: string) => {
	const result = await pg.query<{ grant: string }>(
		`SELECT t.tablename || ' ' || p.privilege AS grant
		 FROM pg_tables t CROSS JOIN unnest($1::text[]) AS p(privilege)
		 WHERE t.schemaname = 'public'
		   AND has_table_privilege($2, format('public.%I', t.tablename), p.privilege)`,
		[PRIVILEGES, role],
	)
	return Arr.sort(
		Arr.map(result.rows, (row) => row.grant),
		Order.String,
	)
}

const listedPrivileges = (grants: ReadonlyArray<TableGrant>) =>
	Arr.sort(
		Arr.flatMap(grants, ({ table, privileges }) =>
			Arr.map(privileges, (privilege) => `${table.name} ${privilege}`),
		),
		Order.String,
	)

it("ingest gateway role", async () => {
	// holds exactly the grants the gateway's tables list, on every table in the schema
	expect(await heldPrivileges(INGEST_GATEWAY_ROLE)).toEqual(listedPrivileges(INGEST_GATEWAY_GRANTS))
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
	await pg.exec(roleMembershipSql(INGEST_GATEWAY_ROLE, "login_suffixed.branch123"))
	expect(await runAs("login_suffixed", "SELECT count(*) FROM org_ingest_keys")).toBe("ok")

	// grants as `postgres` when the admin login is only a member of it, as on the hosted branch
	await pg.exec("CREATE ROLE admin_member NOLOGIN IN ROLE postgres; CREATE ROLE login_hosted NOLOGIN")
	await pg.exec("BEGIN; SET LOCAL ROLE admin_member")
	await pg.exec(roleMembershipSql(INGEST_GATEWAY_ROLE, "login_hosted"))
	await pg.exec("COMMIT")
	expect(await runAs("login_hosted", "UPDATE sources SET last_used_at = now() WHERE id = 'x'")).toBe("ok")

	// refuses to grant the role to a login that still reads every table
	await expect(pg.exec(roleMembershipSql(INGEST_GATEWAY_ROLE, loginFor.readWrite))).rejects.toThrow(
		"still inherits pg_read_all_data or pg_write_all_data",
	)
})

it("pollers role", async () => {
	// holds exactly the listed grants, on every table in the schema
	expect(await heldPrivileges(POLLERS_ROLE)).toEqual(listedPrivileges(POLLERS_GRANTS))

	const tables = await pg.query<{ name: string; column: string }>(
		`SELECT c.table_name AS name, min(c.column_name) AS column
		 FROM information_schema.columns c JOIN pg_tables t ON t.tablename = c.table_name
		 WHERE t.schemaname = 'public' AND c.table_schema = 'public' AND c.is_generated = 'NEVER'
		 GROUP BY 1`,
	)
	expect(tables.rows.length).toBeGreaterThan(POLLERS_GRANTS.length)
	// One statement of each kind on every table: allowed where the privilege is listed, else denied.
	const granted = new Set(listedPrivileges(POLLERS_GRANTS))
	const mismatches: Array<string> = []
	for (const { name, column } of tables.rows) {
		const kinds: ReadonlyArray<readonly [TablePrivilege, string]> = [
			["SELECT", `SELECT count(*) FROM "${name}"`],
			["INSERT", `INSERT INTO "${name}" SELECT * FROM "${name}" WHERE false`],
			["UPDATE", `UPDATE "${name}" SET "${column}" = "${column}" WHERE false`],
			["UPDATE", `SELECT 1 FROM "${name}" WHERE false FOR UPDATE`],
			["UPDATE", `SELECT 1 FROM "${name}" WHERE false FOR SHARE`],
			["DELETE", `DELETE FROM "${name}" WHERE false`],
		]
		for (const [privilege, statement] of kinds) {
			const expected = granted.has(`${name} ${privilege}`) ? "ok" : "denied"
			if ((await runAs("login_pollers", statement)) !== expected) mismatches.push(statement)
		}
	}
	expect(mismatches).toEqual([])

	// allows the statement shapes a table grant alone does not show
	for (const statement of pollersStatements) {
		expect(await runAs("login_pollers", statement), statement).toBe("ok")
	}
	for (const statement of [...ddl, "TRUNCATE org_onboarding_state"]) {
		expect(await runAs("login_pollers", statement), statement).toBe("denied")
	}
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
