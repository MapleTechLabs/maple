import { readFileSync } from "node:fs"
import * as PgliteClient from "@effect/sql-pglite/PgliteClient"
import { PGlite } from "@electric-sql/pglite"
import * as Migrate from "@maple-dev/effect-orm/migrate"
import { Effect, Layer, Option, Array as Arr, String as Str } from "effect"
import { describe, expect, it } from "vitest"
import { PUBLISHED_TABLES } from "@maple/domain/electric-shapes"
import {
	bundledSqlMigrations,
	listBundledMigrations,
	migrateBundled,
	readBundledMigrationsSql,
} from "./migrate"

/** The folder for a migration by its name (the part after the kit's timestamp prefix). */
const migrationNamed = (name: string) => {
	const matches = Arr.filter(listBundledMigrations(), (migration) =>
		Str.endsWith(`_${name}`)(migration.name),
	)
	const [match] = matches
	if (matches.length !== 1 || match === undefined)
		throw new Error(`expected exactly one migration named ${name}, found ${matches.length}`)
	return match
}

const readMigrationSql = (name: string): string => readFileSync(migrationNamed(name).sqlPath, "utf8")

const readMigrationSqlBefore = (name: string): string => {
	const stop = migrationNamed(name).name
	return Arr.join(
		Arr.map(
			Arr.filter(listBundledMigrations(), (migration) => migration.name < stop),
			(migration) => readFileSync(migration.sqlPath, "utf8"),
		),
		"\n",
	)
}

