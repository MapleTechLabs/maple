import { DateTime, Effect, Schema, Tracer } from "effect"
import { OrgId, UserId } from "@maple/domain"
import { compileUnsafe, listRuleChecksQuery, rawCompiledQuery } from "../ch"
import { warehouseDriverFailure } from "./driver-error"
import type {
	ExecutionTenant,
	ResolvedWarehouseConfig,
	WarehouseExecutorDeps,
	WarehouseSqlClient,
} from "./ports"

export const tenant: ExecutionTenant = {
	orgId: Schema.decodeSync(OrgId)("org_test"),
	userId: Schema.decodeSync(UserId)("user_test"),
	authMode: "system",
}

export const makeRecordingTracer = () => {
	const spans: Array<Tracer.NativeSpan> = []
	const tracer = Tracer.make({
		span(options) {
			const span = new Tracer.NativeSpan(options)
			spans.push(span)
			return span
		},
	})
	return { spans, tracer }
}

// A per-org BYO read override (the read path) vs the managed Tinybird ingest
// pipeline (the write path). alert_checks rows only ever land in the latter.
export const clickhouseConfig: ResolvedWarehouseConfig = {
	kind: "clickhouse",
	url: "https://byo.example.com",
	username: "default",
	password: "secret",
	database: "maple",
}
export const tinybirdConfig: ResolvedWarehouseConfig = {
	kind: "tinybird",
	host: "https://api.tinybird.co",
	token: "tb_token",
}
export const tinybirdGatewayConfig: ResolvedWarehouseConfig = {
	...clickhouseConfig,
	kind: "tinybird-gateway",
}
export const chdbConfig: ResolvedWarehouseConfig = {
	...clickhouseConfig,
	kind: "chdb",
}

// listRuleChecksQuery declares .route("ingest") at its definition —
// alert_checks only exists in the managed ingest pipeline.
const compiledSince = DateTime.makeUnsafe("2026-01-01T00:00:00Z")
export const compiled = compileUnsafe(listRuleChecksQuery({ limit: 1, since: compiledSince }), {
	orgId: OrgId.make("org_test"),
	ruleId: "rule_test",
	since: compiledSince,
})
const _ingestRouteIsPartOfTheCompiledType: "ingest" = compiled.route

// The old `sqlQuery(tenant, sql)` entry point took a raw string; scope now
// travels on the compiled query, so these execution/span/retry tests wrap their
// SQL in a compiled value that declares it.
export const scoped = (sql: string) =>
	rawCompiledQuery<Record<string, unknown>>({
		sql,
		tenantScope: "single-tenant",
		reason: "test-fixture",
		justification: "Synthetic SQL asserting executor behaviour, not a product query.",
	})

// A plain query with no routing declaration follows the default read route.
export const untaggedCompiled = rawCompiledQuery<{ readonly c: number }>({
	reason: "test-fixture",
	justification: "Synthetic SQL asserting executor/compile behaviour, not a product query.",
	sql: "SELECT count() AS c FROM traces WHERE OrgId = 'org_test'\nFORMAT JSON",
	tenantScope: "single-tenant",
})

// Records the backend each constructed client was wired to, so a test can assert
// which route the executor resolved through. Models a BYO-CH org: reads and raw
// SQL hit the org's ClickHouse, ingest hits the managed Tinybird pipeline.
export const makeDeps = (createdKinds: Array<ResolvedWarehouseConfig["kind"]>): WarehouseExecutorDeps => ({
	createClient: (config) =>
		Effect.sync(() => {
			createdKinds.push(config.kind)
			const client: WarehouseSqlClient = {
				sql: () => Effect.succeed({ data: [] }),
				insert: () => Effect.void,
			}
			return client
		}),
	resolveRoute: (_tenant, purpose) =>
		Effect.succeed(
			purpose === "ingest"
				? { source: "managed" as const, config: tinybirdConfig, clientCacheKey: "write:managed" }
				: {
						source: "org-byo" as const,
						config: clickhouseConfig,
						clientCacheKey: purpose === "raw" ? "raw:org_test" : "read:org_test",
					},
		),
})

export const makeRecordingDeps = (
	resolved: { config: ResolvedWarehouseConfig; clientCacheKey: string },
	sqls: Array<string>,
): WarehouseExecutorDeps => ({
	createClient: () =>
		Effect.succeed({
			sql: (statement) =>
				Effect.try({
					try: () => {
						sqls.push(statement.text)
						return { data: [] }
					},
					catch: warehouseDriverFailure,
				}),
			insert: () => Effect.void,
		}),
	resolveRoute: (_tenant, purpose) =>
		Effect.succeed({
			source: "managed" as const,
			config: resolved.config,
			clientCacheKey: purpose === "raw" ? "raw:org_test" : resolved.clientCacheKey,
		}),
})
