/**
 * Runs the real collector locally: prod Tinybird through the same scoped read JWT the deploy signs,
 * a local SQLite D1, and Postgres SQL on PGlite with Maple's migrations (schema only, no rows).
 * Writes the rendered inventory page. Read-only against prod.
 *
 *   infisical run --env prod -- bun run collect:local <out.html> [fires=12] [maxQueries=200]
 */
import { PGlite } from "@electric-sql/pglite"
import { runMigrations } from "@maple/db/migrate"
import { tinybirdReadJwt } from "@maple/infra/secret-slot-keys"
import { Array as Arr, Clock, Config, Console, Effect, Layer, Number as Num } from "effect"
import { FetchHttpClient } from "effect/http"
import { writeFile } from "node:fs/promises"
import { PgQueryError, PgReader, runCollector } from "../src/collector/index.ts"
import { internalReadJwtPayload } from "../src/resources/tinybird-scopes.ts"
import { readInventory } from "../src/store/index.ts"
import { SqliteD1 } from "../src/store/testing/sqlite-d1-test-support.ts"
import { renderInventoryPage } from "../src/ui/index.ts"

const LOCAL_JWT_TTL_SECONDS = 3600

const [out = "inventory.html", fires = "12", maxQueries = "200"] = process.argv.slice(2)

const pgliteReader = Effect.gen(function* () {
	const pglite = yield* Effect.promise(() => PGlite.create())
	yield* Effect.promise(() => runMigrations(pglite))
	return PgReader.of({
		query: (sql, params) =>
			Effect.tryPromise({
				try: () => pglite.query<Record<string, unknown>>(sql, [...params]),
				catch: (cause) => new PgQueryError({ message: String(cause) }),
			}).pipe(Effect.map((result) => result.rows)),
	})
})

const program = Effect.gen(function* () {
	const signingKey = yield* Config.Redacted("TINYBIRD_SIGNING_KEY")
	const workspaceId = yield* Config.String("TINYBIRD_WORKSPACE_ID")
	const internalOrgId = yield* Config.String("MAPLE_INTERNAL_ORG_ID")
	const tinybirdHost = yield* Config.String("TINYBIRD_HOST")
	const nowMs = yield* Clock.currentTimeMillis
	const nowSeconds = Math.floor(Num.multiply(nowMs, 0.001))
	// A laptop mint lives one hour, not the deploy's 90 days.
	const jwt = tinybirdReadJwt(signingKey, {
		...internalReadJwtPayload({ workspaceId, internalOrgId, nowSeconds }),
		exp: Num.sum(nowSeconds, LOCAL_JWT_TTL_SECONDS),
	})
	const db = new SqliteD1()
	const config = { tinybirdHost, tinybirdToken: jwt.value, internalOrgId }

	yield* Effect.forEach(
		Arr.range(1, Number(fires)),
		(fire) =>
			Effect.gen(function* () {
				const started = yield* Clock.currentTimeMillis
				yield* runCollector(db, config, { maxQueries: Number(maxQueries), maxFireMs: 600_000 })
				const run = db.sqlite
					.prepare(
						"SELECT status, hours_collected, error FROM collector_runs ORDER BY id DESC LIMIT 1",
					)
					.get()
				const finished = yield* Clock.currentTimeMillis
				yield* Console.log(`fire ${fire} in ${Num.subtract(finished, started)} ms:`, run)
			}),
		{ discard: true },
	)

	const view = yield* readInventory(db)
	yield* Console.log(`active orgs 30d: ${view.activeOrgs[30]}, paying: ${view.payingOrgs}`)
	yield* Effect.forEach(
		view.features,
		(feature) =>
			Console.log(
				`${feature.tier.padEnd(5)} ${String(feature.windows[30].orgs).padStart(3)} ${feature.def.key}`,
			),
		{ discard: true },
	)
	const html = yield* renderInventoryPage(view, { window: 30 })
	yield* Effect.promise(() => writeFile(out, html))
	yield* Console.log(`wrote ${out}`)
})

void program.pipe(
	Effect.provide([FetchHttpClient.layer, Layer.effect(PgReader, pgliteReader)]),
	Effect.runPromise,
)
