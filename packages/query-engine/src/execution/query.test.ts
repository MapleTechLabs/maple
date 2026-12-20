import { assert, describe, it } from "@effect/vitest"
import { Effect, Schema, Option } from "effect"

import { rawCompiledQuery } from "../ch"
import { makeQueries } from "./query"

import { tenant, untaggedCompiled } from "./executor-test-support"

describe("makeWarehouseExecutor compiled-query defaults", () => {
	it.effect("decodes only the requested rows when a later row is invalid", () =>
		Effect.gen(function* () {
			const executor = makeQueries(
				() => Effect.succeed([{ c: "7" }, { c: "invalid" }]),
				() => Effect.die("unexpected capability lookup"),
			)
			const input = rawCompiledQuery<{ readonly c: number }>({
				reason: "test-fixture",
				justification: "Compare first-row and full-result decoding for the same response.",
				sql: "SELECT Duration AS c FROM traces WHERE OrgId = 'org_test'",
				tenantScope: "single-tenant",
				rowSchema: Schema.Struct({ c: Schema.FiniteFromString }),
			})
			assert.deepStrictEqual(yield* executor.compiledQueryFirst(tenant, input), Option.some({ c: 7 }))
			const error = yield* Effect.flip(executor.compiledQuery(tenant, input))
			assert.strictEqual(error._tag, "@maple/http/errors/WarehouseResultDecodeError")
		}),
	)
})

describe("compiled query scope", () => {
	it.effect("rejects scope mismatches before executing SQL", () =>
		Effect.gen(function* () {
			const queries = makeQueries(
				() => Effect.die("unexpected SQL"),
				() => Effect.die("unexpected probe"),
			)
			const cross = rawCompiledQuery({
				sql: "SELECT count() FROM logs",
				tenantScope: "cross-tenant",
				reason: "test-fixture",
				justification: "Exercise both sides of the tenant scope gate.",
			})
			const single = yield* Effect.flip(queries.compiledQuery(tenant, cross))
			const bounded = yield* Effect.flip(
				queries.compiledQueryBounded(tenant, cross, {
					responseLimits: { maxRows: 1, maxBytes: 100 },
				}),
			)
			const all = yield* Effect.flip(
				queries.crossOrgQuery(tenant, untaggedCompiled, { justification: "scope test" }),
			)
			for (const error of [single, bounded, all])
				assert.strictEqual(error._tag, "@maple/http/errors/WarehouseScopeError")
		}),
	)
})
