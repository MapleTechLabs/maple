import { assert, describe, it } from "@effect/vitest"
import { Effect, Option, Redacted, Schema } from "effect"
import { OrgId, WarehouseConfigError, WarehouseDataScopeError } from "@maple/domain/http"
import { DEFAULT_READ_HORIZON } from "@maple/backend/services/retention/RetentionService"
import { CurrentDataScope, CurrentRetentionHorizon } from "./data-scope"
import { resolveManagedConfig } from "./managed-config"
import type { RouteCredentials } from "./route-credentials"
import { makeResolveRoute } from "./route-resolution"
import { makeTenant } from "./warehouse-query-test-support"

const env: RouteCredentials["env"] = {
	TINYBIRD_HOST: "https://tinybird.example",
	TINYBIRD_TOKEN: Redacted.make("shared"),
	TINYBIRD_SIGNING_KEY: Option.some(Redacted.make("signing-key")),
	CLICKHOUSE_URL: Option.some("https://gateway.example/"),
	CLICKHOUSE_PROVIDER: "tinybird",
	CLICKHOUSE_USER: "reader",
	CLICKHOUSE_PASSWORD: Option.none(),
	CLICKHOUSE_DATABASE: "default",
	CLICKHOUSE_ACCESS_CLIENT_ID: Option.none(),
	CLICKHOUSE_ACCESS_CLIENT_SECRET: Option.none(),
	MAPLE_AUTH_MODE: "clerk",
}

it.effect("managed warehouse config", () =>
	Effect.gen(function* () {
		// only the gateway falls back to the Tinybird token
		const gateway = yield* resolveManagedConfig(env)
		const vanilla = yield* resolveManagedConfig({ ...env, CLICKHOUSE_PROVIDER: "clickhouse" })
		const connection = {
			url: "https://gateway.example",
			username: "reader",
			database: "default",
		}
		assert.deepStrictEqual(gateway.config, {
			...connection,
			kind: "tinybird-gateway",
			password: "shared",
		})
		assert.deepStrictEqual(vanilla.config, { ...connection, kind: "clickhouse", password: "" })

		// rejects malformed or credential-bearing URLs
		yield* Effect.forEach(
			["not-a-url", "https://reader:password@gateway.example"],
			(url) =>
				Effect.gen(function* () {
					const error = yield* Effect.flip(
						resolveManagedConfig({ ...env, CLICKHOUSE_URL: Option.some(url) }),
					)
					assert.instanceOf(error, WarehouseConfigError)
					assert.strictEqual(error.pipeName, "resolveManagedConfig")
					assert.notInclude(error.message, url)
				}),
			{ discard: true },
		)
	}),
)

describe("route selection", () => {
	const tenant = makeTenant()
	const credentials = {
		env,
		orgClickHouseSettings: { resolveRuntimeConfig: () => Effect.succeedNone },
		orgTokens: { getOrgReadToken: () => Effect.die("unexpected token request") },
		retention: { readHorizon: () => Effect.die("unexpected retention request") },
	}
	const scope = { kind: "tenant", sql: "SELECT 1 FROM traces" } as const
	it.effect("skips the override lookup for writes and tenant reads on the ingest route", () =>
		Effect.gen(function* () {
			const route = makeResolveRoute({
				...credentials,
				orgClickHouseSettings: {
					resolveRuntimeConfig: () => Effect.die("unexpected override lookup"),
				},
				orgTokens: { getOrgReadToken: () => Effect.succeed("scoped") },
			})
			const write = yield* route(tenant, "ingest", "insert")
			const read = yield* route(tenant, "ingest", "read", scope)
			assert.deepStrictEqual(write, {
				source: "managed",
				clientCacheKey: "write:managed",
				config: { kind: "tinybird", host: env.TINYBIRD_HOST, token: "shared" },
			})
			assert.deepStrictEqual(read, {
				source: "org-jwt",
				clientCacheKey: "ingest-read:org_test",
				config: { kind: "tinybird", host: env.TINYBIRD_HOST, token: "scoped" },
			})
		}),
	)

	it.effect("keeps a namespace-limited token and cache partition separate for each scope", () =>
		Effect.gen(function* () {
			const route = makeResolveRoute({
				...credentials,
				orgTokens: {
					getOrgReadToken: (_, use, statement, filters) => {
						assert.strictEqual(use, "trusted-read")
						assert.strictEqual(statement, scope.sql)
						return Effect.succeed(filters?.get("traces") ?? "unrestricted")
					},
				},
			})
			const read = route(tenant, "read", "test", scope)
			const limited = (namespace: string) =>
				Effect.provideService(read, CurrentDataScope, { _tag: "Namespaces", namespaces: [namespace] })
			const a = yield* limited("a")
			const b = yield* limited("b")
			const all = yield* read
			assert.notStrictEqual(a.clientCacheKey, b.clientCacheKey)
			assert.notStrictEqual(a.clientCacheKey, all.clientCacheKey)
			for (const [result, password] of [
				[a, "ResourceAttributes['service.namespace'] IN ('a')"],
				[b, "ResourceAttributes['service.namespace'] IN ('b')"],
				[all, "unrestricted"],
			] as const) {
				assert.strictEqual(result.config.kind, "tinybird-gateway")
				if (result.config.kind === "tinybird-gateway")
					assert.strictEqual(result.config.password, password)
			}
		}),
	)

	it.effect("rejects an unfilterable join before requesting credentials", () =>
		Effect.gen(function* () {
			const route = makeResolveRoute(credentials)
			const error = yield* route(tenant, "read", "test", {
				kind: "tenant",
				sql: "SELECT 1 FROM traces JOIN session_replays USING (TraceId)",
			}).pipe(
				Effect.provideService(CurrentDataScope, { _tag: "Namespaces", namespaces: ["a"] }),
				Effect.flip,
			)
			assert.instanceOf(error, WarehouseDataScopeError)
			assert.include(error.message, "session_replays")
		}),
	)

	it.effect("honors CurrentRetentionHorizon on warmRoute for the matching org only", () =>
		Effect.gen(function* () {
			let retentionCalls = 0
			const route = makeResolveRoute({
				...credentials,
				retention: {
					readHorizon: () =>
						Effect.sync(() => {
							retentionCalls += 1
							return DEFAULT_READ_HORIZON
						}),
				},
			})

			// Pinned for this org: warmRoute skips re-reading retention.readHorizon.
			yield* route(tenant, "read", "warmRoute").pipe(
				Effect.provideService(
					CurrentRetentionHorizon,
					Option.some({ orgId: tenant.orgId, horizon: DEFAULT_READ_HORIZON }),
				),
			)
			assert.strictEqual(retentionCalls, 0)

			// Pinned for a different org: warmRoute still reads retention.readHorizon for this org.
			const otherTenant = { ...tenant, orgId: Schema.decodeSync(OrgId)("org_other") }
			yield* route(otherTenant, "read", "warmRoute").pipe(
				Effect.provideService(
					CurrentRetentionHorizon,
					Option.some({ orgId: tenant.orgId, horizon: DEFAULT_READ_HORIZON }),
				),
			)
			assert.strictEqual(retentionCalls, 1)
		}),
	)
})
