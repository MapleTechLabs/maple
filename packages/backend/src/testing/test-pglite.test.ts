import { statSync } from "node:fs"
import { Effect } from "effect"
import { afterEach, describe, expect, inject, it } from "vitest"
import { buildPgliteSnapshot, snapshotPath } from "../../test/pglite-snapshot"
import { cleanupTestDbs, createTestDb, makeReusableTestDb, useFreshTestDb, type TestDb } from "./test-pglite"

const insertDestination = (db: TestDb) =>
	db.pglite.exec(`
			INSERT INTO alert_destinations (id, org_id, name, type, config_json, secret_ciphertext, secret_iv, secret_tag, created_at, updated_at, created_by, updated_by)
			VALUES ('d1', 'org', 'Inbox', 'email', '{}'::jsonb, '', '', '', now(), now(), 'u', 'u');
		`)

const databases: TestDb[] = []
afterEach(() => cleanupTestDbs(databases))

describe("PGlite test fixture", () => {
	it("reuses the snapshot selected by global setup without rewriting it", async () => {
		expect(inject("pgliteSnapshot")).toBe(snapshotPath)
		const before = statSync(snapshotPath)
		await buildPgliteSnapshot()
		expect(statSync(snapshotPath).mtimeMs).toBe(before.mtimeMs)
	})

	it("shares only fixture bytes, not rows, DDL, or connection state", async () => {
		const first = createTestDb(databases)
		await first.pglite.exec(`
			CREATE TABLE fixture_isolation (value text);
			INSERT INTO fixture_isolation VALUES ('first');
			CREATE TEMP TABLE fixture_temp (value text);
			SET application_name = 'first';
		`)
		const second = createTestDb(databases)
		const result = await second.pglite.query<{
			persistent: string | null
			temporary: string | null
			application: string
		}>(`SELECT to_regclass('fixture_isolation')::text AS persistent,
			to_regclass('fixture_temp')::text AS temporary,
			current_setting('application_name') AS application`)
		expect(result.rows).toEqual([{ persistent: null, temporary: null, application: "" }])
		expect((await first.pglite.query("SELECT * FROM fixture_isolation")).rows).toEqual([
			{ value: "first" },
		])
	})

	it("empties every table but the migration ledger on each fresh, and keeps the schema", async () => {
		const reusable = makeReusableTestDb()
		databases.push(reusable.db)
		const db = await Effect.runPromise(reusable.fresh)
		const migrations = await db.pglite.query<{ n: number }>(
			"SELECT count(*)::int AS n FROM _effect_orm_migrations",
		)
		await insertDestination(db)
		await db.pglite.exec(`
			CREATE TABLE fixture_identity (id bigint generated always as identity);
			SELECT nextval('fixture_identity_id_seq');
		`)
		await Effect.runPromise(reusable.fresh)
		const left = await db.pglite.query<{ n: number }>("SELECT count(*)::int AS n FROM alert_destinations")
		const kept = await db.pglite.query<{ n: number }>(
			"SELECT count(*)::int AS n FROM _effect_orm_migrations",
		)
		expect(left.rows).toEqual([{ n: 0 }])
		const next = await db.pglite.query("INSERT INTO fixture_identity DEFAULT VALUES RETURNING id::int")
		expect(next.rows).toEqual([{ id: 1 }])
		expect(kept.rows).toEqual(migrations.rows)
		expect(migrations.rows[0]?.n ?? 0).toBeGreaterThan(0)
	})
})

describe("sequential database fixture", () => {
	const freshDb = useFreshTestDb()

	it("keeps a second harness independent while the first is still in use", async () => {
		const first = freshDb()
		const second = freshDb()
		await insertDestination(second)
		expect((await first.pglite.query("SELECT id FROM alert_destinations")).rows).toEqual([])
	})
})
