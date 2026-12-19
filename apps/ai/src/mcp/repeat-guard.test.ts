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

/** A tool run that counts how often it actually executed. */
const counted = (outcome: Effect.Effect<McpToolResult, McpQueryBudgetError>) =>
	Effect.gen(function* () {
		const runs = yield* Ref.make(0)
		return { runs, run: Ref.update(runs, (n) => n + 1).pipe(Effect.andThen(outcome)) }
	})

const timeout = (setting = "max_execution_time") =>
	new McpQueryBudgetError({ message: "The query ran past its time limit.", pipeName: "run_sql", setting })

describe("guardRepeats", () => {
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
