import { afterEach, describe, expect, it } from "@effect/vitest"
import * as Policy from "@maple/domain/policy"
import { Array as Arr, ConfigProvider, Effect, Layer, Schema } from "effect"
import { TestClock } from "effect/testing"
import { OrgId, UserId } from "@maple/domain/http"
import { Env } from "@maple/backend/platform/Env"
import { EdgeCacheServiceLive } from "@maple/backend/platform/CacheBackendLive"
import { cleanupTestDbs, createTestDb, type TestDb } from "@maple/backend/testing/test-pglite"
import {
	PromqlBadQueryError,
	PromqlQueryService,
	type PromqlQuery,
} from "@maple/backend/services/promql/PromqlQueryService"
import { CurrentMcpTenant } from "../tenant"
import { renderToolDoc } from "../lib/tool-doc"
import { capSeries, type PromqlResult } from "../lib/promql-result"
import { registerQueryPromqlTool } from "./query-promql"
import type { McpToolError, McpToolRegistrar } from "./types"
import { ignoreFamily } from "./types"
import type { McpToolRequirements } from "./runtime-services"
import type { ToolDoc } from "../lib/tool-doc"
import { unimplementedMcpToolServices } from "../../../test/mcp/unimplemented-tool-services"

const trackedDbs: TestDb[] = []
afterEach(() => cleanupTestDbs(trackedDbs))

const WINDOW = { start_time: "2026-11-15 10:00:00", end_time: "2026-11-15 11:00:00" }
const END_MS = Date.parse("2026-11-15T11:00:00Z")

type Invoke = (
	params: Readonly<Record<string, unknown>>,
) => Effect.Effect<
	{ readonly output: unknown; readonly doc: ToolDoc; readonly text: string },
	McpToolError,
	McpToolRequirements
>

const promqlTool = (): Invoke => {
	let invoke: Invoke = () => Effect.die("unregistered")
	const registrar: McpToolRegistrar = {
		family: ignoreFamily,
		define: (spec) => {
			invoke = (params) =>
				Schema.decodeEffect(spec.parameters)(params).pipe(
					Effect.orDie,
					Effect.flatMap(spec.handler),
					Effect.map((output) => {
						const doc = spec.render(output)
						return { output, doc, text: renderToolDoc(doc) }
					}),
				)
		},
	}
	registerQueryPromqlTool(registrar)
	return invoke
}

/** A service answer whose `warnings` may be left out (none). */
type Stubbed<T> = T extends unknown
	? Omit<T, "warnings"> & { readonly warnings?: ReadonlyArray<string> }
	: never

/** Runs the tool against a PromQL service that records each query and answers with `answer`. */
const run = (
	params: Readonly<Record<string, unknown>>,
	answer: (input: PromqlQuery) => Effect.Effect<Stubbed<PromqlResult>, PromqlBadQueryError>,
	calls: Array<PromqlQuery> = [],
) =>
	// it.effect starts its clock at 0; the window must be in the past.
	TestClock.setTime(END_MS + 60_000).pipe(
		Effect.andThen(promqlTool()(params)),
		Effect.provide(
			Layer.mergeAll(
				Layer.mock(PromqlQueryService)({
					query: (_tenant, input) => {
						calls.push(input)
						return Effect.map(answer(input), (result) => ({ warnings: [], ...result }))
					},
				}),
				Layer.succeed(CurrentMcpTenant, {
					orgId: Schema.decodeSync(OrgId)("org_promql"),
					userId: Schema.decodeSync(UserId)("user_promql"),
					roles: [],
					permissions: Policy.grantsOf([]),
					authMode: "self_hosted",
				}),
			).pipe(
				Layer.provideMerge(unimplementedMcpToolServices),
				Layer.provide(Layer.mergeAll(createTestDb(trackedDbs).layer, EdgeCacheServiceLive)),
				Layer.provideMerge(Env.layer),
				Layer.provide(
					ConfigProvider.layer(
						ConfigProvider.fromUnknown({
							TINYBIRD_HOST: "https://api.tinybird.co",
							TINYBIRD_TOKEN: "test-token",
							MAPLE_AUTH_MODE: "self_hosted",
							MAPLE_ROOT_PASSWORD: "test-root-password",
							MAPLE_DEFAULT_ORG_ID: "default",
							MAPLE_INGEST_KEY_ENCRYPTION_KEY: Buffer.alloc(32, 1).toString("base64"),
							MAPLE_INGEST_KEY_LOOKUP_HMAC_KEY: "maple-test-lookup-secret",
							INTERNAL_SERVICE_TOKEN: "test-internal-token",
						}),
					),
				),
			),
		),
	)