describe("migrations", () => {
	it("keeps migration folders in a strictly increasing timestamp order", () => {
		const migrations = listBundledMigrations()
		expect(migrations.length).toBeGreaterThan(0)

		for (const [previous, current] of Arr.zip(migrations, migrations.slice(1))) {
			// The deploy orders folders by name, and both kits derive the
			// 14-digit prefix from the migration timestamp. A folder that sorts
			// before an already-deployed one still applies (every missing migration
			// applies), but the replay order in fresh databases would differ from
			// production's, which is how a dependency between two migrations hides.
			expect(
				Str.slice(0, 14)(current.name) >= Str.slice(0, 14)(previous.name),
				`${current.name} must not predate ${previous.name}`,
			).toBe(true)
		}
	})

	const migrateWith = <A, E>(pg: PGlite, effect: Effect.Effect<A, E, Migrate.MigrationDriver>) =>
		Effect.runPromise(
			effect.pipe(
				Effect.provide(
					Migrate.layerSqlClient().pipe(Layer.provide(PgliteClient.layer({ liveClient: pg }))),
				),
			),
		)

	const ledgerCount = async (pg: PGlite) =>
		(
			await pg.query<{ count: number }>(
				`SELECT count(*)::int AS count FROM "${Migrate.LEDGER_TABLES.migrations}"`,
			)
		).rows[0]?.count

	it("migrates alert tiers and bounded histories once, without crossing tenants or rewriting current histories", async () => {
		const pg = new PGlite()
		try {
			const name = "require_alert_tiers_and_history"
			await pg.exec(readMigrationSqlBefore(name))
			await pg.exec(`
				INSERT INTO alert_rules (
					id, org_id, name, severity, signal_type, comparator, threshold, threshold_upper, window_minutes,
					consecutive_breaches_required, consecutive_healthy_required, breaches_out_of,
					destination_ids_json, thresholds_json, reducer, no_data_behavior, created_at, updated_at, created_by, updated_by
				)
				SELECT id, 'org', id, severity, 'error_rate', 'between', 0.1, 0.8, 5, 2, 3, m,
				    '["b","a"]'::jsonb, tiers::jsonb, 'avg', 'skip', now(), now(), 'user', 'user'
				FROM (VALUES
					('warn', 'warning', NULL, NULL),
					('crit', 'critical', NULL, NULL),
					('window', 'warning', 4, NULL),
					('multi', 'critical', NULL, '[{"severity":"warning"},{"severity":"critical"}]'),
					('edited', 'critical', NULL, '[{"severity":"warning","value":12}]')
				) AS rules(id, severity, m, tiers);
				INSERT INTO alert_rule_states (org_id,rule_id,group_key,consecutive_breaches,consecutive_healthy,history_json,updated_at)
				VALUES ('org','warn','a',1,0,NULL,now()),
				       ('org','crit','b',2,0,NULL,now()),
				       ('org','crit','c',0,75,NULL,now()),
				       ('org','crit','d',0,0,NULL,now()),
				       ('org','window','e',1,0,NULL,now()),
				       ('org','multi','f',0,1,NULL,now()),
				       ('org','multi','g',0,1,'[10,5,0]',now()),
				       ('other','crit','h',1,0,NULL,now()),
				       ('org','edited','i',1,0,NULL,now());
			`)
			const migration = readMigrationSql(name)
			await pg.exec(migration)
			await pg.exec(migration)
			await pg.exec(
				"INSERT INTO alert_rule_states (org_id,rule_id,group_key,updated_at) VALUES ('org','crit','j',now())",
			)
			const tiers = await pg.query(
				"SELECT thresholds_json FROM alert_rules WHERE id IN ('warn','edited') ORDER BY id",
			)
			expect(tiers.rows).toEqual([
				{ thresholds_json: [{ severity: "warning", value: 12 }] },
				{
					thresholds_json: [
						{
							severity: "warning",
							value: 0.1,
							upper: 0.8,
							recoveryValue: null,
							destinationIds: ["b", "a"],
						},
					],
				},
			])
			const states = await pg.query<{ state: unknown }>(
				"SELECT jsonb_build_array(consecutive_breaches, consecutive_healthy, history_json) AS state FROM alert_rule_states ORDER BY group_key",
			)
			expect(Arr.map(states.rows, (row) => row.state)).toEqual([
				[1, 0, [2]],
				[2, 0, [8, 8]],
				[0, 75, [0, 0, 0]],
				[0, 0, []],
				[0, 0, []],
				[0, 0, []],
				[0, 1, [10, 5, 0]],
				[1, 0, []],
				[1, 0, [2]],
				[0, 0, []],
			])
			await expect(pg.exec("UPDATE alert_rules SET thresholds_json = NULL")).rejects.toThrow("not-null")
			await expect(pg.exec("UPDATE alert_rule_states SET history_json = NULL")).rejects.toThrow(
				"not-null",
			)
		} finally {
			await pg.close()
		}
		// Replays every earlier migration first: under 1s locally, past 5s on a busy CI runner.
	}, 30_000)

	it("gives rules whose tiers are a JSON null their legacy single tier", async () => {
		const pg = new PGlite()
		try {
			const name = "backfill_json_null_alert_tiers"
			await pg.exec(readMigrationSqlBefore(name))
			await pg.exec(`
				INSERT INTO alert_rules (
					id, org_id, name, severity, signal_type, comparator, threshold, threshold_upper, window_minutes,
					consecutive_breaches_required, consecutive_healthy_required,
					destination_ids_json, thresholds_json, reducer, no_data_behavior, created_at, updated_at, created_by, updated_by
				)
				SELECT id, 'org', id, 'critical', 'error_rate', 'gt', 0.05, NULL, 5, 2, 2,
				    destinations::jsonb, tiers::jsonb, 'identity', 'skip', now(), now(), 'user', 'user'
				FROM (VALUES
					('json-null', '["b","a"]', 'null'),
					('no-destinations', 'null', 'null'),
					('tiered', '["a"]', '[{"severity":"warning","value":12}]'),
					('tiered-no-destinations', 'null', '[{"destinationIds":["d","c"]},{"destinationIds":["c"]}]'),
					('copied-null', 'null', '[{"severity":"critical","destinationIds":null}]')
				) AS rules(id, destinations, tiers);
			`)
			const migration = readMigrationSql(name)
			await pg.exec(migration)
			await pg.exec(migration)
			const tiers = await pg.query(
				"SELECT id, thresholds_json, destination_ids_json FROM alert_rules ORDER BY id",
			)
			const tier = (destinationIds: ReadonlyArray<string>) => [
				{ severity: "critical", value: 0.05, upper: null, recoveryValue: null, destinationIds },
			]
			expect(tiers.rows).toEqual([
				{
					id: "copied-null",
					thresholds_json: [{ severity: "critical", destinationIds: [] }],
					destination_ids_json: [],
				},
				{ id: "json-null", thresholds_json: tier(["b", "a"]), destination_ids_json: ["b", "a"] },
				{ id: "no-destinations", thresholds_json: tier([]), destination_ids_json: [] },
				{
					id: "tiered",
					thresholds_json: [{ severity: "warning", value: 12, destinationIds: ["a"] }],
					destination_ids_json: ["a"],
				},
				{
					id: "tiered-no-destinations",
					thresholds_json: [{ destinationIds: ["d", "c"] }, { destinationIds: ["c"] }],
					destination_ids_json: ["c", "d"],
				},
			])
		} finally {
			await pg.close()
		}
		// Replays every earlier migration first: under 1s locally, past 5s on a busy CI runner.
	}, 30_000)

	it("requires token runs to finish before defaulting new alert flows to the workflow engine", async () => {
		const pg = new PGlite()
		try {
			const sql = readMigrationSql("alert_flow_workflow_default")
			await pg.exec(`
				CREATE TABLE alert_flow_runs (status text NOT NULL, engine_version int NOT NULL DEFAULT 1);
				INSERT INTO alert_flow_runs (status) VALUES ('running'), ('incident_open');
			`)
			await expect(pg.exec(sql)).rejects.toThrow("Finish active token-based alert flows")
			await pg.exec("UPDATE alert_flow_runs SET status = 'completed' WHERE status = 'running'")
			await expect(pg.exec(sql)).rejects.toThrow("Finish active token-based alert flows")
			await pg.exec("UPDATE alert_flow_runs SET status = 'completed'")
			await pg.exec(sql)
			await pg.exec("INSERT INTO alert_flow_runs (status) VALUES ('running')")
			const result = await pg.query(
				"SELECT engine_version FROM alert_flow_runs ORDER BY engine_version",
			)
			expect(result.rows).toEqual([{ engine_version: 1 }, { engine_version: 1 }, { engine_version: 2 }])
		} finally {
			await pg.close()
		}
	}, 30_000)

	it("upgrades a database at the incident-hold head to receipts and safely re-runs", async () => {
		// A database migrated up to `alert_incident_hold`, then with the full folder: the
		// receipts table and its predecessors land, a row written between the two runs
		// survives a third run, and the ledger ends up with one row per folder.
		const pg = new PGlite()
		try {
			const head = migrationNamed("alert_incident_hold").name
			const migrations = await Effect.runPromise(bundledSqlMigrations)
			const upTo = Arr.filter(migrations, (migration) => migration.name <= head)
			await migrateWith(pg, Migrate.run({ migrations: upTo, dialect: "postgres", strict: true }))
			expect(await ledgerCount(pg)).toBe(upTo.length)

			await migrateWith(pg, migrateBundled)
			await pg.exec(
				"INSERT INTO planetscale_issue_receipts (org_id, event_id, processed_at) VALUES ('org-upgrade', 'event-upgrade', now())",
			)
			expect(await migrateWith(pg, migrateBundled)).toEqual([])
			const receipts = await pg.query<{ event_id: string }>(
				"SELECT event_id FROM planetscale_issue_receipts",
			)
			expect(receipts.rows).toEqual([{ event_id: "event-upgrade" }])
			expect(await ledgerCount(pg)).toBe(migrations.length)
			const holdColumns = await pg.query<{ column_name: string }>(
				"SELECT column_name FROM information_schema.columns WHERE table_name = 'alert_incidents' AND column_name IN ('hold_reason', 'held_since') ORDER BY column_name",
			)
			expect(Arr.map(holdColumns.rows, (row) => row.column_name)).toEqual(["held_since", "hold_reason"])
		} finally {
			await pg.close()
		}
	}, 30_000)

	it("adopts a database another tool migrated: baseline records, then only what is newer runs", async () => {
		// A local database drizzle-kit migrated up to `cancellation_reviews` and that
		// has no effect-orm ledger: replaying anything would fail on existing tables.
		const pg = new PGlite()
		try {
			await pg.exec(readMigrationSqlBefore("effect_orm_baseline"))
			const migrations = await Effect.runPromise(bundledSqlMigrations)
			const recorded = await migrateWith(
				pg,
				Migrate.baseline({
					migrations,
					upTo: migrationNamed("cancellation_reviews").name,
					dialect: "postgres",
				}),
			)
			const baseline = migrationNamed("effect_orm_baseline").name
			expect(recorded).toHaveLength(
				Option.getOrThrow(Arr.findFirstIndex(migrations, (migration) => migration.name === baseline)),
			)
			const ran = await migrateWith(pg, migrateBundled)
			expect(Arr.map(ran, (migration) => migration.name)).toEqual(
				Arr.map(
					Arr.filter(migrations, (migration) => migration.name >= baseline),
					(migration) => migration.name,
				),
			)
			expect(await ledgerCount(pg)).toBe(migrations.length)
		} finally {
			await pg.close()
		}
	}, 30_000)

	/**
	 * A migration is only recorded in the deploy's ledger after the whole file
	 * succeeds, so one that dies halfway leaves the branch with some of
	 * its DDL applied and no record of it — and every retry replays from the top
	 * and fails on what it already created. `planned_investigations` hit exactly that on `main`
	 * (`42701 duplicate_column` on `lens_name`), and the only fixes that do not
	 * involve hand-writing production state are idempotent DDL.
	 *
	 * Asserted by re-applying, not by grepping for `IF NOT EXISTS`: what matters
	 * is that a half-applied branch converges on a re-run, and a string match
	 * would pass for a file that says the words and still is not re-runnable.
	 */
	it("re-applies the idempotent migrations without error", async () => {
		const idempotent = ["planned_investigations"]

		// Replayed at its own point in history: a later migration may legitimately
		// drop what an earlier one added (drop_investigation_lanes drops the lane
		// table planned_investigations extends), and what has to hold is that a
		// half-applied branch converged at the time.
		for (const name of idempotent) {
			const pg = new PGlite()
			await pg.exec(readMigrationSqlBefore(name))
			const sql = readMigrationSql(name)
			await pg.exec(sql)
			await expect(pg.exec(sql), `${name} must be re-runnable`).resolves.toBeDefined()
			await pg.close()
		}
	}, 30_000)
})

