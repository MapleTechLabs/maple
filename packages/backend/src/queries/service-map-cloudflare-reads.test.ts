import * as Policy from "@maple/domain/policy"
import { afterEach, describe, expect, it } from "@effect/vitest"
import { Effect, Option, Schema, String as Str } from "effect"
import { ServiceCloudflareStatsRequest, type TenantContext } from "@maple/domain/http"
import { OrgId, UserId } from "@maple/primitives"
import { compiledQueryOf, type CompiledQueryInput } from "@maple/query-engine/execution"
import { WarehouseQueryService } from "@maple/backend/services/warehouse/WarehouseQueryService"
import {
	QueryEngineService,
	type QueryEngineServiceApi,
} from "@maple/backend/services/warehouse/QueryEngineService"
import {
	cleanupTestDbs,
	createTestDb,
	executeSql,
	makeSwitchableDatabase,
	type TestDb,
} from "@maple/backend/testing/test-pglite"
import { makeWarehouseServiceStub } from "@maple/backend/testing/warehouse-test-support"
import { ServiceMapCloudflareReads } from "./service-map-cloudflare-reads"

const trackedDbs: TestDb[] = []
afterEach(() => cleanupTestDbs(trackedDbs))

const ORG = "org_cf_map"
const OTHER_ORG = "org_cf_map_other"

const tenant: TenantContext = {
	orgId: Schema.decodeSync(OrgId)(ORG),
	userId: Schema.decodeSync(UserId)("user_cf_map"),
	roles: [],
	permissions: Policy.grantsOf([]),
	authMode: "self_hosted",
}

const request = new ServiceCloudflareStatsRequest({
	startTime: "2026-11-29 00:00:00",
	endTime: "2026-11-30 00:00:00",
})

const COUNTERS = [{ serviceName: "cloudflare-worker/api", requests: 120, errorCount: 3 }]
const LATENCY = [{ serviceName: "cloudflare-worker/api", latencyP99Ms: 41, cpuP99Ms: 7 }]

/** A warehouse answering the counter and latency reads, recording every statement it ran. */
const makeWarehouse = () => {
	const statements: string[] = []
	const decode = (compiled: CompiledQueryInput<unknown>) => {
		const query = compiledQueryOf(compiled)
		statements.push(query.sql)
		const rows = Str.includes("FROM metrics_gauge")(query.sql) ? LATENCY : COUNTERS
		return query.decodeRows(rows).pipe(Effect.orDie)
	}
	const warehouse = makeWarehouseServiceStub({
		// SAFETY: these reads hand the stub a plain compiled query, never a capability compile.
		compiledQuery: ((_tenant: unknown, compiled: CompiledQueryInput<unknown>) =>
			decode(compiled)) as never,
		// SAFETY: as above.
		compiledQueryFirst: ((_tenant: unknown, compiled: CompiledQueryInput<unknown>) =>
			decode(compiled).pipe(Effect.map((decoded) => Option.fromNullishOr(decoded[0])))) as never,
	})
	return { warehouse, statements }
}

const queryEngine: QueryEngineServiceApi = {
	execute: () => Effect.die("execute is not used by these reads"),
	evaluate: () => Effect.die("evaluate is not used by these reads"),
	evaluateSeries: () => Effect.die("evaluateSeries is not used by these reads"),
	cachedDirect: (_tenant, _route, _payload, effect) => effect,
}

const insertConnection = (testDb: TestDb, orgId: string, provider: string, revoked = false) =>
	Effect.promise(() =>
		executeSql(
			testDb,
			`INSERT INTO oauth_connections (id, org_id, provider, external_user_id, connected_by_user_id,
			   access_token_ciphertext, access_token_iv, access_token_tag, revoked_at, created_at, updated_at)
			 VALUES ($1, $2, $3, 'acct', 'user_cf_map', 'c', 'i', 't', $4::timestamptz, now(), now())`,
			[`${orgId}_${provider}`, orgId, provider, revoked ? "2026-11-20T00:00:00Z" : null],
		),
	)

const makeHarness = Effect.gen(function* () {
	const { warehouse, statements } = makeWarehouse()
	const reads = yield* ServiceMapCloudflareReads.make.pipe(
		Effect.provideService(WarehouseQueryService, warehouse),
		Effect.provideService(QueryEngineService, queryEngine),
	)
	return { reads, statements }
})

const MERGED = [
	{ serviceName: "cloudflare-worker/api", requests: 120, errorCount: 3, latencyP99Ms: 41, cpuP99Ms: 7 },
]

describe("makeServiceMapCloudflareReads", () => {
	it.effect("answers empty without asking the warehouse when the org has no Cloudflare connection", () => {
		const testDb = createTestDb(trackedDbs)
		return Effect.gen(function* () {
			yield* insertConnection(testDb, OTHER_ORG, "cloudflare")
			yield* insertConnection(testDb, ORG, "github")
			const { reads, statements } = yield* makeHarness
			expect(yield* reads.serviceCloudflareStats(tenant, request)).toEqual([])
			expect(statements).toEqual([])
		}).pipe(Effect.provide(testDb.layer))
	})

	it.effect("reads and merges the Worker stats for an org with a Cloudflare connection", () => {
		const testDb = createTestDb(trackedDbs)
		return Effect.gen(function* () {
			yield* insertConnection(testDb, ORG, "cloudflare")
			const { reads, statements } = yield* makeHarness
			expect(yield* reads.serviceCloudflareStats(tenant, request)).toEqual(MERGED)
			expect(statements).toHaveLength(2)
		}).pipe(Effect.provide(testDb.layer))
	})

	it.effect("still reads for a revoked grant, whose older points may sit in the window", () => {
		const testDb = createTestDb(trackedDbs)
		return Effect.gen(function* () {
			yield* insertConnection(testDb, ORG, "cloudflare", true)
			const { reads } = yield* makeHarness
			expect(yield* reads.serviceCloudflareStats(tenant, request)).toEqual(MERGED)
		}).pipe(Effect.provide(testDb.layer))
	})

	it.effect("falls back to the warehouse read when the connection lookup fails", () => {
		const testDb = createTestDb(trackedDbs)
		const switchable = makeSwitchableDatabase(testDb)
		switchable.state.down = true
		return Effect.gen(function* () {
			const { reads } = yield* makeHarness
			expect(yield* reads.serviceCloudflareStats(tenant, request)).toEqual(MERGED)
		}).pipe(Effect.provide(switchable.layer))
	})
})
