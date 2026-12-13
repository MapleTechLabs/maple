import { afterEach, assert, describe, it } from "@effect/vitest"
import { DateTime, ConfigProvider, Effect, Layer, Schema, String as Str, Clock } from "effect"
import { InvestigationFreeformSubject, InvestigationId, OrgId } from "@maple/domain/http"
import * as PG from "@maple-dev/effect-orm/postgres"
import { AiTriageSettings, Investigations } from "@maple/db/tables"
import { Database } from "@maple/backend/platform/DatabaseLive"
import { Env } from "@maple/backend/platform/Env"
import { cleanupTestDbs, createTestDb, type TestDb } from "@maple/backend/testing/test-pglite"
import { AiTriageService } from "./AiTriageService"

const createdDbs: TestDb[] = []

afterEach(() => cleanupTestDbs(createdDbs))

const testConfig = () =>
	ConfigProvider.layer(
		ConfigProvider.fromUnknown({
			PORT: "3472",
			MCP_PORT: "3473",
			TINYBIRD_HOST: "https://api.tinybird.co",
			TINYBIRD_TOKEN: "test-token",
			MAPLE_AUTH_MODE: "self_hosted",
			MAPLE_ROOT_PASSWORD: "test-root-password",
			MAPLE_DEFAULT_ORG_ID: "default",
			MAPLE_INGEST_KEY_ENCRYPTION_KEY: Buffer.alloc(32, 1).toString("base64"),
			MAPLE_INGEST_KEY_LOOKUP_HMAC_KEY: "maple-test-lookup-secret",
			INTERNAL_SERVICE_TOKEN: "test-internal-token",
		}),
	)

const makeLayer = () => {
	const testDb = createTestDb(createdDbs)
	return AiTriageService.layer.pipe(
		Layer.provideMerge(testDb.layer),
		Layer.provideMerge(Env.layer),
		Layer.provide(testConfig()),
	)
}

const asOrgId = Schema.decodeUnknownSync(OrgId)
const asInvestigationId = Schema.decodeUnknownSync(InvestigationId)
const SEED_SUBJECT = new InvestigationFreeformSubject({
	type: "freeform",
	title: "seed",
	prompt: "seed",
	contextRefs: [],
})
const ORG = asOrgId("org_triage_settings_test")

const seedSettings = (maxRunsPerDay: number, maxPassesPerDay: number) =>
	Effect.gen(function* () {
		const database = yield* Database
		yield* database.execute((db) =>
			db.run(
				PG.insertInto(AiTriageSettings).values({
					orgId: ORG,
					enabled: true,
					maxRunsPerDay,
					maxPassesPerDay,
					updatedAt: DateTime.nowUnsafe().epochMilliseconds,
				}),
			),
		)
	})

/**
 * Usage is one pass per started row. Seeding rows rather than driving the
 * enqueue path keeps the arithmetic under the test's control.
 */
const seedStartedRuns = (count: number, idOffset = 0) =>
	Effect.gen(function* () {
		const database = yield* Database
		const now = yield* Clock.currentTimeMillis
		yield* Effect.forEach(
			Array.from({ length: count }, (_, index) => index),
			(index) =>
				database.execute((db) =>
					db.run(
						PG.insertInto(Investigations).values({
							id: asInvestigationId(
								`00000000-0000-4000-8000-${Str.padStart(12, "0")(String(idOffset + index))}`,
							),
							orgId: ORG,
							status: "investigating",
							seededBy: "system",
							subjectJson: SEED_SUBJECT,
							startedAt: now,
							createdAt: now,
							updatedAt: now,
						}),
					),
				),
		)
	})

describe("AiTriageService.getSettings pause state", () => {
	it.effect("reports triage healthy while both ceilings have room", () =>
		Effect.gen(function* () {
			yield* seedSettings(50, 100)
			const doc = yield* (yield* AiTriageService).getSettings(ORG)
			assert.isFalse(doc.ordinaryPaused)
			assert.isFalse(doc.priorityPaused)
			assert.isNull(doc.pausedDimension)
			assert.isNull(doc.resumesAt)
		}).pipe(Effect.provide(makeLayer())),
	)

	/** The probe costs what a start spends: one pass. */
	it.effect("pauses ordinary triage once the ordinary slice is spent", () =>
		Effect.gen(function* () {
			// Ordinary slice of a 100-pass ceiling is 70. Land usage exactly on it:
			// 70 + 1 > 70 refuses an ordinary start while 70 + 1 <= 100 lets a critical through.
			yield* seedSettings(500, 100)
			yield* seedStartedRuns(70)
			const doc = yield* (yield* AiTriageService).getSettings(ORG)
			assert.strictEqual(doc.usage.passes, 70)
			assert.isTrue(doc.ordinaryPaused)
			assert.strictEqual(doc.pausedDimension, "passes_reserved")
			// The reserve is the whole point: criticals are still starting here.
			assert.isFalse(doc.priorityPaused)
			assert.isNotNull(doc.resumesAt)
		}).pipe(Effect.provide(makeLayer())),
	)

	it.effect("pauses priority triage too once the full ceiling is spent", () =>
		Effect.gen(function* () {
			yield* seedSettings(500, 100)
			yield* seedStartedRuns(100) // 100 + 1 > 100
			const doc = yield* (yield* AiTriageService).getSettings(ORG)
			assert.isTrue(doc.ordinaryPaused)
			assert.isTrue(doc.priorityPaused)
		}).pipe(Effect.provide(makeLayer())),
	)

	/**
	 * The runs ceiling carries the same reserve the passes ceiling does, so the
	 * two pause at different points. Ten runs leaves seven for ordinary work and
	 * three that only `high` and `critical` may spend.
	 */
	it.effect("pauses ordinary triage at the run reserve while priority still starts", () =>
		Effect.gen(function* () {
			yield* seedSettings(10, 10_000)
			yield* seedStartedRuns(7)
			const doc = yield* (yield* AiTriageService).getSettings(ORG)
			assert.strictEqual(doc.pausedDimension, "runs_reserved")
			assert.isTrue(doc.ordinaryPaused)
			assert.isFalse(doc.priorityPaused)
		}).pipe(Effect.provide(makeLayer())),
	)

	/**
	 * Telling an operator that urgent incidents are still covered while the whole
	 * ceiling is spent is worse than saying nothing, so `priorityPaused` has to
	 * flip even though the ordinary probe still reports the reserved dimension.
	 */
	it.effect("pauses every severity once the whole runs ceiling is spent", () =>
		Effect.gen(function* () {
			yield* seedSettings(10, 10_000)
			yield* seedStartedRuns(10)
			const doc = yield* (yield* AiTriageService).getSettings(ORG)
			assert.isTrue(doc.ordinaryPaused)
			assert.isTrue(doc.priorityPaused)
		}).pipe(Effect.provide(makeLayer())),
	)
})
