import { PGlite } from "@electric-sql/pglite"
import { runMigrations } from "@maple/db/migrate"
import { Effect, Layer } from "effect"
import { Database } from "@maple/backend-platform/DatabaseLive"
import { makeDatabaseFromInstance } from "./DatabasePgliteLive"

/**
 * A migrated embedded Postgres at `dataDir` (kept between runs), as the app's `Database`. For local
 * sandboxes that run real routes and services without Docker; never for a deployed app.
 */
export const openLocalPglite = async (dataDir: string) => {
	const pglite = new PGlite(dataDir)
	await runMigrations(pglite)
	return {
		layer: Layer.effect(Database, makeDatabaseFromInstance(pglite).pipe(Effect.orDie)),
		close: () => pglite.close(),
	}
}
