import { assert, describe, it } from "@effect/vitest"
import { OrgId, UserId } from "@maple/domain"
import type { TenantContext } from "@maple/domain/http"
import * as Policy from "@maple/domain/policy"
import { Effect } from "effect"
import { PromqlBadQueryError, PromqlExecutionError } from "../promql/PromqlQueryService"
import { executePromqlLabelValues } from "./query-promql"

const tenant: TenantContext = {
	orgId: OrgId.make("org_test"),
	userId: UserId.make("user_test"),
	roles: [],
	permissions: Policy.grantsOf([]),
	authMode: "self_hosted",
}
const window = { startTime: "2026-01-01 00:00:00", endTime: "2026-01-01 01:00:00" }
const query = { kind: "promqlLabelValues", source: "metrics", label: "job" } as const

describe("executePromqlLabelValues", () => {
	it.effect("passes a nonblank selector and UTC bounds to discovery and returns attribute rows", () =>
		Effect.gen(function* () {
			const match = 'requests_total{instance="a"}'
			const response = yield* executePromqlLabelValues(
				(reader, input) => {
					assert.strictEqual(reader, tenant)
					assert.deepStrictEqual(input, {
						name: "job",
						matches: [match],
						startMs: Date.UTC(2026, 0, 1),
						endMs: Date.UTC(2026, 0, 1, 1),
					})
					return Effect.succeed({ data: ["api"], warnings: [] })
				},
				tenant,
				window,
				{ ...query, match },
			)
			assert.deepStrictEqual(response.result, {
				kind: "attributeValues",
				source: "metrics",
				data: [{ value: "api", count: 0 }],
			})
		}),
	)

	it.effect("preserves the reason when translating PromQL errors", () =>
		Effect.gen(function* () {
			for (const [failure, message] of [
				[new PromqlBadQueryError({ message: "bad selector" }), "Invalid PromQL label values query"],
				[
					new PromqlExecutionError({ message: "limit reached" }),
					"PromQL label values query could not run",
				],
			] as const) {
				const error = yield* Effect.flip(
					executePromqlLabelValues(() => Effect.fail(failure), tenant, window, query),
				)
				assert.ok(error._tag === "@maple/http/errors/QueryEngineValidationError")
				assert.strictEqual(error.message, message)
				assert.deepStrictEqual(error.details, [failure.message])
			}
		}),
	)
})
