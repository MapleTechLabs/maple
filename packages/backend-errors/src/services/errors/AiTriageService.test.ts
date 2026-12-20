import { afterEach, assert, describe, it } from "@effect/vitest"
import { DateTime, ConfigProvider, Effect, Layer, Schema } from "effect"
import { OrgId } from "@maple/domain/http"
import * as PG from "@maple-dev/effect-orm/postgres"
import { AiTriageSettings } from "@maple/db/tables"
import { Database } from "@maple/backend-platform/DatabaseLive"
import { Env } from "@maple/backend-platform/Env"
import { cleanupTestDbs, createTestDb, type TestDb } from "@maple/backend-testing/test-pglite"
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
})
