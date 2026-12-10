import { existsSync, readdirSync, readFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import * as PgliteClient from "@effect/sql-pglite/PgliteClient"
import type { PGlite } from "@electric-sql/pglite"
import * as Migrate from "@maple-dev/effect-orm/migrate"
import { Effect, Layer, Array as Arr, Record as Rec } from "effect"

// The folder keeps drizzle-kit's layout, `<timestamp>_<name>/migration.sql`: the deploy
// (alchemy) applies exactly those files. Migrations from the effect-orm baseline on are
// written by `effect-orm generate` (`effect-orm.config.ts`, `emit: "sql"`).

export const migrationsFolder = (): string => resolve(dirname(fileURLToPath(import.meta.url)), "../drizzle")

/** One `<timestamp>_<name>/migration.sql` folder per migration, in name order. */
export const listBundledMigrations = (): ReadonlyArray<{
	readonly name: string
	readonly sqlPath: string
}> => {
	const dir = migrationsFolder()
	return Arr.map(
		Arr.map(
			Arr.filter(readdirSync(dir, { withFileTypes: true }), (entry) => entry.isDirectory()),
			(entry) => entry.name,
		).sort(),
		(name) => ({ name, sqlPath: join(dir, name, "migration.sql") }),
	)
}

/**
 * The bundled migration SQL records without reading `snapshot.json`.
 * Used for applying and baselining migrations, where only SQL + folder-name order are needed.
 */
export const bundledSqlMigrations = Effect.suspend(() =>
	Migrate.fromRecord(
		Rec.fromEntries(
			Arr.map(listBundledMigrations(), ({ name, sqlPath }): [string, Migrate.MigrationInput] => [
				name,
				{
					migration: readFileSync(sqlPath, "utf8"),
					kind: "sql",
				},
			]),
		),
	),
)

/** The bundled migrations with snapshots attached, for schema analysis (`Kit.analyze`). */
export const bundledMigrations = Effect.suspend(() =>
	Migrate.fromRecord(
		Rec.fromEntries(
			Arr.map(listBundledMigrations(), ({ name, sqlPath }): [string, Migrate.MigrationInput] => {
				const snapshotPath = join(dirname(sqlPath), "snapshot.json")
				return [
					name,
					{
						migration: readFileSync(sqlPath, "utf8"),
						kind: "sql",
						...(existsSync(snapshotPath)
							? { snapshot: readFileSync(snapshotPath, "utf8") }
							: undefined),
					},
				]
			}),
		),
	),
)

/** Apply every bundled migration the database's effect-orm ledger lacks. */
export const migrateBundled = Effect.flatMap(bundledSqlMigrations, (migrations) =>
	Migrate.run({ migrations, dialect: "postgres", strict: true }),
)

/**
 * Applies the bundled migrations to an embedded PGlite instance.
 * Local-dev and test path only: prd is migrated by the deploy (`alchemy.run.ts`).
 */
export const runMigrations = (pglite: PGlite): Promise<ReadonlyArray<Migrate.AppliedMigration>> =>
	Effect.runPromise(
		migrateBundled.pipe(
			Effect.provide(
				Migrate.layerSqlClient().pipe(Layer.provide(PgliteClient.layer({ liveClient: pglite }))),
			),
		),
	)

let cachedMigrationsSql: string | undefined

/**
 * The bundled migration SQL, concatenated once in folder-name order. The test
 * harness keys its pre-migrated PGlite snapshot on a hash of this text, so any
 * new migration invalidates the snapshot automatically.
 */
export const readBundledMigrationsSql = (): string => {
	if (cachedMigrationsSql !== undefined) return cachedMigrationsSql
	const sql = Arr.join(
		Arr.map(listBundledMigrations(), ({ sqlPath }) => readFileSync(sqlPath, "utf8")),
		"\n",
	)
	cachedMigrationsSql = sql
	return sql
}