// The bundled migrations are applied to a fresh PGlite instance via a single
// `exec()` (see readBundledMigrationsSql). This guards two things at once:
//   1. Every migration, including `electric_publication`, parses and
//      applies in PGlite, so the test harness never breaks on new DDL.
//   2. The ElectricSQL publication + REPLICA IDENTITY FULL actually land, which
//      is what Electric needs to serve these tables as shapes.
//
// One PGlite boot for both assertions, with a generous timeout: booting the
// WASM engine + replaying every migration is ~5s on CI runners (well over
// vitest's 5s default), so the whole `it` is bounded at 30s.
describe("bundled migrations", () => {
	// Every table the electric-sync whitelist reads, and nothing else.
	const SYNCED_TABLES = PUBLISHED_TABLES

	// Published by the first two waves, then pruned by `electric_publication_prune` once
	// their client collections were removed. Asserted explicitly so re-adding a table to the publication without a
	// consumer (or a prune migration that silently no-ops) fails here.
	const UNSYNCED_TABLES = ["error_issues", "actors", "error_incidents", "scrape_target_checks"]

	it("apply cleanly and create the Electric publication with REPLICA IDENTITY FULL", async () => {
		const pg = new PGlite()
		await expect(pg.exec(readBundledMigrationsSql())).resolves.toBeDefined()

		const pubs = await pg.query<{ pubname: string }>("select pubname from pg_publication")
		expect(Arr.map(pubs.rows, (r) => r.pubname)).toContain("electric_publication_default")

		const members = await pg.query<{ tablename: string }>(
			"select tablename from pg_publication_tables where pubname = 'electric_publication_default'",
		)
		expect(Arr.map(members.rows, (r) => r.tablename).sort()).toEqual([...SYNCED_TABLES].sort())

		// relreplident 'f' = FULL. Electric refuses to serve a shape over a table that
		// is not FULL — verified empirically against electricsql/electric:latest, which
		// answers any shape request for such a table with
		//   {"message":"Database table \"public.<t>\" does not have its replica identity
		//    set to FULL"}
		// and that is unconditional: it holds with and without a `where`, with and
		// without a `columns` projection, and with (org_id, id) present in a USING INDEX
		// identity. So the reasoning in `electric_publication`'s header is wrong in its details: DEFAULT
		// keys deletes on the primary key perfectly well, composite or not, but its
		// conclusion is binding: a published table MUST be FULL.
		//
		// This costs real money. FULL makes every UPDATE write the entire old row into
		// the WAL on top of the new one, and those bytes are billed PlanetScale egress
		// on their way to Electric Cloud. Since the per-write cost is not negotiable,
		// the only lever on these tables is the *write rate* — which is why the
		// scheduler claim lock moved to the unpublished `alert_rule_claims` and
		// why `api_keys.last_used_at` is heartbeat-gated in ApiKeysService. Do not try
		// to reclaim this by relaxing the replica identity; Electric will 400 the shape
		// and the synced lists will fail to load outright.
		const identities = await pg.query<{ relname: string; relreplident: string }>(
			`select relname, relreplident from pg_class where relname = any($1)`,
			[SYNCED_TABLES],
		)
		for (const row of identities.rows) {
			expect(row.relreplident, `${row.relname} replica identity`).toBe("f")
		}

		// The scheduler claim lock must stay out of the publication: it is
		// written once per enabled rule per minute, which is precisely the churn that
		// splitting it off `alert_rules` was meant to keep off the replication stream.
		expect(Arr.map(members.rows, (r) => r.tablename)).not.toContain("alert_rule_claims")

		// 'd' = DEFAULT (primary key only). An unpublished table must not keep paying
		// FULL's WAL cost — writing the whole old row on every UPDATE/DELETE.
		const pruned = await pg.query<{ relname: string; relreplident: string }>(
			`select relname, relreplident from pg_class where relname = any($1)`,
			[UNSYNCED_TABLES],
		)
		expect(Arr.map(pruned.rows, (r) => r.relname).sort()).toEqual([...UNSYNCED_TABLES].sort())
		for (const row of pruned.rows) {
			expect(row.relreplident, `${row.relname} replica identity`).toBe("d")
		}
	}, 30_000)

	const publishedTables = async (pg: PGlite) =>
		Arr.map(
			(
				await pg.query<{ tablename: string }>(
					"select tablename from pg_publication_tables where pubname = 'electric_publication_default'",
				)
			).rows,
			(r) => r.tablename,
		).sort()

	const fullTables = async (pg: PGlite) =>
		Arr.map(
			(
				await pg.query<{ relname: string }>(
					"select relname from pg_class where relkind = 'r' and relreplident = 'f' and relnamespace = 'public'::regnamespace",
				)
			).rows,
			(r) => r.relname,
		).sort()

	// The fresh EU database had an empty publication before the first migration ran,
	// so `electric_publication`'s CREATE PUBLICATION hit duplicate_object and its handler rolled back the
	// whole block, REPLICA IDENTITY FULL included.
	it("converges on the synced tables when the publication exists before any migration", async () => {
		const pg = new PGlite()
		try {
			await pg.exec("CREATE PUBLICATION electric_publication_default")
			await pg.exec(readBundledMigrationsSql())

			expect(await publishedTables(pg)).toEqual([...SYNCED_TABLES].sort())
			expect(await fullTables(pg)).toEqual([...SYNCED_TABLES].sort())
		} finally {
			await pg.close()
		}
	}, 30_000)

	it("reconciles a drifted publication and re-runs as a no-op", async () => {
		const pg = new PGlite()
		try {
			await pg.exec(readMigrationSqlBefore("electric_publication_reconcile"))
			await pg.exec(`
				ALTER PUBLICATION electric_publication_default DROP TABLE "dashboards";
				ALTER TABLE "dashboards" REPLICA IDENTITY DEFAULT;
				ALTER TABLE "error_issues" REPLICA IDENTITY FULL;
				ALTER PUBLICATION electric_publication_default ADD TABLE "error_issues";
			`)

			const sql = readMigrationSql("electric_publication_reconcile")
			await pg.exec(sql)
			expect(await publishedTables(pg)).toEqual([...SYNCED_TABLES].sort())
			expect(await fullTables(pg)).toEqual([...SYNCED_TABLES].sort())

			await pg.exec(sql)
			expect(await publishedTables(pg)).toEqual([...SYNCED_TABLES].sort())
			expect(await fullTables(pg)).toEqual([...SYNCED_TABLES].sort())
		} finally {
			await pg.close()
		}
	}, 30_000)

	it("deletes metric rules and removes retired destinations", async () => {
		const pg = new PGlite()
		await pg.exec(readMigrationSqlBefore("windy_bromley"))

		const now = "2026-07-31T00:00:00.000Z"
		await pg.query(
			`INSERT INTO alert_destinations (
				id, org_id, name, type, config_json, secret_ciphertext, secret_iv, secret_tag,
				created_at, updated_at, created_by, updated_by
			) VALUES
				('dest_slack', 'org_1', 'Old Slack', 'slack', '{}', 'x', 'x', 'x', $1, $1, 'user_1', 'user_1'),
				('dest_webhook', 'org_1', 'Webhook', 'webhook', '{}', 'x', 'x', 'x', $1, $1, 'user_1', 'user_1')`,
			[now],
		)
		await pg.query(
			`INSERT INTO alert_rules (
				id, org_id, name, severity, service_names_json, environments_json, signal_type,
				comparator, threshold, window_minutes, metric_name, metric_type, metric_aggregation,
				destination_ids_json, query_spec_json, reducer, no_data_behavior,
				created_at, updated_at, created_by, updated_by
			) VALUES
				(
					'rule_metric', 'org_1', 'Legacy metric', 'warning',
					'["api"]', '["prod"]', 'metric',
					'gt', 10, 5, 'http.requests', 'sum', 'rate',
					'["dest_slack", "dest_webhook"]', '{"preserved": true}', 'max', 'skip',
					$1, $1, 'user_1', 'user_1'
				),
				(
					'rule_orphaned', 'org_1', 'Only retired destination', 'warning',
					NULL, NULL, 'error_rate', 'gt', 0.1, 5, NULL, NULL, NULL,
					'["dest_slack"]', '{}', 'max', 'skip',
					$1, $1, 'user_1', 'user_1'
				)`,
			[now],
		)
		await pg.query(
			`INSERT INTO alert_rule_states (org_id, rule_id, group_key, updated_at)
			 VALUES ('org_1', 'rule_metric', '__total__', $1)`,
			[now],
		)
		await pg.query(
			`INSERT INTO alert_incidents (
				id, org_id, rule_id, incident_key, rule_name, signal_type, severity, status,
				comparator, threshold, first_triggered_at, last_triggered_at, dedupe_key,
				created_at, updated_at
			) VALUES (
				'inc_metric', 'org_1', 'rule_metric', 'metric-incident', 'Legacy metric',
				'metric', 'warning', 'open', 'gt', 10, $1, $1, 'metric-dedupe', $1, $1
			)`,
			[now],
		)
		await pg.query(
			`INSERT INTO alert_delivery_events (
				id, org_id, incident_id, rule_id, destination_id, delivery_key, event_type,
				attempt_number, status, scheduled_at, payload_json, created_at, updated_at
			) VALUES (
				'delivery_metric', 'org_1', 'inc_metric', 'rule_metric', 'dest_webhook',
				'metric-delivery', 'trigger', 1, 'queued', $1, '{}', $1, $1
			)`,
			[now],
		)

		await pg.exec(readMigrationSql("windy_bromley"))

		for (const table of [
			"alert_delivery_events",
			"alert_incidents",
			"alert_rule_states",
			"alert_rules",
		]) {
			const deleted = await pg.query<{ count: number }>(
				`SELECT count(*)::int AS count FROM ${table} WHERE ${table === "alert_rules" ? "id" : "rule_id"} = 'rule_metric'`,
			)
			expect(deleted.rows[0]?.count, `${table} metric rows`).toBe(0)
		}

		const orphaned = await pg.query<{ enabled: boolean; destination_ids_json: string[] }>(
			"SELECT enabled, destination_ids_json FROM alert_rules WHERE id = 'rule_orphaned'",
		)
		expect(orphaned.rows[0]).toEqual({ enabled: false, destination_ids_json: [] })

		const retired = await pg.query("SELECT id FROM alert_destinations WHERE type IN ('slack', 'hazel')")
		expect(retired.rows).toEqual([])

		const columns = await pg.query<{ column_name: string }>(
			`SELECT column_name
			 FROM information_schema.columns
			 WHERE table_name = 'alert_rules'
				AND column_name IN ('metric_name', 'metric_type', 'metric_aggregation')`,
		)
		expect(columns.rows).toEqual([])
	}, 30_000)

	it("retires slack-bot destinations and drops slack_workspaces", async () => {
		const pg = new PGlite()
		await pg.exec(readMigrationSqlBefore("drop_legacy_slack"))

		const now = "2026-09-24T00:00:00.000Z"
		await pg.query(
			`INSERT INTO alert_destinations (
				id, org_id, name, type, config_json, secret_ciphertext, secret_iv, secret_tag,
				created_at, updated_at, created_by, updated_by
			) VALUES
				('dest_slack', 'org_1', 'Slack', 'slack-bot', '{}', 'x', 'x', 'x', $1, $1, 'user_1', 'user_1'),
				('dest_webhook', 'org_1', 'Webhook', 'webhook', '{}', 'x', 'x', 'x', $1, $1, 'user_1', 'user_1')`,
			[now],
		)
		const rule = (id: string, enabled: boolean, destinationIds: ReadonlyArray<string>) =>
			pg.query(
				`INSERT INTO alert_rules (
					id, org_id, name, enabled, severity, signal_type, comparator, threshold, window_minutes,
					destination_ids_json, query_spec_json, reducer, no_data_behavior,
					created_at, updated_at, created_by, updated_by
				) VALUES ($1, 'org_1', $1, $2, 'warning', 'error_rate', 'gt', 0.1, 5, $3, '{}', 'max', 'skip',
					$4, $4, 'user_1', 'user_1')`,
				[id, enabled, JSON.stringify(destinationIds), now],
			)
		await rule("rule_mixed", true, ["dest_slack", "dest_webhook"])
		await rule("rule_slack_only", true, ["dest_slack"])
		await rule("rule_untouched", true, [])
		await pg.query(
			`INSERT INTO alert_delivery_events (
				id, org_id, incident_id, rule_id, destination_id, delivery_key, event_type,
				attempt_number, status, scheduled_at, payload_json, created_at, updated_at
			) VALUES (
				'delivery_slack', 'org_1', 'inc_1', 'rule_mixed', 'dest_slack',
				'slack-delivery', 'trigger', 1, 'queued', $1, '{}', $1, $1
			)`,
			[now],
		)

		await pg.exec(readMigrationSql("drop_legacy_slack"))

		const rules = await pg.query<{ id: string; enabled: boolean; destination_ids_json: string[] }>(
			"SELECT id, enabled, destination_ids_json FROM alert_rules ORDER BY id",
		)
		expect(rules.rows).toEqual([
			{ id: "rule_mixed", enabled: true, destination_ids_json: ["dest_webhook"] },
			{ id: "rule_slack_only", enabled: false, destination_ids_json: [] },
			// A rule the migration did not empty is left as it was.
			{ id: "rule_untouched", enabled: true, destination_ids_json: [] },
		])
		const destinations = await pg.query<{ id: string }>("SELECT id FROM alert_destinations")
		expect(destinations.rows).toEqual([{ id: "dest_webhook" }])
		const deliveries = await pg.query("SELECT id FROM alert_delivery_events")
		expect(deliveries.rows).toEqual([])
		const table = await pg.query("SELECT to_regclass('public.slack_workspaces') AS name")
		expect(table.rows).toEqual([{ name: null }])
	}, 30_000)

	it("retires hazel-oauth destinations and every reference to them", async () => {
		const pg = new PGlite()
		await pg.exec(readMigrationSqlBefore("drop_hazel_oauth_destinations"))

		const now = "2026-11-01T00:00:00.000Z"
		await pg.query(
			`INSERT INTO alert_destinations (
				id, org_id, name, type, config_json, secret_ciphertext, secret_iv, secret_tag,
				created_at, updated_at, created_by, updated_by
			) VALUES
				('dest_hazel', 'org_1', 'Hazel', 'hazel-oauth', '{}', 'x', 'x', 'x', $1, $1, 'user_1', 'user_1'),
				('dest_webhook', 'org_1', 'Webhook', 'webhook', '{}', 'x', 'x', 'x', $1, $1, 'user_1', 'user_1')`,
			[now],
		)
		const tier = (severity: string, destinationIds: unknown) => ({
			severity,
			value: 1,
			upper: null,
			recoveryValue: null,
			destinationIds,
		})
		const rule = (id: string, enabled: boolean, destinationIds: unknown, thresholds: unknown) =>
			pg.query(
				`INSERT INTO alert_rules (
					id, org_id, name, enabled, severity, signal_type, comparator, threshold, window_minutes,
					destination_ids_json, thresholds_json, query_spec_json, reducer, no_data_behavior,
					created_at, updated_at, created_by, updated_by
				) VALUES ($1, 'org_1', $1, $2, 'warning', 'error_rate', 'gt', 0.1, 5, $3, $4, '{}', 'max', 'skip',
					$5, $5, 'user_1', 'user_1')`,
				[id, enabled, JSON.stringify(destinationIds), JSON.stringify(thresholds), now],
			)
		await rule(
			"rule_mixed",
			true,
			["dest_hazel", "dest_webhook"],
			[tier("warning", ["dest_webhook"]), tier("critical", ["dest_hazel", "dest_webhook"])],
		)
		await rule("rule_hazel_only", true, ["dest_hazel"], [tier("warning", ["dest_hazel"])])
		await rule("rule_untouched", true, ["dest_webhook"], null)
		await rule("rule_corrupt", true, { not: "an array" }, [tier("warning", "dest_hazel")])
		await pg.query(
			`INSERT INTO error_notification_policies (org_id, destination_ids_json, updated_at, updated_by) VALUES
				('org_1', '["dest_hazel", "dest_webhook"]', $1, 'user_1'),
				('org_2', '"not an array"', $1, 'user_1')`,
			[now],
		)
		await pg.query(
			`INSERT INTO issue_escalation_policies (org_id, enabled, rules_json, updated_at, updated_by) VALUES
				('org_1', true, $1, $3, 'user_1'),
				('org_2', true, $2, $3, 'user_1')`,
			[
				JSON.stringify([
					{ severity: "critical", destinationIds: ["dest_hazel"], minConfidence: "high" },
					{ severity: "high", destinationIds: ["dest_webhook", "dest_hazel"] },
				]),
				JSON.stringify([
					{ severity: "critical", destinationIds: ["dest_hazel"] },
					{ severity: "high", destinationIds: "not an array" },
				]),
				now,
			],
		)
		await pg.query(
			`INSERT INTO alert_delivery_events (
				id, org_id, incident_id, rule_id, destination_id, delivery_key, event_type,
				attempt_number, status, scheduled_at, payload_json, created_at, updated_at
			) VALUES
				('delivery_hazel', 'org_1', 'inc_1', 'rule_mixed', 'dest_hazel', 'k1', 'trigger', 1, 'queued', $1, '{}', $1, $1),
				('delivery_webhook', 'org_1', 'inc_1', 'rule_mixed', 'dest_webhook', 'k2', 'trigger', 1, 'queued', $1, '{}', $1, $1)`,
			[now],
		)

		await pg.exec(readMigrationSql("drop_hazel_oauth_destinations"))

		const rules = await pg.query<{
			id: string
			enabled: boolean
			destination_ids_json: unknown
			thresholds_json: unknown
		}>("SELECT id, enabled, destination_ids_json, thresholds_json FROM alert_rules ORDER BY id")
		expect(rules.rows).toEqual([
			// Malformed jsonb is left for the readers that already tolerate it.
			{
				id: "rule_corrupt",
				enabled: true,
				destination_ids_json: { not: "an array" },
				thresholds_json: [tier("warning", "dest_hazel")],
			},
			{
				id: "rule_hazel_only",
				enabled: false,
				destination_ids_json: [],
				thresholds_json: [tier("warning", [])],
			},
			{
				id: "rule_mixed",
				enabled: true,
				destination_ids_json: ["dest_webhook"],
				thresholds_json: [tier("warning", ["dest_webhook"]), tier("critical", ["dest_webhook"])],
			},
			{
				id: "rule_untouched",
				enabled: true,
				destination_ids_json: ["dest_webhook"],
				thresholds_json: null,
			},
		])
		const errorPolicies = await pg.query<{ org_id: string; destination_ids_json: unknown }>(
			"SELECT org_id, destination_ids_json FROM error_notification_policies ORDER BY org_id",
		)
		expect(errorPolicies.rows).toEqual([
			{ org_id: "org_1", destination_ids_json: ["dest_webhook"] },
			{ org_id: "org_2", destination_ids_json: "not an array" },
		])
		const escalations = await pg.query<{ org_id: string; rules_json: unknown }>(
			"SELECT org_id, rules_json FROM issue_escalation_policies ORDER BY org_id",
		)
		expect(escalations.rows).toEqual([
			{ org_id: "org_1", rules_json: [{ severity: "high", destinationIds: ["dest_webhook"] }] },
			{
				org_id: "org_2",
				rules_json: [
					{ severity: "critical", destinationIds: ["dest_hazel"] },
					{ severity: "high", destinationIds: "not an array" },
				],
			},
		])
		const destinations = await pg.query<{ id: string }>("SELECT id FROM alert_destinations")
		expect(destinations.rows).toEqual([{ id: "dest_webhook" }])
		const deliveries = await pg.query<{ id: string }>("SELECT id FROM alert_delivery_events")
		expect(deliveries.rows).toEqual([{ id: "delivery_webhook" }])
	}, 30_000)

	it("moves a live GCP refusal hold out of the lease and keeps the poll order", async () => {
		const pg = new PGlite()
		await pg.exec(readMigrationSqlBefore("gcp_metrics_hold"))
		await pg.query(
			`INSERT INTO sources (id, org_id, name, platform, kind, created_at, updated_at)
			VALUES ('src_g', 'org_1', 'GCP', 'gcp', 'pull', now(), now())`,
		)
		// The old column held three things: a refusal hold, a live tick's lease, and a stale cursor.
		const connector = (id: string, leaseSql: string) =>
			pg.query(
				`INSERT INTO gcp_connectors (id, org_id, source_id, scope_type, scope_id, project_id, secret_ciphertext,
					secret_iv, secret_tag, secret_hash, created_by, created_at, updated_at, metrics_lease_until)
				VALUES ($1, 'org_1', 'src_g', 'project', $1, $1, 'x', 'x', 'x', $1, 'user_1', now(), now(), ${leaseSql})`,
				[id],
			)
		await connector("held", "now() + interval '30 minutes'")
		await connector("ticking", "now() + interval '2 minutes'")
		await connector("polled", "now() - interval '1 hour'")

		await pg.exec(readMigrationSql("gcp_metrics_hold"))

		const rows = await pg.query<{
			id: string
			lease: boolean
			hold_minutes: number | null
			polled_minutes: number | null
		}>(
			`SELECT id, metrics_lease_until IS NOT NULL AS lease,
				round(extract(epoch FROM metrics_hold_until - now()) / 60)::int AS hold_minutes,
				round(extract(epoch FROM metrics_polled_at - now()) / 60)::int AS polled_minutes
			FROM gcp_connectors ORDER BY id`,
		)
		expect(rows.rows).toEqual([
			// The hold survives the deploy; its cursor is now.
			{ id: "held", lease: false, hold_minutes: 30, polled_minutes: 0 },
			{ id: "polled", lease: false, hold_minutes: null, polled_minutes: -64 },
			// A live tick keeps its lease and is not held.
			{ id: "ticking", lease: true, hold_minutes: null, polled_minutes: -2 },
		])
		await pg.close()
	}, 30_000)

	it("moves live Vercel and Supabase-logs holds out of the lease and leaves live leases", async () => {
		const pg = new PGlite()
		await pg.exec(readMigrationSqlBefore("poller_hold_vercel_supabase"))
		await pg.query(
			`INSERT INTO sources (id, org_id, name, platform, kind, created_at, updated_at) VALUES
				('src_v1', 'org_1', 'Vercel', 'vercel', 'pull', now(), now()),
				('src_v2', 'org_2', 'Vercel', 'vercel', 'pull', now(), now()),
				('src_s', 'org_1', 'Supabase', 'supabase', 'pull', now(), now())`,
		)
		// A 15 minute lease is a rate-limit hold; a 2 minute one is a tick still running.
		const vercel = (id: string, org: string, source: string, leaseSql: string) =>
			pg.query(
				`INSERT INTO vercel_connections (id, org_id, source_id, team_id, team_slug, team_name, token_ciphertext,
					token_iv, token_tag, connected_by_user_id, project_scope, created_at, updated_at, lease_until)
				VALUES ($1, $2, $3, $1, $1, $1, 'x', 'x', 'x', 'user_1', 'all', now(), now(), ${leaseSql})`,
				[id, org, source],
			)
		await vercel("v_held", "org_1", "src_v1", "now() + interval '15 minutes'")
		await vercel("v_ticking", "org_2", "src_v2", "now() + interval '2 minutes'")
		await pg.query(
			`INSERT INTO supabase_connections (id, org_id, source_id, supabase_organization_id,
				supabase_organization_slug, supabase_organization_name, connected_by_user_id, created_at, updated_at)
			VALUES ('sc1', 'org_1', 'src_s', 'so1', 'acme', 'Acme', 'user_1', now(), now())`,
		)
		const project = (id: string, leaseSql: string) =>
			pg.query(
				`INSERT INTO supabase_projects (id, org_id, connection_id, project_ref, name, region, status,
					last_seen_at, created_at, updated_at, logs_lease_until)
				VALUES ($1, 'org_1', 'sc1', $1, $1, 'eu-central-1', 'ACTIVE_HEALTHY', now(), now(), now(), ${leaseSql})`,
				[id],
			)
		await project("p_held", "now() + interval '60 minutes'")
		await project("p_ticking", "now() + interval '2 minutes'")

		await pg.exec(readMigrationSql("poller_hold_vercel_supabase"))

		const minutes = (column: string) => `round(extract(epoch FROM ${column} - now()) / 60)::int`
		const vercelRows = await pg.query(
			`SELECT id, ${minutes("lease_until")} AS lease, ${minutes("hold_until")} AS hold
			FROM vercel_connections ORDER BY id`,
		)
		expect(vercelRows.rows).toEqual([
			{ id: "v_held", lease: null, hold: 15 },
			{ id: "v_ticking", lease: 2, hold: null },
		])
		const projectRows = await pg.query(
			`SELECT id, ${minutes("logs_lease_until")} AS lease, ${minutes("logs_hold_until")} AS hold
			FROM supabase_projects ORDER BY id`,
		)
		expect(projectRows.rows).toEqual([
			{ id: "p_held", lease: null, hold: 60 },
			{ id: "p_ticking", lease: 2, hold: null },
		])
		await pg.close()
	}, 30_000)

	it("links every integration row to the source it sends as", async () => {
		const pg = new PGlite()
		await pg.exec(readMigrationSqlBefore("source_ownership"))

		const now = "2026-10-20T00:00:00.000Z"
		await pg.query(
			`INSERT INTO sources (id, org_id, name, platform, is_default, key_hash, integration_id, paused_at, created_at, updated_at) VALUES
				('src_default', 'org_1', 'Default', 'opentelemetry', true, NULL, NULL, NULL, $1, $1),
				('src_token', 'org_1', 'API', 'nodejs', false, 'hash', NULL, NULL, $1, $1),
				('src_t1', 'org_1', 'Target one', 'prometheus', false, NULL, 't1', $1, $1, $1),
				('src_gone', 'org_1', 'Deleted target', 'prometheus', false, NULL, 'gone', NULL, $1, $1)`,
			[now],
		)
		await pg.query(
			`INSERT INTO scrape_targets (id, org_id, name, url, managed_by, created_at, updated_at) VALUES
				('t1', 'org_1', 'Target one', 'http://one', NULL, $1, $1),
				('t2', 'org_1', 'Target two', 'http://two', NULL, $1, $1),
				('t3', 'org_1', 'PlanetScale main', 'http://ps', 'planetscale:ps1', $1, $1)`,
			[now],
		)
		await pg.query(
			`INSERT INTO planetscale_connections (id, org_id, ps_organization, connected_by_user_id, created_at, updated_at)
			VALUES ('ps1', 'org_1', 'acme', 'user_1', $1, $1)`,
			[now],
		)
		await pg.query(
			`INSERT INTO gcp_connectors (id, org_id, scope_type, scope_id, project_id, secret_ciphertext, secret_iv,
				secret_tag, secret_hash, created_by, created_at, updated_at)
			VALUES ('g1', 'org_1', 'project', 'acme-prod', 'acme-prod', 'x', 'x', 'x', 'h1', 'user_1', $1, $1)`,
			[now],
		)
		await pg.query(
			`INSERT INTO railway_connections (id, org_id, token_ciphertext, token_iv, token_tag, connected_by_user_id,
				workspace_names, created_at, updated_at)
			VALUES ('r1', 'org_1', 'x', 'x', 'x', 'user_1', NULL, $1, $1)`,
			[now],
		)
		await pg.query(
			`INSERT INTO oauth_connections (id, org_id, provider, external_user_id, connected_by_user_id,
				access_token_ciphertext, access_token_iv, access_token_tag, external_account_name, created_at, updated_at)
			VALUES
				('cf1', 'org_1', 'cloudflare', 'u', 'user_1', 'x', 'x', 'x', 'Acme', $1, $1),
				('psoauth', 'org_1', 'planetscale', 'u', 'user_1', 'x', 'x', 'x', NULL, $1, $1)`,
			[now],
		)
		await pg.query(
			`INSERT INTO vcs_installations (id, org_id, provider, external_installation_id, account_login, account_type,
				external_account_id, installed_by_user_id, created_at, updated_at)
			VALUES ('v1', 'org_1', 'github', '42', 'acme', 'Organization', '7', 'user_1', $1, $1)`,
			[now],
		)
		await pg.query(
			`INSERT INTO cloudflare_logpush_connectors (id, org_id, name, zone_name, service_name, secret_ciphertext,
				secret_iv, secret_tag, secret_hash, secret_rotated_at, created_at, updated_at, created_by, updated_by)
			VALUES
				('l1', 'org_1', 'Zone', 'acme.com', 'edge', 'x', 'x', 'x', 'lh1', $1, $1, $1, 'user_1', 'user_1'),
				('l2', 'org_2', 'Zone', 'other.com', 'edge', 'x', 'x', 'x', 'lh2', $1, $1, $1, 'user_1', 'user_1')`,
			[now],
		)

		await pg.exec(readMigrationSql("source_ownership"))

		const sources = await pg.query<{ id: string; kind: string; platform: string; name: string }>(
			"SELECT id, kind, platform, name FROM sources",
		)
		const byId = new Map(Arr.map(sources.rows, (row) => [row.id, row]))
		expect(byId.get("src_default")?.kind).toBe("default")
		expect(byId.get("src_token")?.kind).toBe("token")
		expect(byId.has("src_gone")).toBe(false)

		const owner = async (table: string, id: string) =>
			(
				await pg.query<{ source_id: string | null }>(`SELECT source_id FROM ${table} WHERE id = $1`, [
					id,
				])
			).rows[0]?.source_id ?? null
		const sourceOf = async (table: string, id: string) => {
			const sourceId = await owner(table, id)
			return sourceId === null ? undefined : byId.get(sourceId)
		}

		// An existing source keeps its id, so its pause and rules survive.
		expect(await owner("scrape_targets", "t1")).toBe("src_t1")
		expect(await sourceOf("scrape_targets", "t2")).toMatchObject({
			kind: "integration",
			platform: "prometheus",
			name: "Target two",
		})
		expect(await sourceOf("gcp_connectors", "g1")).toMatchObject({
			platform: "gcp",
			name: "Google Cloud acme-prod",
		})
		expect(await sourceOf("railway_connections", "r1")).toMatchObject({
			platform: "railway",
			name: "Railway",
		})
		expect(await sourceOf("planetscale_connections", "ps1")).toMatchObject({
			platform: "planetscale",
			name: "PlanetScale acme",
		})
		expect(await sourceOf("oauth_connections", "cf1")).toMatchObject({
			platform: "cloudflare",
			name: "Acme",
		})
		expect(await sourceOf("vcs_installations", "v1")).toMatchObject({
			platform: "github",
			name: "GitHub acme",
		})

		// A PlanetScale-managed target sends as its connection; other OAuth providers own no source.
		expect(await owner("scrape_targets", "t3")).toBe(await owner("planetscale_connections", "ps1"))
		expect(await owner("oauth_connections", "psoauth")).toBeNull()
		expect(await owner("cloudflare_logpush_connectors", "l1")).toBe(
			await owner("oauth_connections", "cf1"),
		)
		expect(await owner("cloudflare_logpush_connectors", "l2")).toBeNull()

		// A source inserted the old way, without `kind`, still gets one.
		await pg.query(
			`INSERT INTO sources (id, org_id, name, platform, is_default, key_hash, created_at, updated_at)
			VALUES ('src_old', 'org_2', 'Old', 'nodejs', false, 'old-hash', $1, $1)`,
			[now],
		)
		expect((await pg.query("SELECT kind FROM sources WHERE id = 'src_old'")).rows).toEqual([
			{ kind: "token" },
		])

		// Deleting a source deletes the integration row that owns it.
		await pg.query("DELETE FROM sources WHERE id = $1", [await owner("railway_connections", "r1")])
		expect((await pg.query("SELECT id FROM railway_connections")).rows).toEqual([])
		// A Logpush job outlives its Cloudflare source, unlinked.
		await pg.query("DELETE FROM sources WHERE id = $1", [await owner("oauth_connections", "cf1")])
		expect(await owner("cloudflare_logpush_connectors", "l1")).toBeNull()
		await pg.close()
	}, 30_000)

	it("links what old code left unlinked before source_id becomes required", async () => {
		const pg = new PGlite()
		await pg.exec(readMigrationSqlBefore("source_ownership_contract"))

		const now = "2026-10-21T00:00:00.000Z"
		// Written the old way after the expand: no `kind`, no link.
		await pg.query(
			`INSERT INTO sources (id, org_id, name, platform, is_default, integration_id, created_at, updated_at) VALUES
				('src_gone', 'org_1', 'Deleted target', 'prometheus', false, 'gone', $1, $1),
				('src_t1', 'org_1', 'Target one', 'prometheus', false, 't1', $1, $1)`,
			[now],
		)
		await pg.query(
			`INSERT INTO scrape_targets (id, org_id, name, url, managed_by, created_at, updated_at) VALUES
				('t1', 'org_1', 'Target one', 'http://one', NULL, $1, $1),
				('t2', 'org_1', 'Target two', 'http://two', NULL, $1, $1),
				('t3', 'org_1', 'Old PlanetScale', 'http://ps', 'planetscale:ps_gone', $1, $1),
				('t4', 'org_1', 'PlanetScale', 'http://ps2', 'planetscale:ps_live', $1, $1)`,
			[now],
		)
		await pg.query(
			`INSERT INTO planetscale_connections (id, org_id, ps_organization, connected_by_user_id, created_at, updated_at)
			VALUES ('ps_live', 'org_1', 'acme', 'user_1', $1, $1)`,
			[now],
		)
		await pg.query(
			`INSERT INTO railway_connections (id, org_id, token_ciphertext, token_iv, token_tag, connected_by_user_id,
				created_at, updated_at)
			VALUES ('r1', 'org_1', 'x', 'x', 'x', 'user_1', $1, $1)`,
			[now],
		)

		await pg.exec(readMigrationSql("source_ownership_contract"))

		const owners = await pg.query<{
			id: string
			managed_by: string | null
			platform: string
			kind: string
		}>(
			`SELECT t.id, t.managed_by, s.platform, s.kind FROM scrape_targets t JOIN sources s ON s.id = t.source_id
			UNION ALL SELECT r.id, NULL, s.platform, s.kind FROM railway_connections r JOIN sources s ON s.id = r.source_id
			ORDER BY 1`,
		)
		expect(owners.rows).toEqual([
			{ id: "r1", managed_by: null, platform: "railway", kind: "integration" },
			// An existing source is kept; a target whose PlanetScale connection is gone becomes the user's.
			{ id: "t1", managed_by: null, platform: "prometheus", kind: "integration" },
			{ id: "t2", managed_by: null, platform: "prometheus", kind: "integration" },
			{ id: "t3", managed_by: null, platform: "prometheus", kind: "integration" },
			// A live connection linked in the same migration still takes its managed target along.
			{ id: "t4", managed_by: "planetscale:ps_live", platform: "planetscale", kind: "integration" },
		])
		expect((await pg.query("SELECT source_id FROM scrape_targets WHERE id = 't1'")).rows).toEqual([
			{ source_id: "src_t1" },
		])
		expect((await pg.query("SELECT id FROM sources WHERE id = 'src_gone'")).rows).toEqual([])
		const columns = await pg.query(
			"SELECT column_name FROM information_schema.columns WHERE table_name = 'sources' AND column_name IN ('is_default', 'integration_id')",
		)
		expect(columns.rows).toEqual([])
		await pg.close()
	}, 30_000)

	it("gives uptime rules a warning tier with the critical tier's destinations, once", async () => {
		const pg = new PGlite()
		await pg.exec(readMigrationSqlBefore("uptime_certificate_warning_tier"))
		const rule = (id: string, signalType: string, thresholds: unknown) =>
			pg.query(
				`INSERT INTO alert_rules (
					id, org_id, name, severity, signal_type, comparator, threshold, window_minutes,
					destination_ids_json, thresholds_json, query_spec_json, reducer, no_data_behavior,
					created_at, updated_at, created_by, updated_by
				) VALUES ($1, 'org_1', $1, 'critical', $2, 'gte', 1, 1, '["dest_a"]', $3, '{}', 'identity', 'skip',
					now(), now(), 'user_1', 'user_1')`,
				[id, signalType, thresholds === null ? null : JSON.stringify(thresholds)],
			)
		const critical = {
			severity: "critical",
			value: 1,
			upper: null,
			recoveryValue: null,
			destinationIds: ["dest_a"],
		}
		await rule("uptime_tiered", "uptime", [critical])
		await rule("uptime_legacy", "uptime", null)
		await rule("error_rate", "error_rate", [critical])

		const sql = readMigrationSql("uptime_certificate_warning_tier")
		await pg.exec(sql)
		await pg.exec(sql)

		const rows = await pg.query<{ id: string; threshold: number; thresholds_json: unknown }>(
			"SELECT id, threshold, thresholds_json FROM alert_rules ORDER BY id",
		)
		const warning = { ...critical, severity: "warning", value: 0.5 }
		expect(rows.rows).toEqual([
			{ id: "error_rate", threshold: 1, thresholds_json: [critical] },
			{ id: "uptime_legacy", threshold: 0.5, thresholds_json: [warning, critical] },
			{ id: "uptime_tiered", threshold: 0.5, thresholds_json: [warning, critical] },
		])
		await pg.close()
	}, 30_000)
})
