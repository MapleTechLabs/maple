/**
 * The dashboard's D1 database: the collector's hourly rows and the read model the pages render.
 * Migrations come from `src/store/migrations`, applied by the deploy. Retained on removal: the
 * backfill is slow to rebuild.
 */
import { stageNamed } from "@maple/infra/cloudflare"
import * as Cloudflare from "@alchemy.run/cloudflare"
import * as RemovalPolicy from "alchemy/RemovalPolicy"
import { Effect } from "effect"

/** Relative to the repo root, where `alchemy.run.ts` runs. */
export const INTERNAL_MIGRATIONS_DIR = "apps/internal/src/store/migrations"

export const InternalDatabase = Cloudflare.D1.Database(
	"internal-db",
	stageNamed("internal").pipe(Effect.map((props) => ({ ...props, migrations: INTERNAL_MIGRATIONS_DIR }))),
).pipe(RemovalPolicy.retain())
