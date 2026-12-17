import { describe, expect, it } from "@effect/vitest"
import { makeEdgeCacheService, makeMemoryBackend } from "@maple/cache"
import type { TenantContext } from "@maple/domain/http"
import * as Policy from "@maple/domain/policy"
import { OrgId, UserId } from "@maple/primitives"
import { Effect, Exit, Option, Ref, Schema } from "effect"
import { guardRepeats, repeatKey } from "./repeat-guard"
import { McpQueryBudgetError, type McpToolResult } from "./tools/types"

const TENANT: TenantContext = {
	orgId: Schema.decodeSync(OrgId)("org_test"),
	userId: Schema.decodeSync(UserId)("user_test"),
	roles: [],
	permissions: Policy.grantsOf([]),
	authMode: "self_hosted",
}

const SQL = { sql: "SELECT 1", start_time: "2026-12-17 10:00:00" }

const ok = (text: string): McpToolResult => ({ content: [{ type: "text", text }] })

/** A tool run that counts how often it actually executed. */
const counted = (outcome: Effect.Effect<McpToolResult, McpQueryBudgetError>) =>
	Effect.gen(function* () {
		const runs = yield* Ref.make(0)
		return { runs, run: Ref.update(runs, (n) => n + 1).pipe(Effect.andThen(outcome)) }
	})

const timeout = (setting = "max_execution_time") =>
	new McpQueryBudgetError({ message: "The query ran past its time limit.", pipeName: "run_sql", setting })

describe("guardRepeats", () => {
	it.effect("answers an identical call from the first one's result without running it", () =>
		Effect.gen(function* () {
			const cache = makeEdgeCacheService(makeMemoryBackend())
			const { runs, run } = yield* counted(Effect.succeed(ok("1 row")))
			yield* guardRepeats(cache, TENANT, "run_sql", SQL, "mcp")(run)
			// Key order differs; it is the same call.
			const second = yield* guardRepeats(
				cache,
				TENANT,
				"run_sql",
				{ start_time: SQL.start_time, sql: SQL.sql },
				"mcp",
			)(run)

			expect(yield* Ref.get(runs)).toBe(1)
			expect(second.content[0]?.text).toBe("1 row")
			expect(second.content[1]?.text).toContain("Same answer as the identical call")
		}),
	)

	it.effect("refuses an identical call that just hit its time limit, without running it", () =>
		Effect.gen(function* () {
			const cache = makeEdgeCacheService(makeMemoryBackend())
			const { runs, run } = yield* counted(Effect.fail(timeout()))
			yield* Effect.exit(guardRepeats(cache, TENANT, "run_sql", SQL, "mcp")(run))
			const second = yield* Effect.exit(guardRepeats(cache, TENANT, "run_sql", SQL, "mcp")(run))

			expect(yield* Ref.get(runs)).toBe(1)
			expect(Exit.isFailure(second)).toBe(true)
			if (Exit.isFailure(second)) {
				expect(String(second.cause)).toContain("This exact call hit its query limit")
			}
		}),
	)

	it.effect("runs a changed call, and a repeat after a limit that depends on load", () =>
		Effect.gen(function* () {
			const cache = makeEdgeCacheService(makeMemoryBackend())
			const failing = yield* counted(Effect.fail(timeout()))
			yield* Effect.exit(guardRepeats(cache, TENANT, "run_sql", SQL, "mcp")(failing.run))
			yield* Effect.exit(
				guardRepeats(cache, TENANT, "run_sql", { ...SQL, sql: "SELECT 2" }, "mcp")(failing.run),
			)
			expect(yield* Ref.get(failing.runs)).toBe(2)

			const busy = yield* counted(Effect.fail(timeout("max_threads")))
			yield* Effect.exit(guardRepeats(cache, TENANT, "query_data", {}, "mcp")(busy.run))
			yield* Effect.exit(guardRepeats(cache, TENANT, "query_data", {}, "mcp")(busy.run))
			expect(yield* Ref.get(busy.runs)).toBe(2)
		}),
	)

	it.effect("never reuses an in-band error result, nor guards a tool outside the warehouse reads", () =>
		Effect.gen(function* () {
			const cache = makeEdgeCacheService(makeMemoryBackend())
			const failed = yield* counted(Effect.succeed({ ...ok("bad"), isError: true }))
			yield* guardRepeats(cache, TENANT, "run_sql", SQL, "mcp")(failed.run)
			yield* guardRepeats(cache, TENANT, "run_sql", SQL, "mcp")(failed.run)
			expect(yield* Ref.get(failed.runs)).toBe(2)

			const write = yield* counted(Effect.succeed(ok("done")))
			yield* guardRepeats(cache, TENANT, "manage_slo", { action: "delete" }, "mcp")(write.run)
			yield* guardRepeats(cache, TENANT, "manage_slo", { action: "delete" }, "mcp")(write.run)
			expect(yield* Ref.get(write.runs)).toBe(2)
		}),
	)

	it("keys on everything that decides what a caller may see", () => {
		const key = (tenant: TenantContext, surface: "mcp" | "chat" = "mcp") =>
			Option.getOrThrow(repeatKey(tenant, "run_sql", SQL, surface))
		const base = key(TENANT)
		expect(key({ ...TENANT, namespaces: ["checkout"] })).not.toBe(base)
		expect(key({ ...TENANT, scopes: ["telemetry:read"] })).not.toBe(base)
		expect(key({ ...TENANT, userId: Schema.decodeSync(UserId)("user_other") })).not.toBe(base)
		expect(key(TENANT, "chat")).not.toBe(base)
	})
})