const series = (job: string, values: ReadonlyArray<number>, stepMs = 30_000) => ({
	labels: { job, http_route: "/checkout" },
	points: Arr.map(values, (v, i) => ({ t: END_MS - (values.length - 1 - i) * stepMs, v })),
})

const QUERY = "sum by (job, http_route) (rate(http_server_request_duration_seconds_count[5m]))"

describe("query_promql", () => {
	it.effect("evaluates once at end_time for an instant query", () =>
		Effect.gen(function* () {
			const calls: Array<PromqlQuery> = []
			const { output, text } = yield* run(
				{ query: "up", ...WINDOW, instant: true },
				() =>
					Effect.succeed({
						resultType: "vector" as const,
						result: [{ labels: { __name__: "up", job: "api" }, value: 1, t: END_MS }],
					}),
				calls,
			)
			expect(calls).toEqual([{ query: "up", startMs: END_MS, endMs: END_MS, stepMs: 0 }])
			expect(output).toMatchObject({
				resultType: "vector",
				instant: true,
				stepSeconds: 0,
				totalSeries: 1,
			})
			expect(text).toContain("| Series | Value |")
			expect(text).toContain('| up{job="api"} | 1 |')
			expect(text).not.toContain("Step:")
		}),
	)

	it.effect("reports invalid PromQL as invalid input with the parser's message", () =>
		Effect.gen(function* () {
			const error = yield* Effect.flip(
				run({ query: "sum(rate(x[5m]", ...WINDOW }, () =>
					Effect.fail(
						new PromqlBadQueryError({ message: "unclosed left parenthesis", position: 4 }),
					),
				),
			)
			expect(error).toMatchObject({
				_tag: "@maple/mcp/errors/McpInvalidInputError",
				parameter: "query",
				message: "Invalid PromQL: unclosed left parenthesis (at position 4)",
			})
		}),
	)

	it.effect("refuses a sub-millisecond or overflowing step before querying", () =>
		Effect.gen(function* () {
			const errors = yield* Effect.forEach(
				["0.0004", "1000.0004", "1000.0005", "1e308", "999999999999999999y"],
				(step) => Effect.flip(run({ query: "up", ...WINDOW, step }, () => Effect.die("not reached"))),
			)
			expect(errors).toMatchObject(
				Arr.map(errors, () => ({
					_tag: "@maple/mcp/errors/McpInvalidInputError",
					parameter: "step",
				})),
			)
		}),
	)
})

describe("query_promql steps", () => {
	it("keeps an infinite series when capping, the way a peak ranks", () => {
		const series = (i: number, v: number) => ({ labels: { id: String(i) }, points: [{ t: 0, v }] })
		const result: PromqlResult = {
			warnings: [],
			resultType: "matrix",
			result: [
				series(0, Number.POSITIVE_INFINITY),
				...Array.from({ length: 25 }, (_, i) => series(i + 1, i)),
			],
		}
		expect(capSeries(result).some((s) => s.labels.id === "0")).toBe(true)
	})
})

describe("query_promql rendering", () => {
	it.effect("escapes a | in a label once in the table", () =>
		Effect.gen(function* () {
			const { text } = yield* run({ query: QUERY, ...WINDOW, step: "1m" }, () =>
				Effect.succeed({ resultType: "matrix" as const, result: [series("a|b", [1])] }),
			)
			expect(text).toContain("a\\|b")
			expect(text).not.toContain("a\\\\\\|b")
		}),
	)
})

describe("query_promql statistics", () => {
	it.effect("counts infinite points in the statistics and shows seconds in sampled times", () =>
		Effect.gen(function* () {
			const { text } = yield* run({ query: QUERY, ...WINDOW, step: "15s" }, () =>
				Effect.succeed({
					resultType: "matrix" as const,
					result: [series("svc", [1, Number.POSITIVE_INFINITY])],
				}),
			)
			expect(text).toContain("| +Inf |")
			expect(text).toContain("11-15 10:59:30 1, 11-15 11:00:00 +Inf")
		}),
	)
})
